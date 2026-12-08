import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { executeActorRun, type ActorRunHost, type ActorSessionTransfer } from "./actor-run.js"
import { commitAttemptWorktree } from "./attempt-git.js"
import { detectVerifyCommand } from "./attempts.js"
import { runCheckCommand, type OutcomeGrade } from "./handoff.js"
import { createMemoryStore } from "./memory/index.js"
import { containerForDirectory } from "./memory/team-objects.js"

/**
 * S-FAN2 — Split fan-out: one prompt, decomposed into subtasks, each
 * executed by an actor in parallel in its own git worktree, and
 * merged back under the D-FAN3 policy:
 *
 * - the spine (S-FAN0) grades each run inside its worktree exactly
 *   as it grades a single run, and that per-run grade stays on the
 *   outcome — but it does not decide landing, and it is not what a
 *   landed subtask's session is recorded with: sessions are recorded
 *   after the settle, and a landed subtask's session carries the
 *   settled grade (a partitioned task fails every worktree check
 *   alone, so the per-run grade would read "failed" forever on work
 *   that landed verified). Held subtasks keep their per-run grade —
 *   their session is the honest record of the run itself;
 * - landing is decided by the COMBINED result: every subtask whose
 *   run succeeded and changed something is committed to its branch
 *   and merged, in subtask order, into a scratch integration branch,
 *   and the repo's check runs once against the combined tree. A
 *   partitioned task — each subtask holding only part of what the
 *   check asserts — can pass combined while no single worktree
 *   passes alone (seen live 2026-12-02, when per-worktree grading
 *   held every subtask of a three-way split whose combined result
 *   passed);
 * - if the combined check fails, merges roll back from the tail
 *   until it passes: the landed set is the longest prefix of merged
 *   subtasks whose combined result passes the repo check, and those
 *   land graded verified. With no check command there is nothing to
 *   combine against, so merged subtasks land attested. The verified
 *   integration tip then fast-forwards the project checkout;
 * - a subtask that was refused, whose run failed, that produced no
 *   changes, whose branch conflicts with a subtask merged before
 *   it, or whose merge was rolled back HOLDS: its work is committed
 *   to its branch and the branch is kept for review, the worktree
 *   is removed;
 * - the fan-out as a whole reads "succeeded" only when every subtask
 *   landed — a thread cannot close succeeded while any subtask is
 *   held.
 * - a stop (the request's abort signal) interrupts every in-flight
 *   subtask through the spine, and the settle then lands NOTHING:
 *   the user changed their mind, so even subtasks that finished
 *   hold on their branches for review, and the fan-out reads
 *   "interrupted". Work is never discarded — stopping is a pause
 *   with the branches kept, not a rollback.
 *
 * Memory follows the attempts ethic (S-ENV3): only landed subtasks
 * migrate their captured records into the project's store; a held
 * subtask's records stay unpromoted until its branch is adopted,
 * which is review-surface work, not this module's.
 *
 * Worktrees branch from the project checkout's HEAD, so uncommitted
 * work in the main tree is not part of any subtask's base and a
 * merge back could collide with it: a dirty tree (outside `.grist`
 * state) refuses up front rather than landing on top of work nobody
 * can see.
 *
 * Registered (team) actors resolve in a subtask worktree because the
 * fan-out copies the main checkout's materialized definition dirs
 * (`.grist/team`, `.grist/team-global`) into each fresh worktree;
 * without that copy only built-in actors would resolve there.
 */

export const MAX_FANOUT_SUBTASKS = 5

export type FanoutSubtaskInput = {
  title: string
  message: string
  actor: string
}

export type FanoutSubtaskOutcome = {
  index: number
  title: string
  actor: string
  driver?: string
  branch: string
  sessionID?: string
  /** succeeded/failed/interrupted come from the run itself; refused
   * means the spine declined before anything spawned (unknown or
   * policy-denied actor, missing CLI). */
  status: "succeeded" | "failed" | "interrupted" | "refused"
  grade?: OutcomeGrade
  landed: boolean
  /** Why a subtask that ran did not land (combined-check rollback,
   * merge conflict, run error, no changes). Absent for landed and
   * refused subtasks — a refusal carries its reason in `error`. */
  heldReason?: string
  text?: string
  error?: string
  startedAt: number
  endedAt: number
}

export type FanoutHost = ActorRunHost & {
  /** Record one settled subtask session (the spine's transfer). The
   * host imports it exactly as it does for a single actor run. */
  recordTransfer: (transfer: ActorSessionTransfer) => Promise<void>
}

export type FanoutRunRequest = {
  directory: string
  /** The original prompt the split decomposes — titles the
   * conversation and the summary session. */
  message: string
  conversationID?: string
  title?: string
  subtasks: FanoutSubtaskInput[]
  host: FanoutHost
  newFanoutID: () => string
  newSessionID: () => string
  newMessageID: () => string
  /** Stop signal: aborting interrupts every in-flight subtask and
   * lands nothing (see the module header). Hosts wire this to their
   * stop surface — a SIGINT on the CLI, the app's stop control
   * through the server's run registry. */
  signal?: AbortSignal
}

export type FanoutRunResult =
  | { kind: "error"; message: string }
  | {
      kind: "completed"
      fanoutID: string
      conversationID: string
      status: "succeeded" | "partial" | "failed" | "interrupted"
      subtasks: FanoutSubtaskOutcome[]
      /** The lineage as a settled session for the host to record in
       * the conversation, after the subtask sessions. */
      summaryTransfer: ActorSessionTransfer
    }

function git(directory: string, args: string[]): { status: number; stdout: string } {
  const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" })
  return { status: result.status ?? 1, stdout: result.stdout ?? "" }
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28)
      .replace(/-+$/g, "") || "subtask"
  )
}

/** Porcelain paths outside `.grist` state — the work a merge back
 * could collide with. `.grist` is Grist's own bookkeeping (memory,
 * handoff packets, the fan-out worktrees themselves) and never
 * counts. */
function dirtyPaths(directory: string): string[] {
  const status = git(directory, ["status", "--porcelain=v1"])
  if (status.status !== 0) return []
  return status.stdout
    .split("\n")
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3).replace(/^"|"$/g, ""))
    .filter((file) => file !== ".grist" && !file.startsWith(".grist/"))
}

export async function executeFanoutRun(input: FanoutRunRequest): Promise<FanoutRunResult> {
  const directory = input.directory
  const subtasks = input.subtasks.filter((subtask) => subtask.message.trim().length > 0)
  if (subtasks.length < 2)
    return {
      kind: "error",
      message: "A fan-out needs at least two subtasks with messages — for one subtask, run the actor directly",
    }
  if (subtasks.length > MAX_FANOUT_SUBTASKS)
    return {
      kind: "error",
      message: `A fan-out is capped at ${MAX_FANOUT_SUBTASKS} subtasks (got ${subtasks.length}) — split the work into two fan-outs instead`,
    }
  const missingActor = subtasks.find((subtask) => !subtask.actor?.trim())
  if (missingActor)
    return { kind: "error", message: `Subtask "${missingActor.title}" names no actor — every subtask runs on a named actor` }

  const head = git(directory, ["rev-parse", "HEAD"])
  if (head.status !== 0)
    return { kind: "error", message: "Fan-out needs a git repository with at least one commit — subtasks branch from HEAD" }
  const baseHead = head.stdout.trim()
  const dirty = dirtyPaths(directory)
  if (dirty.length > 0)
    return {
      kind: "error",
      message:
        `Fan-out branches from HEAD and merges back in order, so the working tree must be clean first (commit or stash). Uncommitted: ${dirty.slice(0, 5).join(", ")}` +
        (dirty.length > 5 ? ` (and ${dirty.length - 5} more)` : ""),
    }

  const conversation = await input.host.resolveConversation({
    ...(input.conversationID !== undefined ? { conversationID: input.conversationID } : {}),
    title: input.title ?? input.message.split("\n")[0]?.slice(0, 80) ?? "Fan-out",
  })
  if ("error" in conversation) return { kind: "error", message: conversation.error }
  const conversationID = conversation.id

  const fanoutID = input.newFanoutID()
  const short = fanoutID.replace(/[^a-z0-9]/gi, "").slice(-6).toLowerCase() || "fanout"
  const workRoot = path.join(directory, ".grist", "fanout", short)
  const branches = subtasks.map(
    (subtask, index) => `grist/fanout-${short}-${index + 1}-${slug(subtask.title)}`,
  )
  const worktrees = subtasks.map((_, index) => path.join(workRoot, `${index + 1}`))

  // Create every worktree before anything runs: a creation failure
  // refuses the whole fan-out with nothing spawned and nothing to
  // clean beyond the worktrees already made.
  fs.mkdirSync(workRoot, { recursive: true })
  const created: number[] = []
  for (const [index, worktree] of worktrees.entries()) {
    const made = git(directory, ["worktree", "add", "-b", branches[index]!, worktree, "HEAD"])
    if (made.status !== 0) {
      for (const done of created) git(directory, ["worktree", "remove", "--force", worktrees[done]!])
      for (const done of created) git(directory, ["branch", "-D", branches[done]!])
      fs.rmSync(workRoot, { recursive: true, force: true })
      return { kind: "error", message: `Could not create the worktree for subtask ${index + 1} ("${subtasks[index]!.title}")` }
    }
    created.push(index)
    // Materialized actor definitions live as untracked files in the
    // main checkout; copy them in so registered actors resolve in
    // the worktree exactly as they do at the root.
    for (const state of ["team", "team-global"]) {
      const source = path.join(directory, ".grist", state)
      if (fs.existsSync(source)) fs.cpSync(source, path.join(worktree, ".grist", state), { recursive: true })
    }
  }

  // Run every subtask in parallel through the single-run spine, each
  // in its own worktree, all posting into the one conversation. The
  // spine grades each run against its worktree before returning.
  // The sessions are NOT recorded yet: recording waits for the
  // settle, so a landed subtask's session can carry the settled
  // grade instead of its per-worktree grade.
  const transfers: Array<ActorSessionTransfer | undefined> = []
  const outcomes = await Promise.all(
    subtasks.map(async (subtask, index): Promise<FanoutSubtaskOutcome> => {
      const startedAt = Date.now()
      const base: FanoutSubtaskOutcome = {
        index,
        title: subtask.title,
        actor: subtask.actor,
        branch: branches[index]!,
        status: "refused",
        landed: false,
        startedAt,
        endedAt: startedAt,
      }
      const result = await executeActorRun({
        directory: worktrees[index]!,
        actor: subtask.actor,
        message: subtask.message,
        conversationID,
        title: subtask.title,
        newSessionID: input.newSessionID,
        newMessageID: input.newMessageID,
        ...(input.signal ? { signal: input.signal } : {}),
        host: { ...input.host, recordDirectory: worktrees[index]! },
      }).catch((error: unknown) => ({
        kind: "error" as const,
        message: error instanceof Error ? error.message : "the run failed to start",
      }))
      const endedAt = Date.now()
      if (result.kind === "error") return { ...base, error: result.message, endedAt }
      transfers[index] = result.transfer
      return {
        ...base,
        driver: result.driver,
        sessionID: result.sessionID,
        status: result.status,
        grade: result.grade,
        ...(result.text !== undefined ? { text: result.text } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        endedAt,
      }
    }),
  )

  // Settle. First commit every non-refused worktree's work to its
  // branch, so landed or held, the work survives the worktree.
  for (const outcome of outcomes) {
    if (outcome.status === "refused") continue
    commitAttemptWorktree(
      worktrees[outcome.index]!,
      `grist: fan-out ${short} subtask ${outcome.index + 1} (${outcome.grade ?? outcome.status})`,
    )
    if (outcome.status !== "succeeded")
      outcome.heldReason = `the run ${outcome.status}${outcome.error ? `: ${outcome.error}` : ""} — branch kept for review`
  }

  // Candidates are the succeeded runs that actually changed
  // something: their branch tip moved past the base HEAD. A
  // succeeded run with nothing to show holds — there is nothing to
  // merge, and the combined check cannot verify an empty change.
  const candidates = outcomes.filter((outcome) => {
    if (outcome.status !== "succeeded") return false
    const tip = git(directory, ["rev-parse", outcome.branch])
    if (tip.status === 0 && tip.stdout.trim() !== baseHead) return true
    outcome.heldReason = "the run produced no changes to land — branch kept for review"
    return false
  })

  // A stop lands nothing: subtasks that finished hold alongside the
  // interrupted ones, their work already committed to their branches
  // by the settle loop above.
  const stopped = input.signal?.aborted === true
  if (stopped) {
    for (const outcome of candidates)
      outcome.heldReason = "the fan-out was stopped — branch kept for review, nothing landed"
    candidates.length = 0
  }

  // Integration: merge the candidates, in subtask order, into a
  // scratch branch and grade the combined tree there. The project
  // checkout only ever moves to a combined result the check passed
  // (or, with no check, to the full merge, attested).
  const integrationBranch = `grist/fanout-${short}-integrated`
  const integrationWorktree = path.join(workRoot, "integrated")
  let integrationCreated = false
  if (candidates.length > 0) {
    const made = git(directory, ["worktree", "add", "-b", integrationBranch, integrationWorktree, baseHead])
    if (made.status !== 0) {
      for (const outcome of candidates) outcome.heldReason = "the integration worktree could not be created — branch kept for review"
    } else {
      integrationCreated = true
      // One entry per merge that went in, with the integration HEAD
      // from before it — the rollback below resets to exactly that.
      const merged: { outcome: FanoutSubtaskOutcome; before: string }[] = []
      for (const outcome of candidates) {
        const before = git(integrationWorktree, ["rev-parse", "HEAD"]).stdout.trim()
        if (git(integrationWorktree, ["merge", "--no-edit", outcome.branch]).status !== 0) {
          git(integrationWorktree, ["merge", "--abort"])
          outcome.heldReason = "its branch conflicts with a subtask that landed before it — kept for review"
          continue
        }
        merged.push({ outcome, before })
      }

      if (merged.length > 0) {
        const verify = detectVerifyCommand(directory)
        if (!verify) {
          for (const entry of merged)
            entry.outcome.grade = entry.outcome.grade === "verified" || entry.outcome.grade === "attested" ? entry.outcome.grade : "attested"
        } else {
          // Roll back from the tail until the combined check passes:
          // what survives is the longest prefix of merges whose
          // combined result passes, and it lands graded verified.
          let verdict = await runCheckCommand(integrationWorktree, verify.command)
          while (verdict.status !== "passed" && merged.length > 0) {
            const last = merged.pop()!
            git(integrationWorktree, ["reset", "--hard", last.before])
            last.outcome.heldReason = "the combined result failed the repo check, so this merge was rolled back — branch kept for review"
            if (merged.length > 0) verdict = await runCheckCommand(integrationWorktree, verify.command)
          }
          if (verdict.status === "passed") for (const entry of merged) entry.outcome.grade = "verified"
        }
      }

      if (merged.length > 0) {
        if (git(directory, ["merge", "--ff-only", integrationBranch]).status === 0) {
          for (const entry of merged) {
            entry.outcome.landed = true
            await migrateLandedMemory({ from: worktrees[entry.outcome.index]!, to: directory }).catch(() => undefined)
          }
        } else {
          for (const entry of merged)
            entry.outcome.heldReason = "the project checkout moved during the fan-out — branches kept for review"
        }
      }
    }
  }

  // Cleanup: every worktree goes, landed and refused branches are
  // deleted, held branches stay for review. Branch deletion comes
  // after worktree removal: git refuses to delete a branch that is
  // still checked out somewhere. The integration branch is scratch
  // by construction and always goes.
  for (const outcome of outcomes) git(directory, ["worktree", "remove", "--force", worktrees[outcome.index]!])
  if (integrationCreated) git(directory, ["worktree", "remove", "--force", integrationWorktree])
  for (const outcome of outcomes) {
    if (outcome.landed) git(directory, ["branch", "-d", outcome.branch])
    if (outcome.status === "refused") git(directory, ["branch", "-D", outcome.branch])
  }
  if (integrationCreated) git(directory, ["branch", "-D", integrationBranch])
  fs.rmSync(workRoot, { recursive: true, force: true })
  // The shared fan-out parent goes too when this was the last one in
  // it (rmdir only succeeds on an empty directory).
  try {
    fs.rmdirSync(path.dirname(workRoot))
  } catch {}

  const landed = outcomes.filter((outcome) => outcome.landed).length
  const status = stopped ? "interrupted" : landed === outcomes.length ? "succeeded" : landed > 0 ? "partial" : "failed"

  // Record the subtask sessions now that the settle has spoken, in
  // subtask order, before the summary: a landed subtask's session
  // carries the settled grade; a held subtask's keeps the per-run
  // grade its transfer was built with.
  for (const outcome of outcomes) {
    const transfer = transfers[outcome.index]
    if (!transfer) continue
    if (outcome.landed && outcome.grade)
      transfer.info.metadata = { ...transfer.info.metadata, outcome_grade: outcome.grade }
    await input.host.recordTransfer(transfer).catch(() => undefined)
  }

  const summaryTransfer = buildSummaryTransfer(input, { fanoutID, conversationID, status, outcomes })
  return { kind: "completed", fanoutID, conversationID, status, subtasks: outcomes, summaryTransfer }
}

/**
 * A landed subtask's graded memory records join the project's store
 * (the attempts ethic: only landed work distills). Migration goes
 * through the store API, never file surgery, and re-remembers each
 * record with its content and metadata — session id and grade ride
 * in metadata, so the project's recall still attributes them.
 * Best-effort throughout: memory never sinks a landed merge.
 */
async function migrateLandedMemory(input: { from: string; to: string }): Promise<void> {
  const from = createMemoryStore({ cwd: input.from })
  const to = createMemoryStore({ cwd: input.to })
  if (!from?.list || !to) return
  const existing = to.list ? await to.list().catch(() => []) : []
  const seen = new Set(existing.map((record) => `${record.sessionID ?? ""}|${record.content}`))
  // The record's own container names the worktree it was captured
  // in; in the project's store it must carry the project's container
  // or recall for this project will never surface it.
  const container = containerForDirectory(input.to)
  for (const record of await from.list()) {
    // A landed subtask's per-worktree check_failed record is
    // superseded by the combined verdict that landed it: under
    // combined grading the worktree check is EXPECTED to fail for
    // a partitioned subtask, and distilling "do not retry this
    // approach" for work that landed would poison recall. Held
    // subtasks never migrate at all, so no genuine failure record
    // is lost by skipping these here.
    if (record.outcome === "check_failed") continue
    if (seen.has(`${record.sessionID ?? ""}|${record.content}`)) continue
    await to
      .remember({
        content: record.content,
        container,
        outcome: record.outcome,
        weight: record.weight,
        ...(record.sessionID ? { sessionID: record.sessionID } : {}),
        metadata: record.metadata,
      })
      .catch(() => undefined)
  }
}

function buildSummaryTransfer(
  input: FanoutRunRequest,
  settled: {
    fanoutID: string
    conversationID: string
    status: "succeeded" | "partial" | "failed" | "interrupted"
    outcomes: FanoutSubtaskOutcome[]
  },
): ActorSessionTransfer {
  const started = Math.min(...settled.outcomes.map((outcome) => outcome.startedAt))
  const ended = Math.max(...settled.outcomes.map((outcome) => outcome.endedAt))
  const outcome = settled.status === "succeeded" ? "succeeded" : "failed"
  // The summary session carries the fan-out's own grade: the grade of
  // what landed, on the combined evidence that landed it. Without it
  // the conversation's headline grade falls back to whichever subtask
  // session happens to sit last in the stream — a held subtask's
  // "failed" could headline a fan-out that landed verified work.
  const landedGrades = settled.outcomes.filter((entry) => entry.landed).map((entry) => entry.grade)
  const grade = landedGrades.includes("verified") ? "verified" : landedGrades.includes("attested") ? "attested" : "failed"
  return {
    info: {
      id: input.newSessionID(),
      projectID: input.host.projectID,
      conversationID: settled.conversationID,
      metadata: {
        fanout: "true",
        fanout_id: settled.fanoutID,
        fanout_status: settled.status,
        fanout_landed: `${settled.outcomes.filter((entry) => entry.landed).length}/${settled.outcomes.length}`,
        outcome_grade: grade,
      },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      outcome,
      time: { created: started, updated: ended, idle: ended },
      title: input.title ?? input.message.split("\n")[0]?.slice(0, 80) ?? "Fan-out",
      location: { directory: input.host.recordDirectory },
    },
    messages: [
      { id: input.newMessageID(), type: "user", text: input.message, time: { created: started } },
      {
        id: input.newMessageID(),
        type: "assistant",
        agent: "grist",
        model: { providerID: "grist", id: "fanout" },
        content: [{ type: "text", text: formatFanoutSummary(settled) }],
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: started, completed: ended },
      },
      { id: input.newMessageID(), type: "idle", outcome, time: { created: ended } },
    ],
  }
}

/** The lineage, one line per subtask: actor, grade, landed or held,
 * and where the work lives. This is the summary session's text and
 * the shape the app's lineage panel renders from the endpoint
 * result. */
export function formatFanoutSummary(settled: {
  fanoutID: string
  status: "succeeded" | "partial" | "failed" | "interrupted"
  outcomes: FanoutSubtaskOutcome[]
}): string {
  const landed = settled.outcomes.filter((outcome) => outcome.landed).length
  const lines = [
    settled.status === "succeeded"
      ? `Fan-out complete: all ${settled.outcomes.length} subtasks landed.`
      : settled.status === "partial"
        ? `Fan-out partial: ${landed} of ${settled.outcomes.length} subtasks landed; the rest are held on their branches for review.`
        : settled.status === "interrupted"
          ? `Fan-out stopped: nothing landed. Every subtask's work is held on its branch for review.`
          : `Fan-out failed: no subtask landed. Branches are kept for review where a run produced work.`,
  ]
  for (const outcome of settled.outcomes) {
    const parts = [`${outcome.index + 1}. ${outcome.title} — ${outcome.actor}`]
    if (outcome.status === "refused") parts.push(`refused: ${outcome.error ?? "the run was refused"}`)
    else {
      parts.push(`grade ${outcome.grade ?? "ungraded"}`)
      parts.push(
        outcome.landed
          ? `landed from ${outcome.branch}`
          : `held: ${outcome.heldReason ?? "not landed"} (branch ${outcome.branch})`,
      )
    }
    if (outcome.sessionID) parts.push(`session ${outcome.sessionID}`)
    lines.push(parts.join(" · "))
  }
  return lines.join("\n")
}

/**
 * D-FAN2 decomposition: the native session drafts the split, the
 * user edits it before anything runs. The prompt asks for exactly
 * the JSON shape `parseFanoutProposal` reads back — a fenced block,
 * nothing else — and the parser is strict about the shape while
 * tolerant of where in the reply the block sits.
 */
export function fanoutProposalPrompt(message: string, actors: readonly string[]): string {
  const exampleActor = actors[0] ?? "codex"
  return [
    "Split the following task into 2 to 5 independent subtasks that different coding agents can execute in parallel, each in its own copy of this repository. Subtasks must not depend on each other's output. For each subtask give a short title, the complete self-contained instruction the agent should receive, and which actor should run it.",
    actors.length > 0 ? `Available actors: ${actors.join(", ")}.` : "No actor list was provided; use the actor name \"codex\" for every subtask.",
    "Reply with ONLY a fenced json block of this shape, no other text:",
    "```json",
    "{\"subtasks\": [{\"title\": \"...\", \"message\": \"...\", \"actor\": \"...\"}]}",
    "```",
    "Example of a correct reply:",
    "```json",
    `{"subtasks": [{"title": "Implement the parser", "message": "Implement the parser in parser.ts so its tests pass. Do not modify the tests.", "actor": "${exampleActor}"}, {"title": "Write the docs", "message": "Document the public API in README.md with one example per function.", "actor": "${exampleActor}"}]}`,
    "```",
    "",
    "Task:",
    message,
  ].join("\n")
}

/**
 * The repair pass for a drafting reply the parser could not read:
 * the same ask, stated harder, after a real drafting model wrapped
 * its split in prose (seen live 2026-12-02 — the first-pass prompt
 * alone was not enough for the cheapest rung).
 */
export function fanoutProposalRepairPrompt(message: string, actors: readonly string[]): string {
  return [
    "Your previous reply could not be read as a task split. Reply again with ONLY the fenced json block, no prose before or after it, no explanation.",
    fanoutProposalPrompt(message, actors),
  ].join("\n")
}

export function parseFanoutProposal(text: string): FanoutSubtaskInput[] | undefined {
  for (const candidate of proposalCandidates(text)) {
    const subtasks = parseFanoutSubtasks(candidate)
    if (subtasks) return subtasks
  }
  return undefined
}

export type FanoutProposalDraft = {
  subtasks: FanoutSubtaskInput[] | undefined
  firstText: string
  repairText: string
}

/**
 * The drafting step behind a propose, driven through the caller's
 * `draft` (one generation against the drafting session): ask for
 * the split, and if the reply cannot be read, ask once more with
 * the repair prompt. If the step still yields nothing — the
 * empty-reply flake, where the drafting model returns blank or
 * unreadable text for both asks and a plain retry of the same
 * propose succeeds (seen live 2026-12-02, cheapest rung) — run the
 * whole step once more with the same inputs before giving up.
 * The retry is bounded at exactly one; the returned texts are the
 * final attempt's, kept for the caller's failure log.
 */
export async function draftFanoutProposal(
  draft: (prompt: string) => Promise<string>,
  message: string,
  actors: readonly string[],
): Promise<FanoutProposalDraft> {
  const attempt = async (): Promise<FanoutProposalDraft> => {
    const firstText = await draft(fanoutProposalPrompt(message, actors))
    const first = parseFanoutProposal(firstText)
    if (first) return { subtasks: first, firstText, repairText: "" }
    const repairText = await draft(fanoutProposalRepairPrompt(message, actors))
    return { subtasks: parseFanoutProposal(repairText), firstText, repairText }
  }
  const drafted = await attempt()
  return drafted.subtasks ? drafted : attempt()
}

/**
 * Candidate JSON texts in the reply, most-instructed first: every
 * fenced block, then every balanced object that mentions subtasks,
 * so a reply that wraps bare JSON in prose still drafts. The shape
 * check itself stays strict; only the extraction is lenient.
 */
function* proposalCandidates(text: string): Generator<string> {
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) yield match[1]!
  let from = 0
  while (from < text.length) {
    const start = text.indexOf("{", from)
    if (start === -1) return
    const end = balancedObjectEnd(text, start)
    if (end !== -1) {
      const slice = text.slice(start, end + 1)
      if (slice.includes("\"subtasks\"")) yield slice
    }
    from = start + 1
  }
}

/** Index of the brace that closes the object opening at `start`, string-aware; -1 when it never closes. */
function balancedObjectEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === "\"") inString = false
      continue
    }
    if (ch === "\"") inString = true
    else if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function parseFanoutSubtasks(raw: string): FanoutSubtaskInput[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim())
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const list = (parsed as { subtasks?: unknown }).subtasks
  if (!Array.isArray(list)) return undefined
  const subtasks: FanoutSubtaskInput[] = []
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) return undefined
    const { title, message, actor } = entry as { title?: unknown; message?: unknown; actor?: unknown }
    if (typeof title !== "string" || typeof message !== "string" || typeof actor !== "string") return undefined
    if (!title.trim() || !message.trim() || !actor.trim()) return undefined
    subtasks.push({ title: title.trim(), message: message.trim(), actor: actor.trim() })
  }
  return subtasks.length >= 2 && subtasks.length <= MAX_FANOUT_SUBTASKS ? subtasks : undefined
}
