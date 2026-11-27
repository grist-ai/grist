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
 * - The winner is the FIRST finisher whose verification passes.
 *   Later finishers that also pass are recorded as `alsoVerified` —
 *   they still lose: their environments are removed and their capture
 *   is discarded with them. Exactly one attempt ever lands.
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
import { promoteAttemptMemory, removeAttemptMarker } from "./memory/attempt-capture.js"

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
  /** Wait for the winner's session-end distillation to settle into
   * its pending store (capture is fire-and-forget server-side, so the
   * verdict must not race it). */
  settle: (attempt: AttemptEnv) => Promise<void>
  /** Remove a losing attempt's environment (worktree and all). A
   * failure is reported in the summary, never thrown — the verdict
   * has already been reached by then. */
  removeAttempt: (attempt: AttemptEnv) => Promise<{ removed: boolean; error?: string }>
  /** Progress narration for the CLI's live output. */
  onProgress?: (event: AttemptsProgress) => void
}

export type AttemptsProgress =
  | { type: "attempt_finished"; index: number; ok: boolean }
  | { type: "attempt_verified"; index: number; status: "passed" | "failed" | "errored" }
  | { type: "winner"; index: number }
  | { type: "promoted"; index: number; promoted: number; skipped: number }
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
  /** Verified, but a faster finisher won. Recorded for honesty; the
   * attempt still loses its environment and its capture. */
  alsoVerified: boolean
  /** Memory records promoted from this attempt (winner only). */
  promoted: number
  promotionSkipped: number
  /** The environment was removed at the verdict (losers, and every
   * attempt when there is no winner). */
  removed: boolean
  removeError?: string
}

export type AttemptsSummary = {
  groupID: string
  verifyCommand: string
  winnerIndex?: number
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
    /** The directory whose memory store receives the winner's
     * promoted capture — the checkout the user invoked from. */
    targetDirectory: string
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
      promoted: 0,
      promotionSkipped: 0,
      removed: false,
    })
  }

  // Launch all attempts concurrently; completions land in finish
  // order, which is the order verification (and winning) follows.
  const completions: { attempt: AttemptEnv; exec: AttemptExecResult }[] = []
  await Promise.all(
    input.attempts.map(async (attempt) => {
      let exec: AttemptExecResult
      try {
        exec = await deps.execRun(attempt)
      } catch (error) {
        exec = { ok: false, error: error instanceof Error ? error.message : "the run failed to start" }
      }
      completions.push({ attempt, exec })
      deps.onProgress?.({ type: "attempt_finished", index: attempt.index, ok: exec.ok })
    }),
  )

  let winner: AttemptEnv | undefined
  for (const completion of completions) {
    const outcome = outcomes.get(completion.attempt.index)
    if (!outcome) continue
    if (completion.exec.sessionID) outcome.sessionID = completion.exec.sessionID
    if (!completion.exec.ok) {
      outcome.run = "errored"
      outcome.runError = completion.exec.error ?? "the run reported an error"
      continue
    }
    outcome.run = "succeeded"
    const verdict = await deps.verify(completion.attempt)
    outcome.verification = verdict.status
    if (verdict.status === "errored") outcome.verifyError = verdict.error
    else if (verdict.outputTail) outcome.verifyOutputTail = verdict.outputTail
    deps.onProgress?.({ type: "attempt_verified", index: completion.attempt.index, status: verdict.status })
    if (verdict.status !== "passed") continue
    if (!winner) {
      winner = completion.attempt
      outcome.winner = true
      deps.onProgress?.({ type: "winner", index: completion.attempt.index })
    } else {
      outcome.alsoVerified = true
    }
  }

  if (winner) {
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
    }
    deps.onProgress?.({
      type: "promoted",
      index: winner.index,
      promoted: promotion.promoted.length,
      skipped: promotion.skipped,
    })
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
      lines.push(
        winner.promoted > 0
          ? `  Memory: ${winner.promoted} verified record${winner.promoted === 1 ? "" : "s"} distilled from the winning session${winner.sessionID ? ` ${winner.sessionID}` : ""} (only the winner distills).`
          : "  Memory: the winning trajectory held no verified success to distill (capture requires a passing check inside the run itself).",
      )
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
    else if (attempt.alsoVerified) parts.push("also verified, but a faster attempt won — environment removed, capture discarded")
    else if (attempt.removed) parts.push("environment removed, capture discarded")
    else if (attempt.removeError) parts.push(`environment removal FAILED: ${attempt.removeError}`)
    if (attempt.sessionID) parts.push(`session ${attempt.sessionID}`)
    lines.push("  " + parts.join(" · "))
  }
  if (extra?.conversationID) lines.push(`Conversation: ${extra.conversationID} (grist conversation show ${extra.conversationID})`)
  if (extra?.spendUsd !== undefined) lines.push(`Total spend across attempts: $${extra.spendUsd.toFixed(4)}`)
  return lines.join("\n")
}
