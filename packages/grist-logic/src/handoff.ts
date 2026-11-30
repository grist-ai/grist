import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { ActorRun, AdapterDriver } from "./actors.js"
import { listAttested, recordAttested, type AttestedRecord } from "./memory/attested.js"
import { estimateMemoryTokens, TEAM_RECALL_TOKEN_BUDGET } from "./memory/team-sync.js"
import type { MemoryHit, MemoryRecord, MemoryStore } from "./memory/types.js"

/**
 * S-UNI2 — handoff and memory across actors (UNI spec §§4.3, 4.4, 5.3).
 *
 * When an external run starts, Grist assembles a handoff packet: the
 * conversation goal and current request, decisions and deliverables
 * already posted, the failed approaches list for this work, recalled
 * verified memory under the standing recall budget, the code map
 * snapshot reference, and pointers to artifacts. The packet is rendered
 * per adapter (§5.3), stored with the run so what the actor was told is
 * auditable, and after the run the outcome is graded (§4.4): verified
 * only when Grist re-checks the claim itself, attested when the actor
 * merely reports it, failed at full strength with no verification bar.
 */

export type OutcomeGrade = "verified" | "attested" | "failed"

/** The §5.3 rendering ladder, best first. */
export type HandoffRendering = "context_file" | "system_prompt" | "prompt_prefix"

export type FailedApproach = {
  /** What was tried, in one line. */
  approach: string
  /** The evidence it failed: the record's own wording. */
  evidence: string
  /** The session whose run proved it failed, when known. */
  run?: string
  /** The actor that ran it, when the failure came from an external run. */
  actor?: string
}

export type HandoffPacket = {
  version: 1
  goal?: string
  request: string
  decisions: string[]
  deliverables: string[]
  failedApproaches: FailedApproach[]
  /** Verified memory contents only — attested material never lands here. */
  verifiedMemory: string[]
  /** Reported-but-unverified context, labelled as such at render time. */
  attestedContext: { content: string; actor?: string }[]
  codeMap?: { name: string; commitSha: string; stale: boolean }
  /** Pointers to filesystem artifacts, never copies. */
  artifacts: string[]
}

/** One posted-stream item, reduced to what packet assembly reads. */
export type HandoffPostedItem = {
  kind: string
  text?: string
  status?: string
  actor?: string
  files?: string[]
}

const MAX_DECISIONS = 8
const MAX_FAILED_APPROACHES = 8
const MAX_ATTESTED = 5

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? flat.slice(0, max - 3) + "..." : flat
}

/**
 * Assemble the packet from gathered sources. Pure: the caller fetches
 * (conversation view, memory recall, attested list, team journal), this
 * shapes and budgets. Verified memory is trimmed to the standing recall
 * budget with the same posture as mergeRecallHits: ranked order kept,
 * at least the top entry always survives.
 */
export function assembleHandoffPacket(input: {
  goal?: string
  request: string
  posted: readonly HandoffPostedItem[]
  failedApproaches: readonly FailedApproach[]
  verifiedHits: readonly { content: string }[]
  attested: readonly { content: string; actor?: string }[]
  codeMap?: { name: string; commitSha: string; stale: boolean }
  artifacts?: readonly string[]
  budgetTokens?: number
}): HandoffPacket {
  const decisions: string[] = []
  const deliverables: string[] = []
  const artifacts = new Set<string>(input.artifacts ?? [])
  for (const item of input.posted) {
    if (item.kind === "message" && item.text && decisions.length < MAX_DECISIONS) {
      decisions.push(truncate(item.text, 600))
    }
    if (item.kind === "outcome" && item.status) {
      deliverables.push(`A run${item.actor ? ` by actor ${item.actor}` : ""} ended ${item.status}.`)
    }
    if (item.kind === "files" && item.files) {
      for (const file of item.files) artifacts.add(file)
    }
  }
  const budget = input.budgetTokens ?? TEAM_RECALL_TOKEN_BUDGET
  const verifiedMemory: string[] = []
  let used = 0
  for (const hit of input.verifiedHits) {
    const cost = estimateMemoryTokens(hit.content) + 16
    if (verifiedMemory.length > 0 && used + cost > budget) continue
    verifiedMemory.push(hit.content)
    used += cost
  }
  return {
    version: 1,
    ...(input.goal ? { goal: input.goal } : {}),
    request: input.request,
    decisions,
    deliverables,
    failedApproaches: input.failedApproaches.slice(0, MAX_FAILED_APPROACHES),
    verifiedMemory,
    attestedContext: input.attested.slice(0, MAX_ATTESTED),
    ...(input.codeMap ? { codeMap: input.codeMap } : {}),
    artifacts: [...artifacts],
  }
}

/**
 * Failed approaches from memory records and recall hits: every
 * `check_failed` entry is a proven failure, whoever recorded it
 * (native distiller or an earlier actor's grading). Records carry the
 * structured fields (the request that was attempted, the actor) in
 * metadata when grading wrote them; older native records fall back to
 * their content's first line as the approach.
 */
export function failedApproachesFromRecords(
  records: readonly Pick<MemoryRecord, "content" | "outcome" | "sessionID" | "metadata">[],
): FailedApproach[] {
  const seen = new Set<string>()
  const approaches: FailedApproach[] = []
  for (const record of records) {
    if (record.outcome !== "check_failed") continue
    if (seen.has(record.content)) continue
    seen.add(record.content)
    approaches.push({
      approach: truncate(record.metadata?.request ?? record.content, 200),
      evidence: truncate(record.content, 600),
      ...(record.sessionID ? { run: record.sessionID } : {}),
      ...(record.metadata?.actor ? { actor: record.metadata.actor } : {}),
    })
  }
  return approaches
}

export function failedApproachesFromHits(hits: readonly Pick<MemoryHit, "content" | "outcome">[]): FailedApproach[] {
  return failedApproachesFromRecords(
    hits
      .filter((hit) => hit.outcome === "check_failed")
      .map((hit) => ({ content: hit.content, outcome: "check_failed" as const, sessionID: undefined, metadata: undefined })),
  )
}

/** Render the packet as the brief the actor reads. */
export function renderHandoffPacket(packet: HandoffPacket): string {
  const lines: string[] = [
    "# Handoff from Grist",
    "",
    "You are continuing work inside a Grist conversation. Another agent (or an earlier run) may have worked on this before you. What follows is what Grist knows: the goal, what has been decided and delivered, approaches that already failed, and memory verified in this repository.",
  ]
  if (packet.goal) lines.push("", "## Goal", "", packet.goal)
  lines.push("", "## Current request", "", packet.request)
  if (packet.decisions.length > 0 || packet.deliverables.length > 0) {
    lines.push("", "## Already posted to this conversation")
    for (const decision of packet.decisions) lines.push("", decision)
    for (const deliverable of packet.deliverables) lines.push(`- ${deliverable}`)
  }
  if (packet.failedApproaches.length > 0) {
    lines.push(
      "",
      "## Failed approaches: do not retry these",
      "",
      "Each of these was tried and failed, with the evidence recorded. Do not repeat one unless you can say what has changed since it failed.",
    )
    for (const failed of packet.failedApproaches) {
      lines.push(`- Approach: ${failed.approach}`)
      lines.push(`  Evidence: ${failed.evidence}`)
      if (failed.actor || failed.run) {
        lines.push(`  Proven by: ${[failed.actor ? `actor ${failed.actor}` : undefined, failed.run ? `run ${failed.run}` : undefined].filter(Boolean).join(", ")}`)
      }
    }
  }
  if (packet.verifiedMemory.length > 0) {
    lines.push("", "## Verified memory for this repository", "", "These lessons were verified by Grist (a check ran, a test passed, a user confirmed). Trust them.")
    for (const entry of packet.verifiedMemory) lines.push(`- ${entry}`)
  }
  if (packet.attestedContext.length > 0) {
    lines.push(
      "",
      "## Attested context: reported, NOT verified",
      "",
      "Other actors reported the outcomes below, but Grist could not independently check them. Treat them as claims, not facts.",
    )
    for (const entry of packet.attestedContext) {
      lines.push(`- ${entry.content}${entry.actor ? ` (reported by actor ${entry.actor})` : ""}`)
    }
  }
  if (packet.codeMap) {
    lines.push(
      "",
      "## Code map",
      "",
      `The shared code map snapshot "${packet.codeMap.name}" was generated at commit ${packet.codeMap.commitSha}${packet.codeMap.stale ? " and is STALE against the current commit: prefer the code itself where they disagree" : ""}.`,
    )
  }
  if (packet.artifacts.length > 0) {
    lines.push("", "## Artifacts in the filesystem")
    for (const artifact of packet.artifacts) lines.push(`- ${artifact}`)
  }
  return lines.join("\n")
}

/**
 * The best rendering a driver genuinely accepts (§5.3). Five runners
 * take a real instruction channel: Claude Code accepts
 * `--append-system-prompt`, Codex accepts the `developer_instructions`
 * config override, OpenCode accepts an agent defined through
 * inline config content whose `prompt` is its system prompt, Grok
 * accepts `--rules` (its headless flag for custom system-prompt
 * rules), and Antigravity accepts its ACP session/new `_meta`
 * system-prompt append, advertised in its initialize result (the
 * ACP runner falls back to the prefix for an agent that does not
 * advertise it, so the packet is delivered either way). The
 * worktree brief file that tops the ladder would mean writing into
 * CLAUDE.md / AGENTS.md, which are the user's own files, so the
 * instruction channel is the best available that leaves the worktree
 * untouched. Drivers without an instruction channel (Hermes,
 * OpenClaw and Cursor: their rules files are likewise the user's
 * own, and none documents a per-run system prompt flag; the generic
 * ACP driver: the protocol has no standard system-prompt parameter)
 * fall back to the prompt prefix, honestly recorded as such.
 */
export function handoffRenderingFor(driver: AdapterDriver): HandoffRendering {
  if (
    driver === "claude_code" ||
    driver === "codex" ||
    driver === "opencode" ||
    driver === "grok_build" ||
    driver === "antigravity"
  ) {
    return "system_prompt"
  }
  return "prompt_prefix"
}

/** Apply the rendering decision to one invocation: packet text in the instruction channel, or prefixed to the prompt. */
export function renderInvocation(input: {
  driver: AdapterDriver
  packet: HandoffPacket
  basePrompt: string
}): { rendering: HandoffRendering; prompt: string; instructions?: string } {
  const rendering = handoffRenderingFor(input.driver)
  const text = renderHandoffPacket(input.packet)
  if (rendering === "system_prompt") return { rendering, prompt: input.basePrompt, instructions: text }
  if (rendering === "prompt_prefix") return { rendering, prompt: `${text}\n\n${input.basePrompt}` }
  return { rendering, prompt: input.basePrompt }
}

// ---------------------------------------------------------------------------
// Packet storage: the exact packet an actor received, kept with the run.
// ---------------------------------------------------------------------------

export type StoredHandoffPacket = {
  version: 1
  sessionID: string
  actor: string
  driver: string
  rendering: HandoffRendering
  storedAt: number
  packet: HandoffPacket
}

/** Repo-relative path of a run's stored packet (the pointer session metadata carries). */
export function handoffPacketPath(sessionID: string): string {
  return `.grist/handoff/${sessionID}.json`
}

export function storeHandoffPacket(directory: string, stored: StoredHandoffPacket): string {
  const file = path.join(directory, handoffPacketPath(stored.sessionID))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(stored, null, 2) + "\n")
  return handoffPacketPath(stored.sessionID)
}

export function loadHandoffPacket(directory: string, sessionID: string): StoredHandoffPacket | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(directory, handoffPacketPath(sessionID)), "utf8")) as StoredHandoffPacket
    return parsed && parsed.version === 1 && parsed.packet ? parsed : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Git state: what Grist reads to grade a coding run (§4.4).
// ---------------------------------------------------------------------------

export type GitFileState = {
  head?: string
  /** Path → hash of (porcelain status, diff against HEAD, untracked bytes). */
  files: Record<string, string>
}

type GitExec = (args: string[], cwd: string) => string

function defaultGitExec(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 })
}

function hashParts(parts: (string | Buffer)[]): string {
  const hash = createHash("sha256")
  for (const part of parts) {
    hash.update(part)
    hash.update("\0")
  }
  return hash.digest("hex")
}

/**
 * Snapshot the worktree's checkable state: HEAD plus, for every path
 * git reports dirty, a hash of its status and its diff against HEAD
 * (and its bytes when untracked). Comparing two snapshots says exactly
 * which files a run changed, including a file that was already dirty
 * and was edited again. Outside a git repo the snapshot is empty.
 */
export function snapshotGitState(directory: string, exec: GitExec = defaultGitExec): GitFileState {
  let head: string | undefined
  try {
    head = exec(["rev-parse", "HEAD"], directory).trim() || undefined
  } catch {
    head = undefined
  }
  let status = ""
  try {
    status = exec(["status", "--porcelain=v1", "-z"], directory)
  } catch {
    return { ...(head ? { head } : {}), files: {} }
  }
  const files: Record<string, string> = {}
  const entries = status.split("\0").filter((entry) => entry.length > 0)
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!
    const code = entry.slice(0, 2)
    const file = entry.slice(3)
    if (!file) continue
    // A rename/copy entry is followed by its source path entry.
    if (code.includes("R") || code.includes("C")) index++
    let diff = ""
    try {
      diff = exec(["diff", "HEAD", "--", file], directory)
    } catch {
      diff = ""
    }
    let bytes: Buffer = Buffer.alloc(0)
    if (code === "??") {
      try {
        const full = path.join(directory, file)
        if (fs.statSync(full).isFile()) bytes = fs.readFileSync(full).subarray(0, 1024 * 1024)
      } catch {
        bytes = Buffer.alloc(0)
      }
    }
    files[file] = hashParts([code, diff, bytes])
  }
  return { ...(head ? { head } : {}), files }
}

/** Paths whose checkable state differs between two snapshots. */
export function changedFilesBetween(before: GitFileState, after: GitFileState, directory?: string, exec: GitExec = defaultGitExec): string[] {
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)])
  const changed = [...paths].filter((file) => before.files[file] !== after.files[file])
  if (directory && before.head && after.head && before.head !== after.head) {
    try {
      const committed = exec(["diff", "--name-only", `${before.head}..${after.head}`], directory)
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
      for (const file of committed) if (!changed.includes(file)) changed.push(file)
    } catch {
      // Head moved in a way diff cannot read; the dirty-file set stands.
    }
  }
  return changed.toSorted()
}

// ---------------------------------------------------------------------------
// Outcome grading (§4.4) and capture.
// ---------------------------------------------------------------------------

export type CheckVerdict =
  | { status: "passed"; outputTail?: string }
  | { status: "failed"; outputTail?: string }
  | { status: "errored"; error: string }
  | { status: "unavailable"; reason: string }

/**
 * Run a check command fresh in a directory and judge it by exit code
 * alone, the attempts machinery's semantics (S-ENV3): whatever the
 * command asserts, it asserts against the tree as it stands now.
 */
export function runCheckCommand(
  directory: string,
  command: string,
  timeoutMs = 600_000,
): Promise<Exclude<CheckVerdict, { status: "unavailable" }>> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { cwd: directory, stdio: ["ignore", "pipe", "pipe"], env: process.env })
    let output = ""
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-8192)
    }
    child.stdout.on("data", append)
    child.stderr.on("data", append)
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolve({ status: "errored", error: `check timed out after ${timeoutMs / 1000}s` })
    }, timeoutMs)
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ status: "errored", error: error.message })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      const outputTail = output.trim().split("\n").slice(-12).join("\n").slice(-2000)
      if (code === 0) resolve({ status: "passed", ...(outputTail ? { outputTail } : {}) })
      else resolve({ status: "failed", ...(outputTail ? { outputTail } : {}) })
    })
  })
}

/** The grade decision, pure: run status, what changed, and what Grist's own re-check found. */
export function decideOutcomeGrade(input: {
  runStatus: ActorRun["status"]
  changedFiles: readonly string[]
  verify: CheckVerdict
}): { grade: OutcomeGrade; reason: string } {
  if (input.runStatus === "failed") return { grade: "failed", reason: "the run failed" }
  if (input.runStatus === "interrupted") return { grade: "failed", reason: "the run was interrupted" }
  if (input.runStatus === "unavailable") return { grade: "failed", reason: "the actor was unavailable" }
  if (input.verify.status === "unavailable") {
    return { grade: "attested", reason: input.verify.reason }
  }
  if (input.verify.status === "errored") {
    return { grade: "attested", reason: `the check could not be run (${input.verify.error})` }
  }
  if (input.verify.status === "failed") {
    return { grade: "failed", reason: "Grist re-ran the check after the run and it failed" }
  }
  if (input.changedFiles.length === 0) {
    return { grade: "attested", reason: "the run left no checkable change for the passing check to verify" }
  }
  return { grade: "verified", reason: "Grist re-ran the check after the run and it passed over the run's changes" }
}

export type CaptureActorOutcomeResult = {
  grade: OutcomeGrade
  reason: string
  changedFiles: string[]
  /** The verified/failed memory record written, when capture landed. */
  record?: MemoryRecord
  /** The attested record written, when the grade is attested. */
  attested?: AttestedRecord
  verify?: { command: string; status: CheckVerdict["status"]; outputTail?: string }
}

function shortFileList(files: readonly string[]): string {
  const shown = files.slice(0, 6)
  return shown.join(", ") + (files.length > shown.length ? `, +${files.length - shown.length} more` : "")
}

/**
 * Grade one finished external run and capture the outcome on the
 * store's existing terms (§4.4):
 *
 * - Failed (the run failed, was interrupted, or Grist's re-check
 *   failed): a `check_failed` record at full strength, the same store
 *   and outcome kind native failure distillation writes.
 * - Verified (run succeeded, it changed files, and the repo's check
 *   command, discovered by the attempts machinery, passes when Grist
 *   re-runs it fresh): a `tests_passed` record, deduped by signature
 *   like native success distillation.
 * - Attested (everything else a successful run can be): the report is
 *   written to the attested store, never the memory store, so recall
 *   can never serve it as verified.
 *
 * The check runs only for a succeeded run with a discovered command:
 * a failed run is failed without spending a check on it.
 */
export async function captureActorOutcome(input: {
  /** The memory store, when memory is enabled. Without one the grade is still decided and attested reports still land; verified/failed records simply have nowhere to go. */
  store?: MemoryStore
  directory: string
  container: string
  actor: string
  /** The registration's cost class (S-UNI5): recorded with the
   * outcome so the container's metered-spend accounting keys on
   * what the actor was when it ran, not on a later edit. */
  costClass?: string
  request: string
  run: ActorRun
  sessionID: string
  before: GitFileState
  after: GitFileState
  verifyCommand?: { command: string; source: string }
  runCheck?: typeof runCheckCommand
  now?: number
}): Promise<CaptureActorOutcomeResult> {
  const changedFiles = changedFilesBetween(input.before, input.after, input.directory)
  let verify: CheckVerdict = { status: "unavailable", reason: "no check command is available in this repo" }
  if (input.run.status === "succeeded" && input.verifyCommand) {
    const verdict = await (input.runCheck ?? runCheckCommand)(input.directory, input.verifyCommand.command)
    verify =
      verdict.status === "passed"
        ? { status: "passed", ...(verdict.outputTail ? { outputTail: verdict.outputTail } : {}) }
        : verdict.status === "failed"
          ? { status: "failed", ...(verdict.outputTail ? { outputTail: verdict.outputTail } : {}) }
          : verdict
  }
  const { grade, reason } = decideOutcomeGrade({ runStatus: input.run.status, changedFiles, verify })
  const verifyInfo =
    input.verifyCommand && input.run.status === "succeeded"
      ? {
          command: input.verifyCommand.command,
          status: verify.status,
          ...(verify.status === "passed" || verify.status === "failed" ? (verify.outputTail ? { outputTail: verify.outputTail } : {}) : {}),
        }
      : undefined

  // The run's real reported cost and usage, recorded with every
  // grade (S-UNI5): the metered cap and the cross-actor audit trail
  // account from these fields, and they carry only what the driver
  // actually reported — a run with no reported cost leaves the
  // fields absent, which accounting reads as unpriced usage.
  const costMetadata: Record<string, string> = {
    ...(input.costClass ? { cost_class: input.costClass } : {}),
    ...(input.run.costUSD !== undefined ? { cost_usd: String(input.run.costUSD) } : {}),
    ...(input.run.inputTokens !== undefined ? { input_tokens: String(input.run.inputTokens) } : {}),
    ...(input.run.outputTokens !== undefined ? { output_tokens: String(input.run.outputTokens) } : {}),
  }

  if (grade === "failed") {
    const rechecked = input.run.status === "succeeded" && verify.status === "failed"
    const evidence = rechecked
      ? `Grist re-ran "${input.verifyCommand!.command}" after the run and it failed${verify.status === "failed" && verify.outputTail ? `: ${truncate(verify.outputTail, 300)}` : ""}`
      : truncate(input.run.error ?? input.run.text ?? "", 300) || "no output was captured"
    const record = await input.store?.remember({
      content:
        `Failed approach (${input.container}): actor ${input.actor} attempted "${truncate(input.request, 200)}" and ${rechecked ? "reported success, but the verification failed" : "the run did not succeed"}. ` +
        `Evidence: ${evidence}. Do not retry this approach without new evidence.`,
      container: input.container,
      outcome: "check_failed",
      sessionID: input.sessionID,
      metadata: {
        kind: "actor_failed_approach",
        actor: input.actor,
        grade: "failed",
        request: truncate(input.request, 300),
        ...costMetadata,
        ...(rechecked && input.verifyCommand ? { check: input.verifyCommand.command } : {}),
      },
    })
    return { grade, reason, changedFiles, ...(record ? { record } : {}), ...(verifyInfo ? { verify: verifyInfo } : {}) }
  }

  if (grade === "verified") {
    const command = input.verifyCommand!.command
    const signature = `${[...changedFiles].toSorted().join(",")}|${command.toLowerCase().replace(/\s+/g, " ")}`
    if (input.store?.list) {
      const existing = await input.store.list().catch(() => [])
      if (existing.some((record) => record.metadata?.signature === signature && record.metadata?.actor === input.actor)) {
        return { grade, reason, changedFiles, ...(verifyInfo ? { verify: verifyInfo } : {}) }
      }
    }
    const record = await input.store?.remember({
      content:
        `Verified change (${input.container}): actor ${input.actor} edited ${shortFileList(changedFiles)}. ` +
        `Check "${command}" passed when Grist re-ran it after the run.`,
      container: input.container,
      outcome: "tests_passed",
      sessionID: input.sessionID,
      metadata: { kind: "verified_change", actor: input.actor, grade: "verified", signature, ...costMetadata },
    })
    return { grade, reason, changedFiles, ...(record ? { record } : {}), ...(verifyInfo ? { verify: verifyInfo } : {}) }
  }

  const attested = recordAttested({
    cwd: input.directory,
    content:
      `Attested outcome (${input.container}): actor ${input.actor} reported success on "${truncate(input.request, 200)}". ` +
      `Grist could not independently verify it (${reason}).${input.run.text ? ` Report: ${truncate(input.run.text, 400)}` : ""}`,
    container: input.container,
    actor: input.actor,
    sessionID: input.sessionID,
    ...(input.costClass ? { costClass: input.costClass } : {}),
    ...(input.run.costUSD !== undefined ? { costUSD: input.run.costUSD } : {}),
    ...(input.run.inputTokens !== undefined ? { inputTokens: input.run.inputTokens } : {}),
    ...(input.run.outputTokens !== undefined ? { outputTokens: input.run.outputTokens } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  })
  return { grade, reason, changedFiles, attested, ...(verifyInfo ? { verify: verifyInfo } : {}) }
}

/** Attested context for one container, in packet shape. */
export function attestedContextFor(directory: string, container: string): { content: string; actor?: string }[] {
  return listAttested({ cwd: directory, container }).map((record) => ({ content: record.content, actor: record.actor }))
}
