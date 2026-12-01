/**
 * Parallel attempts (next-block spec §4.6, S-ENV3).
 *
 * One task, N environments from one base, run concurrently; the
 * attempt whose checks pass is the winner, and only the winner's
 * trajectory distills into memory (verified-winner-only distillation —
 * the capture side of that contract lives in memory/attempt-capture:
 * attempt sessions distill into a per-worktree pending store, and this
 * cycle promotes exactly the winner's pending records at the verdict).
 *
 * This module is the testable core: environment lifecycle, process
 * execution, and verification are injected by the CLI (the same split
 * as the listener runner). What lives here is the policy:
 *
 * - Attempts run concurrently and are verified in FINISH order, each
 *   by a fresh run of the repo's check command in the attempt's own
 *   worktree — never by the agent's own claim that its checks passed.
 *   Verification starts as soon as the first attempt finishes, so the
 *   winner is known (and reviewable) while slower attempts still run.
 * - The winner is the FIRST finisher whose verification passes.
 *   Exactly one attempt ever lands.
 * - Later finishers that also pass are recorded as `alsoVerified`
 *   (S-ENV4): they still lose, but reviewably — their worktree is
 *   removed while their branch is kept, their diffstat is recorded
 *   at verdict time, and the summary compares every passing attempt
 *   so the user can adopt a different one. Kept branches are removed
 *   when the winner's environment is cleaned up, or by prune; there
 *   is no time-based expiry.
 * - Distillation follows adoption (D-AVR5): with a single passer,
 *   the winner's capture promotes at the verdict, as it always has.
 *   With several passers, every passer's capture is retained in the
 *   attempt-group store and promotion is deferred until adoption
 *   settles — exactly one attempt's records promote, the adopted one
 *   (the winner by default), and the others are discarded. Attempts
 *   that did not verify never distill.
 * - A run that errors (the process failed, an error event surfaced)
 *   is `errored`, never a verification failure, and is never verified:
 *   a crashed run does not get to win on a stale tree.
 * - If no attempt verifies, nothing lands and nothing distills.
 * - All attempts run to completion (no early termination in v1): a
 *   loser's spend is part of the honest cost of the pattern, and the
 *   summary reports it.
 *
 * Cost honesty: N attempts cost roughly N× one run. The cap below is
 * a product bound, not a technical one — the CLI prints the attempt
 * count and the multiplier before anything starts.
 */
import fs from "node:fs"
import path from "node:path"
import { attemptDiffstat, commitAttemptWorktree, type AttemptDiffstat } from "./attempt-git.js"
import { writeAttemptGroupRecord, type AttemptGroupPasser } from "./attempt-groups.js"
import {
  clearPendingMemory,
  promoteAttemptMemory,
  removeAttemptMarker,
  retainPendingCapture,
} from "./memory/attempt-capture.js"

export type { AttemptDiffstat } from "./attempt-git.js"

export const MAX_ATTEMPTS = 5

export type AttemptEnv = {
  /** 1-based attempt number within the group. */
  index: number
  /** Environment name (the run targets it with `--env`). */
  name: string
  /** The attempt worktree's root directory. */
  directory: string
  /** The attempt environment's branch — the winner's is what lands. */
  branch?: string
}

export type AttemptExecResult = {
  sessionID?: string
  ok: boolean
  error?: string
}

export type AttemptVerifyResult =
  | { status: "passed"; outputTail?: string }
  | { status: "failed"; outputTail?: string }
  | { status: "errored"; error: string }

export type AttemptsDeps = {
  /** Execute one attempt's run (a real `grist run` in the CLI). */
  execRun: (attempt: AttemptEnv) => Promise<AttemptExecResult>
  /** Run the verification command fresh in the attempt's worktree. */
  verify: (attempt: AttemptEnv) => Promise<AttemptVerifyResult>
  /** Wait for a passing attempt's session-end distillation to settle
   * into its pending store (capture is fire-and-forget server-side,
   * so promotion and retention must not race it). */
  settle: (attempt: AttemptEnv) => Promise<void>
  /** Remove a losing attempt's environment (its worktree; a kept
   * branch is a git ref and survives worktree removal). A failure is
   * reported in the summary, never thrown — the verdict has already
   * been reached by then. */
  removeAttempt: (attempt: AttemptEnv) => Promise<{ removed: boolean; error?: string }>
  /** Progress narration for the CLI's live output. */
  onProgress?: (event: AttemptsProgress) => void
}

export type AttemptsProgress =
  | { type: "attempt_finished"; index: number; ok: boolean }
  | { type: "attempt_verified"; index: number; status: "passed" | "failed" | "errored" }
  | { type: "winner"; index: number }
  /** A passing attempt's branch and diffstat are ready for review —
   * fired at its verdict, before slower attempts finish. */
  | { type: "attempt_passing"; index: number; winner: boolean; branch?: string; diffstat?: AttemptDiffstat }
  | { type: "promoted"; index: number; promoted: number; skipped: number }
  | { type: "distillation_deferred"; groupID: string; winnerIndex: number }
  | { type: "removed"; index: number; removed: boolean }

export type AttemptOutcome = {
  index: number
  name: string
  directory: string
  branch?: string
  sessionID?: string
  /** succeeded = the run completed cleanly; failed = it reported an
   * error; the distinction from verification is deliberate. */
  run: "succeeded" | "errored"
  runError?: string
  verification: "passed" | "failed" | "errored" | "not_run"
  verifyOutputTail?: string
  verifyError?: string
  winner: boolean
  /** Verified, but a faster finisher won. The attempt still loses —
   * but its branch is kept for review (see branchKept) and its
   * capture is retained until adoption settles (see distillation). */
  alsoVerified: boolean
  /** Diffstat against the shared attempt base, recorded at verdict
   * time (passing attempts, when the run was given a base). */
  diffstat?: AttemptDiffstat
  /** The attempt's branch survives its worktree's removal and
   * carries the verified diff — it can be reviewed and adopted. */
  branchKept: boolean
  /** Branch retention (verdict commit / diffstat) failed; the
   * verdict itself stands, but there may be nothing to review. */
  retentionError?: string
  /** Memory records promoted from this attempt (the adopted attempt
   * only — the winner, unless adoption settles on another passer). */
  promoted: number
  promotionSkipped: number
  /** promoted = capture promoted at the verdict (single passer);
   * deferred = retained in the attempt-group store until adoption
   * settles; none = nothing to distill (did not verify, or no
   * winner). */
  distillation: "promoted" | "deferred" | "none"
  /** The environment was removed at the verdict (losers, and every
   * attempt when there is no winner). */
  removed: boolean
  removeError?: string
}

export type AttemptsSummary = {
  groupID: string
  verifyCommand: string
  winnerIndex?: number
  /** Several attempts passed: no capture has been promoted yet;
   * distillation settles on adoption (winner by default). */
  distillationDeferred: boolean
  attempts: AttemptOutcome[]
}

/**
 * Run the attempts cycle over already-created, marker-stamped attempt
 * environments. Environment creation and base alignment are the
 * caller's job (they need the server client); everything from launch
 * to verdict to cleanup happens here.
 */
export async function runAttempts(
  input: {
    groupID: string
    attempts: AttemptEnv[]
    verifyCommand: string
    /** The directory whose memory store receives the promoted
     * capture — the checkout the user invoked from. */
    targetDirectory: string
    /** The shared commit every attempt started from. Given a base,
     * each passing attempt's work is committed to its branch at
     * verdict time and its diffstat recorded, so the branch carries
     * a reviewable diff (S-ENV4). */
    base?: string
  },
  deps: AttemptsDeps,
): Promise<AttemptsSummary> {
  const outcomes = new Map<number, AttemptOutcome>()
  for (const attempt of input.attempts) {
    outcomes.set(attempt.index, {
      index: attempt.index,
      name: attempt.name,
      directory: attempt.directory,
      ...(attempt.branch ? { branch: attempt.branch } : {}),
      run: "errored",
      verification: "not_run",
      winner: false,
      alsoVerified: false,
      branchKept: false,
      promoted: 0,
      promotionSkipped: 0,
      distillation: "none",
      removed: false,
    })
  }

  let winner: AttemptEnv | undefined
  const passers: AttemptEnv[] = []

  // Judge one finished attempt: verify it, and on a pass record the
  // verdict (winner / alsoVerified) and prepare its branch for
  // review. Judging runs on the finish-order chain below, so the
  // verdict order is exactly the finish order.
  const judge = async (attempt: AttemptEnv, exec: AttemptExecResult): Promise<void> => {
    const outcome = outcomes.get(attempt.index)
    if (!outcome) return
    if (exec.sessionID) outcome.sessionID = exec.sessionID
    if (!exec.ok) {
      outcome.run = "errored"
      outcome.runError = exec.error ?? "the run reported an error"
      return
    }
    outcome.run = "succeeded"
    const verdict = await deps.verify(attempt)
    outcome.verification = verdict.status
    if (verdict.status === "errored") outcome.verifyError = verdict.error
    else if (verdict.outputTail) outcome.verifyOutputTail = verdict.outputTail
    deps.onProgress?.({ type: "attempt_verified", index: attempt.index, status: verdict.status })
    if (verdict.status !== "passed") return
    if (!winner) {
      winner = attempt
      outcome.winner = true
      deps.onProgress?.({ type: "winner", index: attempt.index })
    } else {
      outcome.alsoVerified = true
    }
    passers.push(attempt)
    // Retention prep, at verdict time: commit the worktree's work to
    // the attempt's branch and record the diffstat against the base,
    // so the branch carries the verified diff after the worktree is
    // gone. A failure is recorded, never thrown — the verdict stands.
    if (input.base && attempt.branch) {
      try {
        commitAttemptWorktree(attempt.directory, `grist: attempt ${attempt.index} of ${input.groupID} (verified)`)
        outcome.diffstat = attemptDiffstat({ directory: attempt.directory, base: input.base, branch: attempt.branch })
        outcome.branchKept = true
      } catch (error) {
        outcome.retentionError = error instanceof Error ? error.message : "branch retention failed"
      }
    }
    deps.onProgress?.({
      type: "attempt_passing",
      index: attempt.index,
      winner: outcome.winner,
      ...(attempt.branch ? { branch: attempt.branch } : {}),
      ...(outcome.diffstat ? { diffstat: outcome.diffstat } : {}),
    })
  }

  // Launch all attempts concurrently. Each completion appends its
  // judging to a chain in finish order, so verification starts as
  // soon as the first attempt finishes — the winner is declared (and
  // its branch reviewable) while slower attempts are still running.
  let chain: Promise<void> = Promise.resolve()
  await Promise.all(
    input.attempts.map(async (attempt) => {
      let exec: AttemptExecResult
      try {
        exec = await deps.execRun(attempt)
      } catch (error) {
        exec = { ok: false, error: error instanceof Error ? error.message : "the run failed to start" }
      }
      deps.onProgress?.({ type: "attempt_finished", index: attempt.index, ok: exec.ok })
      chain = chain.then(() => judge(attempt, exec))
    }),
  )
  await chain

  let distillationDeferred = false
  if (winner && passers.length === 1) {
    const outcome = outcomes.get(winner.index)
    // Capture is fire-and-forget on the session's terminal event; the
    // winner's pending records must be on disk before promotion reads
    // them, and the marker comes off so later sessions in the kept
    // environment capture normally again.
    await deps.settle(winner)
    const promotion = await promoteAttemptMemory({
      attemptDirectory: winner.directory,
      targetDirectory: input.targetDirectory,
    })
    removeAttemptMarker(winner.directory)
    if (outcome) {
      outcome.promoted = promotion.promoted.length
      outcome.promotionSkipped = promotion.skipped
      outcome.distillation = "promoted"
    }
    deps.onProgress?.({
      type: "promoted",
      index: winner.index,
      promoted: promotion.promoted.length,
      skipped: promotion.skipped,
    })
  } else if (winner) {
    // Several passers: distillation follows adoption (D-AVR5). Every
    // passer's pending capture is retained in the group store —
    // before any worktree is removed — and the group record tracks
    // the kept branches for review and later cleanup. The winner's
    // marker comes off and its own pending store is drained, so the
    // kept environment captures normally from here on.
    for (const passer of passers) {
      await deps.settle(passer)
      retainPendingCapture({
        attemptDirectory: passer.directory,
        targetDirectory: input.targetDirectory,
        groupID: input.groupID,
        index: passer.index,
      })
      const outcome = outcomes.get(passer.index)
      if (outcome) outcome.distillation = "deferred"
    }
    clearPendingMemory(winner.directory)
    removeAttemptMarker(winner.directory)
    const groupPassers: AttemptGroupPasser[] = passers.map((passer) => {
      const outcome = outcomes.get(passer.index)
      return {
        index: passer.index,
        name: passer.name,
        ...(passer.branch ? { branch: passer.branch } : {}),
        ...(outcome?.diffstat ? { diffstat: outcome.diffstat } : {}),
      }
    })
    writeAttemptGroupRecord(input.targetDirectory, {
      version: 1,
      groupID: input.groupID,
      winnerIndex: winner.index,
      winnerName: winner.name,
      distilled: false,
      passers: groupPassers,
      createdAt: Date.now(),
    })
    distillationDeferred = true
    deps.onProgress?.({ type: "distillation_deferred", groupID: input.groupID, winnerIndex: winner.index })
  }

  for (const attempt of input.attempts) {
    if (winner && attempt.index === winner.index) continue
    const outcome = outcomes.get(attempt.index)
    const removal = await deps.removeAttempt(attempt)
    if (outcome) {
      outcome.removed = removal.removed
      if (removal.error) outcome.removeError = removal.error
    }
    deps.onProgress?.({ type: "removed", index: attempt.index, removed: removal.removed })
  }

  return {
    groupID: input.groupID,
    verifyCommand: input.verifyCommand,
    ...(winner ? { winnerIndex: winner.index } : {}),
    distillationDeferred,
    attempts: input.attempts.map((attempt) => outcomes.get(attempt.index)).filter((outcome) => outcome !== undefined),
  }
}

/**
 * Discover the repo's verification command from its package.json:
 * the `test` script when present, else the `check` script (this
 * repo's own canonical check), run through the project's package
 * manager. Verification is judged by exit code alone — the command
 * runs fresh in the attempt's worktree, so whatever it asserts is
 * asserted against the attempt's final tree. Returns undefined when
 * the project declares neither script: without a check there is no
 * verified winner, and the caller must refuse rather than guess.
 */
export function detectVerifyCommand(
  directory: string,
  deps?: { readFile?: (filePath: string) => string; exists?: (filePath: string) => boolean },
): { command: string; source: string } | undefined {
  const readFile = deps?.readFile ?? ((filePath: string) => fs.readFileSync(filePath, "utf8"))
  const exists = deps?.exists ?? ((filePath: string) => fs.existsSync(filePath))
  let scripts: Record<string, unknown> = {}
  let packageManagerField: string | undefined
  try {
    const parsed = JSON.parse(readFile(path.join(directory, "package.json"))) as {
      scripts?: Record<string, unknown>
      packageManager?: string
    }
    scripts = parsed.scripts ?? {}
    packageManagerField = parsed.packageManager
  } catch {
    return undefined
  }
  const script =
    typeof scripts.test === "string" && scripts.test ? "test" : typeof scripts.check === "string" && scripts.check ? "check" : undefined
  if (!script) return undefined
  const manager =
    packageManagerField?.split("@")[0] ??
    (exists(path.join(directory, "bun.lock")) || exists(path.join(directory, "bun.lockb"))
      ? "bun"
      : exists(path.join(directory, "pnpm-lock.yaml"))
        ? "pnpm"
        : exists(path.join(directory, "yarn.lock"))
          ? "yarn"
          : "npm")
  return { command: `${manager} run ${script}`, source: `package.json scripts.${script} (via ${manager})` }
}

/** One line describing an attempt's diff: size, then the test-change
 * annotation (added vs modified test files, named). */
export function formatAttemptDiffstat(diffstat: AttemptDiffstat): string {
  const size = `${diffstat.files} file${diffstat.files === 1 ? "" : "s"} changed, +${diffstat.additions} −${diffstat.deletions}`
  const tests: string[] = []
  if (diffstat.testsAdded.length > 0) tests.push(`${diffstat.testsAdded.length} added (${diffstat.testsAdded.join(", ")})`)
  if (diffstat.testsModified.length > 0)
    tests.push(`${diffstat.testsModified.length} modified (${diffstat.testsModified.join(", ")})`)
  return `${size} · tests: ${tests.length > 0 ? tests.join(", ") : "none"}`
}

/** One-line-per-attempt rendering of a finished attempts cycle. */
export function formatAttemptsSummary(
  summary: AttemptsSummary,
  extra?: { conversationID?: string; spendUsd?: number },
): string {
  const lines: string[] = []
  if (summary.winnerIndex !== undefined) {
    const winner = summary.attempts.find((attempt) => attempt.index === summary.winnerIndex)
    lines.push(
      `Winner: attempt ${summary.winnerIndex}${winner?.branch ? ` on branch ${winner.branch}` : ""} — verified by \`${summary.verifyCommand}\`.`,
    )
    if (winner) {
      lines.push(
        `  Keep working in it:  grist run --env ${winner.name} "…"` +
          (winner.branch ? `\n  Or adopt its branch:  git merge ${winner.branch}` : ""),
      )
      if (summary.distillationDeferred) {
        const passers = summary.attempts.filter((attempt) => attempt.winner || attempt.alsoVerified).length
        lines.push(
          `  Memory: distillation is deferred — ${passers} attempts passed and every passing capture is retained. The winner distills by default; to distill another passer instead: grist attempts adopt ${summary.groupID} <index>. It settles to the winner on \`grist attempts prune\` or when the winner's environment is removed. Nothing has been promoted yet.`,
        )
      } else {
        lines.push(
          winner.promoted > 0
            ? `  Memory: ${winner.promoted} verified record${winner.promoted === 1 ? "" : "s"} distilled from the winning session${winner.sessionID ? ` ${winner.sessionID}` : ""} (only the winner distills).`
            : "  Memory: the winning trajectory held no verified success to distill (capture requires a passing check inside the run itself).",
        )
      }
    }
    const alsoVerified = summary.attempts.filter((attempt) => attempt.alsoVerified)
    if (alsoVerified.length > 0) {
      const winnerOutcome = summary.attempts.find((attempt) => attempt.index === summary.winnerIndex)
      const passing = [winnerOutcome, ...alsoVerified].filter((attempt) => attempt !== undefined)
      lines.push("Passing attempts, for review (winner first):")
      for (const attempt of passing) {
        const parts = [`  Attempt ${attempt.index}${attempt.winner ? " (winner)" : ""}`]
        parts.push(attempt.branch ? `branch ${attempt.branch}` : "no branch")
        parts.push(attempt.diffstat ? formatAttemptDiffstat(attempt.diffstat) : "diff size unavailable")
        if (attempt.branch) parts.push(`adopt: git merge ${attempt.branch}`)
        lines.push(parts.join(" · "))
      }
      const kept = passing.map((attempt) => attempt.branch).filter((branch) => branch !== undefined)
      if (kept.length > 0) {
        lines.push(
          `Kept branches: ${kept.join(", ")} — removed when the winner's environment is removed, or by \`grist attempts prune\`. There is no time-based expiry.`,
        )
      }
    }
  } else {
    lines.push(`No winner: no attempt passed \`${summary.verifyCommand}\`. Nothing landed, nothing distilled.`)
  }
  for (const attempt of summary.attempts) {
    const parts = [`Attempt ${attempt.index} (${attempt.name}): run ${attempt.run}`]
    if (attempt.runError) parts.push(`error: ${attempt.runError}`)
    parts.push(
      attempt.verification === "not_run"
        ? "not verified"
        : attempt.verification === "errored"
          ? `verification errored${attempt.verifyError ? `: ${attempt.verifyError}` : ""}`
          : `verification ${attempt.verification}`,
    )
    if (attempt.winner) parts.push("WINNER — environment kept")
    else if (attempt.alsoVerified) {
      parts.push(
        attempt.branchKept
          ? "also verified, but a faster attempt won — worktree removed, branch kept for review, capture retained pending adoption"
          : "also verified, but a faster attempt won — worktree removed, capture retained pending adoption",
      )
      if (attempt.retentionError) parts.push(`branch retention FAILED: ${attempt.retentionError}`)
    } else if (attempt.removed) parts.push("environment removed, capture discarded")
    else if (attempt.removeError) parts.push(`environment removal FAILED: ${attempt.removeError}`)
    if (attempt.sessionID) parts.push(`session ${attempt.sessionID}`)
    lines.push("  " + parts.join(" · "))
  }
  if (extra?.conversationID) lines.push(`Conversation: ${extra.conversationID} (grist conversation show ${extra.conversationID})`)
  if (extra?.spendUsd !== undefined) lines.push(`Total spend across attempts: $${extra.spendUsd.toFixed(4)}`)
  return lines.join("\n")
}
