import { createHash, randomBytes } from "node:crypto"
import path from "node:path"
import { agentAdapterValid, parseAgentAdapter } from "../actors.js"
import { mcpServerDefinitionValid } from "../mcp-servers.js"
import { gatewayAuthHeaders, loadInviteConfig } from "../invite-config.js"
import { gristLog, gristWarn } from "../debug.js"
import { PUBLIC_RUNGS } from "../rung.js"
import { findSecretKind } from "./secrets-scan.js"
import {
  loadTeamSyncState,
  saveTeamSyncState,
  type QueueResult,
  type TeamObjectJournal,
  type TeamObjectKind,
  type TeamObjectManifestEntry,
  type TeamObjectWire,
  type TeamSyncDeps,
  type TeamSyncState,
} from "./team-sync.js"

/**
 * Team object sync — the harness side of the agent filesystem
 * (filesystem spec v1 §6, slice S-FS2). Objects (skills, agent
 * definitions) ride the same protocol as team memory but as a SECOND
 * stream: their own gateway seq space, their own journal cursor, the
 * same per-repo opt-in switch and the same best-effort posture — sync
 * never blocks or fails a session, and a repo that never opted in makes
 * zero object calls.
 *
 * The mirror asymmetry (§6) is the one real difference from memory:
 * object bodies are NOT inlined into the journal. Pulled heads are
 * materialized as files the harness's loaders already understand —
 * skills as `<name>/SKILL.md`, agent definitions as `<name>.md` in the
 * harness's markdown definition format — and the journal keeps only a
 * manifest (chain key → head id, seq, content hash, path).
 *
 * Artifacts (S-FS3) ride the same stream but are evidence, not
 * instruction: they materialize as plain verbatim files under the
 * `artifact/` area, which no skill or agent loader scans, and nothing
 * loads them by name — they are kept for browsing and for the run that
 * later cites them.
 *
 * Containers: a repo's own objects materialize under `.grist/team/`;
 * team-global objects (the reserved container below) under
 * `.grist/team-global/`, a lower-precedence root the loaders scan
 * first, so a repo's own copy shadows the team-global one exactly as a
 * repo-local definition shadows a team one (D-FS6). Objects from other
 * repos' containers are never pulled into this repo.
 */

/**
 * The reserved container for team-global objects (filesystem spec v1
 * §4). The spec reserves a container without naming it; S-FS1 treated
 * container as opaque, so the name is fixed here, where it is first
 * consumed. The colon makes a collision with a real repo directory
 * basename (the per-repo container) a practical impossibility.
 */
export const TEAM_GLOBAL_CONTAINER = "team:global"

/** Gateway push batch cap and per-kind body caps (filesystem spec v1 §§5–6). */
const PUSH_BATCH = 50
const BODY_CAPS: Record<TeamObjectKind, number> = {
  skill: 32 * 1024,
  agent_definition: 32 * 1024,
  artifact: 64 * 1024,
  listener: 32 * 1024,
  workflow: 32 * 1024,
  // Code-map snapshots are whole generated graphs (S-FS4d), not
  // authored documents — the cap matches the gateway's.
  code_map: 256 * 1024,
  bot: 32 * 1024,
  actor_policy: 32 * 1024,
  mcp_server: 32 * 1024,
}
/** Slug rule, mirrored from the gateway's admission (TEAM_OBJECT_NAME). */
const OBJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** Branch label rule, mirrored from the gateway's admission (TEAM_OBJECT_BRANCH). */
const BRANCH_LABEL = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** Kinds that may carry a branch label, mirrored from the gateway's
 * admission allowlist (S-FS4e): listener and workflow heads govern
 * behavior, so those chains stay single-line. */
const BRANCHABLE_KINDS: readonly TeamObjectKind[] = ["skill", "agent_definition", "artifact"]

/** The branch label an object's metadata carries, if any (S-FS4e). */
export function teamObjectBranchLabel(metadata: Record<string, unknown>): string | null {
  const branch = metadata?.branch
  return typeof branch === "string" && branch.length > 0 ? branch : null
}

export type TeamObjectDeps = TeamSyncDeps & {
  removeFile?: (path: string) => Promise<void>
  removeDir?: (path: string) => Promise<void>
  /** The repo's own container; defaults to the directory basename, as memory's does. */
  container?: string
}

const defaultRemoveFile = async (file: string) => {
  const fsp = await import("node:fs/promises")
  await fsp.rm(file, { force: true })
}
const defaultRemoveDir = async (dir: string) => {
  const fsp = await import("node:fs/promises")
  await fsp.rm(dir, { recursive: true, force: true })
}

/** The repo's own container: the directory basename, mirroring the memory sink. */
export function containerForDirectory(cwd: string): string {
  return cwd.split("/").filter(Boolean).pop() ?? "default"
}

/** Journal key for one version chain: (kind, container, name) is the chain's identity. */
export function teamObjectChainKey(kind: TeamObjectKind, container: string, name: string): string {
  return `${kind}:${container}:${name}`
}

/** Root the repo's own team objects materialize under (filesystem spec v1 §6). */
export function teamObjectsRoot(cwd: string): string {
  return path.join(cwd, ".grist", "team")
}

/** Root team-global objects materialize under — the lower-precedence sibling of `.grist/team`. */
export function teamGlobalObjectsRoot(cwd: string): string {
  return path.join(cwd, ".grist", "team-global")
}

function rootForContainer(cwd: string, container: string, ownContainer: string): string {
  return container === TEAM_GLOBAL_CONTAINER ? teamGlobalObjectsRoot(cwd) : teamObjectsRoot(cwd)
}

/**
 * Where one chain's head materializes. Skills are directories holding a
 * SKILL.md (the shape the skill loader scans); agent definitions are
 * single markdown files in the harness's definition format; artifacts
 * are plain files in their own area, which no loader scans.
 */
export function teamObjectPath(
  cwd: string,
  ownContainer: string,
  object: { kind: TeamObjectKind; container: string; name: string },
): string {
  const root = rootForContainer(cwd, object.container, ownContainer)
  if (object.kind === "skill") return path.join(root, "skill", object.name, "SKILL.md")
  if (object.kind === "agent_definition") return path.join(root, "agent_definition", `${object.name}.md`)
  // Actor policy (S-UNI5) materializes verbatim as JSON: it is
  // governance data the enforcing clients read from the mirror,
  // like an artifact — no loader scans it, the policy reader does.
  if (object.kind === "actor_policy") return path.join(root, "actor_policy", `${object.name}.json`)
  // MCP server registrations (S-MCPG3) materialize verbatim as JSON
  // too: the local broker reads them from the mirror, like the
  // policy reader reads policies.
  if (object.kind === "mcp_server") return path.join(root, "mcp_server", `${object.name}.json`)
  return path.join(root, "artifact", object.name)
}

export function hashTeamObjectContent(content: string): string {
  return createHash("sha256").update(content).digest("hex")
}

export function newTeamObjectId(): string {
  return `obj_${randomBytes(12).toString("hex")}`
}

/**
 * The flat `key: value` fields of a leading `---` frontmatter block —
 * the same deliberately shallow scan the gateway's admission runs, so
 * local validation and gateway validation read a file the same way.
 */
export function parseObjectFrontmatter(content: string): {
  present: boolean
  closed: boolean
  fields: Record<string, string>
  /** The content after the closing fence (the whole input when no block is present). */
  rest: string
} {
  if (!content.startsWith("---")) return { present: false, closed: true, fields: {}, rest: content }
  const lines = content.split("\n")
  if (lines[0]?.trim() !== "---") return { present: false, closed: true, fields: {}, rest: content }
  const fields: Record<string, string> = {}
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim()
    if (line === "---" || line === "...") {
      return { present: true, closed: true, fields, rest: lines.slice(i + 1).join("\n") }
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (match?.[1] && match[2] !== undefined) {
      fields[match[1]] = match[2].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")
    }
  }
  return { present: true, closed: false, fields, rest: content }
}

/** A YAML string list in flow (`[a, b]`) or block (`- a` lines) form, read shallowly. */
function parseStringList(raw: string | undefined, blockLines: string[]): string[] | undefined {
  if (raw !== undefined && raw.trim()) {
    const trimmed = raw.trim()
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      return trimmed
        .slice(1, -1)
        .split(",")
        .map((item) => item.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1"))
        .filter((item) => item.length > 0)
    }
    return [trimmed.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")]
  }
  if (blockLines.length === 0) return undefined
  return blockLines
    .map((line) => line.trim().replace(/^-\s*/, "").replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1"))
    .filter((item) => item.length > 0)
}

/** Frontmatter fields plus any block-list lines that follow a `key:` line (for `tools:`). */
function parseDefinitionFrontmatter(content: string): {
  present: boolean
  closed: boolean
  fields: Record<string, string>
  lists: Record<string, string[]>
  rest: string
} {
  const base = parseObjectFrontmatter(content)
  const lists: Record<string, string[]> = {}
  if (base.present && base.closed) {
    const lines = content.split("\n")
    let current: string | undefined
    for (let i = 1; i < lines.length; i++) {
      const raw = lines[i] ?? ""
      const line = raw.trim()
      if (line === "---" || line === "...") break
      if (/^-\s+/.test(line) && current) {
        ;(lists[current] ??= []).push(line)
        continue
      }
      const match = /^([A-Za-z0-9_-]+):/.exec(line)
      current = match?.[1]
    }
  }
  return { ...base, lists }
}

/**
 * Local admission, mirroring the gateway's boundary checks reason for
 * reason (filesystem spec v1 §5): a publish that would be rejected is
 * refused here with the gateway's own reason, before anything is
 * queued. Verified-kinds-only does NOT apply — that rule is memory's
 * (D-FS4); documents are admitted on schema validity + secrets scan.
 */
/**
 * Plain text, mirroring the gateway's artifact check: no C0 control
 * characters other than tab, newline, form feed, and carriage return;
 * no DEL; and no U+FFFD — the mark of binary data forced through a
 * UTF-8 decode.
 */
function isPlainText(body: string): boolean {
  for (const char of body) {
    if (char === "\uFFFD") return false
    const code = char.codePointAt(0) ?? 0
    if (code === 0x7f) return false
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0c && code !== 0x0d) {
      return false
    }
  }
  return true
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function keysWithin(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function shortText(value: unknown, max: number): boolean {
  if (typeof value !== "string") return false
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= max
}

function workflowScheduleValid(value: unknown): boolean {
  const schedule = recordValue(value)
  if (!schedule) return false
  if (schedule.kind === "interval") {
    if (!keysWithin(schedule, ["kind", "everyMinutes"])) return false
    const every = schedule.everyMinutes
    return typeof every === "number" && Number.isInteger(every) && every >= 1 && every <= 525_600
  }
  if (schedule.kind === "daily" || schedule.kind === "weekly") {
    const allowed = schedule.kind === "daily" ? ["kind", "at"] : ["kind", "weekday", "at"]
    if (!keysWithin(schedule, allowed)) return false
    if (typeof schedule.at !== "string" || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(schedule.at)) {
      return false
    }
    if (schedule.kind === "daily") return true
    const weekday = schedule.weekday
    return typeof weekday === "number" && Number.isInteger(weekday) && weekday >= 0 && weekday <= 6
  }
  return false
}

function workflowEnvelopeValid(value: unknown): boolean {
  const envelope = recordValue(value)
  if (!envelope) return false
  const caps = [envelope.max_runs_per_day, envelope.max_spend_per_day_usd, envelope.max_spend_per_run_usd]
  return caps.every((cap) => typeof cap === "number" && Number.isFinite(cap) && cap > 0)
}

/** The D8 v1 trigger set, mirrored from the gateway's listeners.ts. */
const LISTENER_EVENT_KINDS = ["ci_failure", "issue_opened", "issue_labeled", "pr_opened", "pr_labeled"]
const LISTENER_REPO_SHAPE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function listenerText(value: unknown, max = 256): boolean {
  if (typeof value !== "string") return false
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= max
}

/** Mirror of the gateway's parseListenerEnvelope (grist-gateway listeners.ts). */
function listenerEnvelopeValid(value: unknown): boolean {
  const envelope = recordValue(value)
  if (!envelope) return false
  const runs = envelope.max_runs_per_day
  const perDay = envelope.max_spend_per_day_usd
  const perRun = envelope.max_spend_per_run_usd
  if (typeof runs !== "number" || !Number.isInteger(runs) || runs < 1 || runs > 100_000) return false
  if (typeof perDay !== "number" || !Number.isFinite(perDay) || perDay <= 0 || perDay > 1_000_000) {
    return false
  }
  if (typeof perRun !== "number" || !Number.isFinite(perRun) || perRun <= 0 || perRun > perDay) {
    return false
  }
  return true
}

/**
 * Mirror of the gateway's listener definition parser (grist-gateway
 * `listeners.ts` parseListenerDefinition, next-block spec §6): a JSON
 * document with a trigger from the D8 set, a filter whose repo is
 * required, an optional target, and the required spend envelope
 * (D16 — no defaults that spend). Unlike the workflow parser, the
 * gateway's listener parser reads the fields it knows and does not
 * allowlist keys, so this mirror does the same. Envelope-vs-ceiling
 * and enabling policy are the gateway's checks against the store,
 * not this side's — but a shape failure here is the gateway's
 * `invalid_schema`, refused locally before anything is queued.
 */
function listenerDefinitionValid(body: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return false
  }
  const definition = recordValue(parsed)
  if (!definition) return false
  if (definition.version !== undefined && definition.version !== 1) return false
  const trigger = recordValue(definition.trigger)
  if (!trigger) return false
  if (trigger.source !== "github" && trigger.source !== "generic") return false
  if (typeof trigger.event !== "string" || !LISTENER_EVENT_KINDS.includes(trigger.event)) return false
  const filter = recordValue(definition.filter)
  if (!filter) return false
  if (!listenerText(filter.repo) || !LISTENER_REPO_SHAPE.test((filter.repo as string).trim())) {
    return false
  }
  for (const field of ["workflow", "branch", "label", "conclusion"] as const) {
    if (filter[field] !== undefined && !listenerText(filter[field])) return false
  }
  if (definition.target !== undefined) {
    const target = recordValue(definition.target)
    if (!target) return false
    for (const field of ["environment", "conversation", "agent"] as const) {
      if (target[field] !== undefined && !listenerText(target[field])) return false
    }
    if (target.prompt_template !== undefined && !listenerText(target.prompt_template, 8192)) {
      return false
    }
  }
  if (!listenerEnvelopeValid(definition.envelope)) return false
  if (definition.enabled !== undefined && typeof definition.enabled !== "boolean") return false
  return true
}

/**
 * Mirror of the gateway's bot definition parser (grist-gateway
 * `bots.ts` parseBotDefinition, bot spec v1 §4): a JSON document
 * composing an agent definition name, standing instructions, trigger
 * references (listener/workflow object names), an environment, and
 * the required spend envelope (D16 — no defaults that spend). Like
 * the listener parser, the gateway's bot parser reads the fields it
 * knows and does not allowlist keys, so this mirror does the same.
 * That the named objects resolve, and the envelope-vs-ceiling and
 * enabling policy, are the gateway's checks against the store, not
 * this side's — but a shape failure here is the gateway's
 * `invalid_schema`, refused locally before anything is queued.
 */
function botDefinitionValid(body: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return false
  }
  const definition = recordValue(parsed)
  if (!definition) return false
  if (definition.version !== undefined && definition.version !== 1) return false
  const objectName = (value: unknown): boolean =>
    typeof value === "string" && OBJECT_NAME.test(value.trim()) && value.trim().length <= 64
  if (!objectName(definition.agent)) return false
  if (!listenerText(definition.standing_instructions, 8192)) return false
  if (!Array.isArray(definition.triggers) || definition.triggers.length > 50) return false
  for (const raw of definition.triggers) {
    const trigger = recordValue(raw)
    if (!trigger) return false
    if (trigger.kind !== "listener" && trigger.kind !== "workflow") return false
    if (!objectName(trigger.name)) return false
  }
  const environment = recordValue(definition.environment)
  if (!environment) return false
  if (environment.kind !== "worktree" && environment.kind !== "sandbox") return false
  if (!listenerText(environment.name, 256)) return false
  if (!listenerEnvelopeValid(definition.envelope)) return false
  if (definition.enabled !== undefined && typeof definition.enabled !== "boolean") return false
  return true
}

/**
 * Mirror of the gateway's workflow definition parser (grist-gateway
 * `workflows.ts`, next-block spec §6.4): a JSON document, a trigger
 * (a listener name, or an automation-shaped schedule), and steps of
 * exactly two kinds — notify and run — with a closed key allowlist
 * at every level, so control flow smuggled in as an unknown key
 * (`if`, `loop`, `foreach`, …) is invalid on both sides of the wire.
 * Kept deliberately in step with the gateway; the gateway remains
 * the authority at push time (ceiling and enabling policy are its
 * checks, against the store).
 */
function workflowDefinitionValid(body: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return false
  }
  const definition = recordValue(parsed)
  if (!definition) return false
  if (!keysWithin(definition, ["version", "trigger", "steps", "enabled"])) return false
  if (definition.version !== undefined && definition.version !== 1) return false
  const trigger = recordValue(definition.trigger)
  if (!trigger) return false
  const triggerKeys = Object.keys(trigger)
  if (triggerKeys.length === 1 && triggerKeys[0] === "listener") {
    if (typeof trigger.listener !== "string" || !OBJECT_NAME.test(trigger.listener)) return false
  } else if (triggerKeys.length === 1 && triggerKeys[0] === "schedule") {
    if (!workflowScheduleValid(trigger.schedule)) return false
  } else {
    return false
  }
  if (!Array.isArray(definition.steps) || definition.steps.length === 0 || definition.steps.length > 20) {
    return false
  }
  let sawRun = false
  for (const raw of definition.steps) {
    const step = recordValue(raw)
    if (!step) return false
    const keys = Object.keys(step)
    if (keys.length !== 1) return false
    if (keys[0] === "notify") {
      const notify = recordValue(step.notify)
      if (!notify || !keysWithin(notify, ["template", "when"])) return false
      if (!shortText(notify.template, 8192)) return false
      if (notify.when !== undefined && notify.when !== "outcome") return false
      if (notify.when === "outcome" && !sawRun) return false
    } else if (keys[0] === "run") {
      const run = recordValue(step.run)
      if (!run || !keysWithin(run, ["agent", "prompt_template", "environment", "envelope"])) {
        return false
      }
      if (run.agent !== undefined && !shortText(run.agent, 256)) return false
      if (run.environment !== undefined && !shortText(run.environment, 256)) return false
      if (run.prompt_template !== undefined && !shortText(run.prompt_template, 8192)) return false
      if (!workflowEnvelopeValid(run.envelope)) return false
      sawRun = true
    } else {
      return false
    }
  }
  if (definition.enabled !== undefined && typeof definition.enabled !== "boolean") return false
  return true
}

/**
 * Mirror of the gateway's actor policy parser (grist-gateway
 * `actor-policy.ts`, universal interface spec §9): a JSON document
 * with a deny list, an optional allowlist, and an optional metered
 * cap — names are registration (object) names, capped in count, no
 * duplicates. Kept deliberately in step with the gateway; the
 * gateway remains the authority at push time (who may change a
 * policy is its check, against team roles and container grants).
 */
function actorPolicyDefinitionValid(body: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return false
  }
  const definition = recordValue(parsed)
  if (!definition) return false
  if (definition.version !== undefined && definition.version !== 1) return false
  const nameList = (value: unknown): boolean => {
    if (!Array.isArray(value) || value.length > 64) return false
    const seen = new Set<string>()
    for (const name of value) {
      if (typeof name !== "string" || !OBJECT_NAME.test(name)) return false
      if (seen.has(name)) return false
      seen.add(name)
    }
    return true
  }
  if (definition.deny !== undefined && !nameList(definition.deny)) return false
  if (definition.allow !== undefined && !nameList(definition.allow)) return false
  if (definition.metered_cap_usd !== undefined) {
    const cap = definition.metered_cap_usd
    if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0 || cap > 1_000_000) return false
  }
  // Brokered MCP deny rules (S-MCPG3), mirroring the gateway parser:
  // server names, `<server>/<tool>` refs, and effects class names.
  if (definition.deny_mcp_servers !== undefined && !nameList(definition.deny_mcp_servers)) return false
  if (definition.deny_mcp_tools !== undefined) {
    const refs = definition.deny_mcp_tools
    if (!Array.isArray(refs) || refs.length > 64) return false
    const seen = new Set<string>()
    for (const ref of refs) {
      if (typeof ref !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(ref)) {
        return false
      }
      if (seen.has(ref)) return false
      seen.add(ref)
    }
  }
  if (definition.deny_mcp_effects !== undefined) {
    const classes = ["read", "write_local", "write_external", "send", "deploy", "spend"]
    const effects = definition.deny_mcp_effects
    if (!Array.isArray(effects) || effects.length > classes.length) return false
    const seen = new Set<string>()
    for (const entry of effects) {
      if (typeof entry !== "string" || !classes.includes(entry) || seen.has(entry)) return false
      seen.add(entry)
    }
  }
  return true
}

export function validateTeamObject(object: TeamObjectWire): string | undefined {
  if (
    object.kind !== "skill" &&
    object.kind !== "agent_definition" &&
    object.kind !== "artifact" &&
    object.kind !== "listener" &&
    object.kind !== "workflow" &&
    object.kind !== "code_map" &&
    object.kind !== "bot" &&
    object.kind !== "actor_policy" &&
    object.kind !== "mcp_server"
  ) {
    return "invalid_kind"
  }
  if (typeof object.container !== "string" || object.container.length === 0 || object.container.length > 256) {
    return "invalid_entry"
  }
  if (!OBJECT_NAME.test(object.name)) return "invalid_name"
  if (typeof object.body !== "string" || object.body.length === 0) return "invalid_entry"
  if (new TextEncoder().encode(object.body).length > BODY_CAPS[object.kind]) return "oversize"
  if (!object.metadata || typeof object.metadata !== "object" || Array.isArray(object.metadata)) {
    return "invalid_metadata"
  }
  if (findSecretKind(object.body) || findSecretKind(JSON.stringify(object.metadata))) {
    return "secret_detected"
  }
  if (object.metadata.branch !== undefined) {
    // Branch labels (S-FS4e), mirroring the gateway's admission: only
    // the authored, non-governing kinds branch; the label is a slug;
    // and a label forks from a head, so the object must name the head
    // it supersedes (the publish path wires that from the last known
    // head of the line before validating).
    if (!BRANCHABLE_KINDS.includes(object.kind)) return "branch_not_supported"
    if (typeof object.metadata.branch !== "string" || !BRANCH_LABEL.test(object.metadata.branch)) {
      return "invalid_branch"
    }
    if (!object.supersedes) return "invalid_branch"
  }
  if (object.metadata.adapter !== undefined) {
    // Adapter blocks (UNI spec §4.2) belong only on agent
    // definitions, the kind they extend; any other kind carrying
    // one, and a malformed block on a definition, is refused.
    if (object.kind !== "agent_definition") return "invalid_adapter"
    if (!agentAdapterValid(object.metadata.adapter)) return "invalid_adapter"
  }
  if (object.kind === "artifact") {
    // Provenance shape only (filesystem spec v1 §5): that the named
    // memory entry / session exists for the team is the gateway's
    // check (provenance_not_found) — it holds the store, this side
    // does not. The reasons here mirror the gateway's exactly.
    if (!isPlainText(object.body)) return "not_text"
    const named = (value: unknown) =>
      typeof value === "string" && value.length > 0 && value.length <= 128
    const entry = object.metadata.memory_entry_id
    const session = object.metadata.session_id
    if (entry !== undefined && !named(entry)) return "missing_provenance"
    if (session !== undefined && !named(session)) return "missing_provenance"
    if (entry === undefined && session === undefined) return "missing_provenance"
    return undefined
  }
  if (object.kind === "skill") {
    const frontmatter = parseObjectFrontmatter(object.body)
    if (frontmatter.present && !frontmatter.closed) return "invalid_schema"
    if (frontmatter.fields.name && frontmatter.fields.name !== object.name) return "invalid_schema"
    const declared = object.metadata.description
    const description =
      typeof declared === "string" && declared.trim() ? declared : frontmatter.fields.description
    if (!description || description.length > 1024) return "invalid_schema"
    return undefined
  }
  if (object.kind === "workflow") {
    // The definition is the body, verbatim (next-block spec §6.4) —
    // validated by the mirror parser above; envelope-vs-ceiling and
    // enabling policy are the gateway's checks, not this side's.
    return workflowDefinitionValid(object.body) ? undefined : "invalid_schema"
  }
  if (object.kind === "listener") {
    // The definition is the body, verbatim (next-block spec §6) —
    // validated by the mirror parser above; envelope-vs-ceiling and
    // enabling policy are the gateway's checks, not this side's.
    return listenerDefinitionValid(object.body) ? undefined : "invalid_schema"
  }
  if (object.kind === "code_map") {
    // Derived-data admission (FS4 spec §4), mirroring the gateway's
    // codeMapSchemaError exactly: the body is one generated graph
    // snapshot (a JSON object), and metadata must name the commit it
    // was generated at and the generator version that produced it.
    let parsed: unknown
    try {
      parsed = JSON.parse(object.body)
    } catch {
      return "invalid_schema"
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "invalid_schema"
    const sha = object.metadata.commit_sha
    if (typeof sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(sha)) return "invalid_schema"
    const generator = object.metadata.generator_version
    if (typeof generator !== "string" || generator.length === 0 || generator.length > 64) {
      return "invalid_schema"
    }
    return undefined
  }
  if (object.kind === "bot") {
    // The definition is the body, verbatim (bot spec v1 §4) —
    // validated by the mirror parser above; reference resolution,
    // envelope-vs-ceiling and enabling policy are the gateway's
    // checks, not this side's.
    return botDefinitionValid(object.body) ? undefined : "invalid_schema"
  }
  if (object.kind === "actor_policy") {
    // The policy is the body, verbatim (UNI spec §9) — one canonical
    // chain per container, so the name is fixed; shape by the mirror
    // parser above. Who may change it is the gateway's check.
    if (object.name !== "actor-policy") return "invalid_policy_name"
    return actorPolicyDefinitionValid(object.body) ? undefined : "invalid_schema"
  }
  if (object.kind === "mcp_server") {
    // The registration is the body, verbatim (MCP spec §4.5) —
    // validated by the mirror parser in mcp-servers.ts, which also
    // refuses the fields a credential value would ride in on; the
    // secrets scan above has already run over the body.
    return mcpServerDefinitionValid(object.body) ? undefined : "invalid_schema"
  }
  const tools = object.metadata.tools
  if (tools !== undefined) {
    if (!Array.isArray(tools)) return "invalid_schema"
    if (tools.some((tool) => typeof tool !== "string" || tool.length === 0)) return "invalid_schema"
  }
  const ceiling = object.metadata.rung_ceiling
  if (ceiling !== undefined) {
    if (typeof ceiling !== "string" || !(PUBLIC_RUNGS as readonly string[]).includes(ceiling)) {
      return "invalid_schema"
    }
  }
  return undefined
}

/**
 * Build a skill object from a local SKILL.md-shaped file. The body is
 * the file verbatim (frontmatter included — the gateway reads the
 * description from either place); `description` covers files whose
 * frontmatter has none, riding in metadata instead.
 */
export function buildSkillObject(input: {
  content: string
  fallbackName: string
  container: string
  id: string
  supersedes?: string | null
  description?: string
  /** Branch label for this version's line (S-FS4e); rides in metadata. */
  branch?: string
}): TeamObjectWire {
  const frontmatter = parseObjectFrontmatter(input.content)
  const metadata: Record<string, unknown> = {}
  if (input.description && !frontmatter.fields.description) metadata.description = input.description
  if (input.branch) metadata.branch = input.branch
  return {
    id: input.id,
    kind: "skill",
    container: input.container,
    name: frontmatter.fields.name ?? input.fallbackName,
    body: input.content,
    metadata,
    supersedes: input.supersedes ?? null,
  }
}

/**
 * Build an agent-definition object from a local definition file: the
 * body is the system prompt (frontmatter stripped), and the config the
 * gateway constrains — description, tools, rung ceiling, mode — rides
 * in metadata, read from the file's frontmatter.
 */
export function buildAgentDefinitionObject(input: {
  content: string
  fallbackName: string
  container: string
  id: string
  supersedes?: string | null
  /** Branch label for this version's line (S-FS4e); rides in metadata. */
  branch?: string
}): TeamObjectWire {
  const frontmatter = parseDefinitionFrontmatter(input.content)
  const metadata: Record<string, unknown> = {}
  if (frontmatter.fields.description) metadata.description = frontmatter.fields.description
  if (input.branch) metadata.branch = input.branch
  const tools = parseStringList(frontmatter.fields.tools, frontmatter.lists.tools ?? [])
  if (tools !== undefined) metadata.tools = tools
  const ceiling = frontmatter.fields.rung_ceiling ?? frontmatter.fields["rung-ceiling"]
  if (ceiling) metadata.rung_ceiling = ceiling
  if (frontmatter.fields.mode) metadata.mode = frontmatter.fields.mode
  if (frontmatter.fields.adapter_driver || frontmatter.fields.adapter_tier) {
    const capabilities = parseStringList(
      frontmatter.fields.adapter_capabilities,
      frontmatter.lists.adapter_capabilities ?? [],
    )
    metadata.adapter = {
      tier: frontmatter.fields.adapter_tier,
      driver: frontmatter.fields.adapter_driver,
      cost_class: frontmatter.fields.adapter_cost_class,
      capabilities,
      ...(frontmatter.fields.adapter_command ? { command: frontmatter.fields.adapter_command } : {}),
    }
  }
  return {
    id: input.id,
    kind: "agent_definition",
    container: input.container,
    name: input.fallbackName,
    body: (frontmatter.present ? frontmatter.rest : input.content).trim(),
    metadata,
    supersedes: input.supersedes ?? null,
  }
}

/**
 * Build a workflow object from a local workflow definition file
 * (next-block spec §6.4, S-WF1): the body is the JSON document
 * verbatim — like a listener's definition, there is no frontmatter
 * format to parse — and the object takes the file's name. Whether
 * the definition is valid is validateTeamObject's call (and the
 * gateway's again at push); this builder only shapes the wire row.
 */
export function buildWorkflowObject(input: {
  content: string
  fallbackName: string
  container: string
  id: string
  supersedes?: string | null
}): TeamObjectWire {
  return {
    id: input.id,
    kind: "workflow",
    container: input.container,
    name: input.fallbackName,
    body: input.content,
    metadata: {},
    supersedes: input.supersedes ?? null,
  }
}

/**
 * Build a listener object from a local listener definition file
 * (next-block spec §6, S-LIS3): the body is the JSON document
 * verbatim — like a workflow's definition, there is no frontmatter
 * format to parse — and the object takes the file's name. Whether
 * the definition is valid is validateTeamObject's call (and the
 * gateway's again at push); this builder only shapes the wire row.
 */
export function buildListenerObject(input: {
  content: string
  fallbackName: string
  container: string
  id: string
  supersedes?: string | null
}): TeamObjectWire {
  return {
    id: input.id,
    kind: "listener",
    container: input.container,
    name: input.fallbackName,
    body: input.content,
    metadata: {},
    supersedes: input.supersedes ?? null,
  }
}

/**
 * Build a bot object from a local bot definition file (bot spec v1
 * §4, S-BOT1): the body is the JSON document verbatim — like a
 * listener's definition, there is no frontmatter format to parse —
 * and the object takes the file's name. Whether the definition is
 * valid is validateTeamObject's call (and the gateway's again at
 * push, where the references it names are resolved against the
 * store); this builder only shapes the wire row.
 */
export function buildBotObject(input: {
  content: string
  fallbackName: string
  container: string
  id: string
  supersedes?: string | null
}): TeamObjectWire {
  return {
    id: input.id,
    kind: "bot",
    container: input.container,
    name: input.fallbackName,
    body: input.content,
    metadata: {},
    supersedes: input.supersedes ?? null,
  }
}

/**
 * Build an artifact object from captured run output (filesystem spec
 * v1 §5): the body is the text verbatim — the diff that fixed it, the
 * test that proved it — and provenance rides in metadata: the memory
 * entry it belongs to and/or the session that produced it. Artifacts
 * are captured by the harness, not hand-authored, so there is no file
 * format to parse: the caller names the object and its provenance.
 */
export function buildArtifactObject(input: {
  content: string
  name: string
  container: string
  id: string
  supersedes?: string | null
  memoryEntryId?: string
  sessionId?: string
  /** Branch label for this version's line (S-FS4e); rides in metadata. */
  branch?: string
}): TeamObjectWire {
  const metadata: Record<string, unknown> = {}
  if (input.memoryEntryId) metadata.memory_entry_id = input.memoryEntryId
  if (input.sessionId) metadata.session_id = input.sessionId
  if (input.branch) metadata.branch = input.branch
  return {
    id: input.id,
    kind: "artifact",
    container: input.container,
    name: input.name,
    body: input.content,
    metadata,
    supersedes: input.supersedes ?? null,
  }
}

/**
 * Build an actor policy object from a local policy file (UNI spec
 * §9, S-UNI5): the body is the JSON document verbatim — like a bot's
 * definition, there is no frontmatter format to parse — and the
 * object takes the canonical policy name regardless of the file's
 * name, because the kind admits exactly one chain per container.
 * Whether the definition is valid is validateTeamObject's call (and
 * the gateway's again at push, where the author's role and grants
 * are checked); this builder only shapes the wire row.
 */
export function buildActorPolicyObject(input: {
  content: string
  container: string
  id: string
  supersedes?: string | null
}): TeamObjectWire {
  return {
    id: input.id,
    kind: "actor_policy",
    container: input.container,
    name: "actor-policy",
    body: input.content,
    metadata: {},
    supersedes: input.supersedes ?? null,
  }
}

/**
 * Build an MCP server registration object from a local registration
 * file (MCP spec §4.5, S-MCPG3): the body is the JSON document
 * verbatim, like a bot's definition, and the object takes the file's
 * name — the name is the server's identity at the endpoint, the
 * namespace every brokered tool carries. Whether the registration
 * is valid is validateTeamObject's call (and the gateway's again at
 * push); this builder only shapes the wire row.
 */
export function buildMcpServerObject(input: {
  content: string
  fallbackName: string
  container: string
  id: string
  supersedes?: string | null
}): TeamObjectWire {
  return {
    id: input.id,
    kind: "mcp_server",
    container: input.container,
    name: input.fallbackName,
    body: input.content,
    metadata: {},
    supersedes: input.supersedes ?? null,
  }
}

/** The one canonical chain name for a container's code-map snapshot. */
export const CODE_MAP_OBJECT_NAME = "code-map"

/**
 * Build a code-map object from a generated graph snapshot (FS4 spec
 * §4, S-FS4d): the body is the graph document verbatim — derived data,
 * never authored — and provenance rides in metadata: the commit the
 * snapshot was generated at and the generator version that produced
 * it. Both are admission requirements at the gateway; this builder
 * only shapes the wire row.
 */
export function buildCodeMapObject(input: {
  content: string
  container: string
  commitSha: string
  generatorVersion: string
  id: string
  name?: string
  supersedes?: string | null
  nodeCount?: number
  edgeCount?: number
}): TeamObjectWire {
  const metadata: Record<string, unknown> = {
    commit_sha: input.commitSha,
    generator_version: input.generatorVersion,
  }
  if (typeof input.nodeCount === "number") metadata.node_count = input.nodeCount
  if (typeof input.edgeCount === "number") metadata.edge_count = input.edgeCount
  return {
    id: input.id,
    kind: "code_map",
    container: input.container,
    name: input.name ?? CODE_MAP_OBJECT_NAME,
    body: input.content,
    metadata,
    supersedes: input.supersedes ?? null,
  }
}

/**
 * Whether a code-map snapshot is stale against a known current
 * commit: the snapshot is stale when it names a different commit than
 * the current one. An unknown current commit (or an unparseable
 * snapshot) is NOT stale — absence of evidence is not evidence of
 * staleness, and a map must never be flagged on a guess. Abbreviated
 * and full spellings of the same commit compare equal.
 */
export function codeMapSnapshotStale(
  snapshot: { commit_sha?: unknown },
  currentCommitSha: string | undefined,
): boolean {
  const snap = typeof snapshot.commit_sha === "string" ? snapshot.commit_sha.toLowerCase() : ""
  const current = (currentCommitSha ?? "").trim().toLowerCase()
  if (!snap || !current) return false
  if (snap === current) return false
  if (snap.length >= 7 && current.startsWith(snap)) return false
  if (current.length >= 7 && snap.startsWith(current)) return false
  return true
}

const AGENT_MODES = ["subagent", "primary", "all"] as const

function yamlScalar(value: string): string {
  return JSON.stringify(value)
}

/**
 * Render a pulled skill head as its materialized file. A body that
 * already carries frontmatter is written verbatim; otherwise the
 * frontmatter is synthesized from the object's name and the metadata
 * description the gateway required to exist in one of the two places.
 */
export function renderSkillFile(object: { name: string; body: string; metadata: Record<string, unknown> }): string {
  const frontmatter = parseObjectFrontmatter(object.body)
  if (frontmatter.present) return object.body
  const description = typeof object.metadata.description === "string" ? object.metadata.description : ""
  return ["---", `name: ${yamlScalar(object.name)}`, `description: ${yamlScalar(description)}`, "---", object.body].join(
    "\n",
  )
}

/**
 * Render a pulled agent definition in the harness's definition format:
 * frontmatter carrying the def's config (description, mode, tool
 * surface, rung ceiling) over the system-prompt body. Mode defaults to
 * `subagent` — a team definition is a reusable specialist; making it a
 * primary agent is a local, deliberate choice.
 */
export function renderAgentDefinitionFile(object: {
  name: string
  body: string
  metadata: Record<string, unknown>
}): string {
  const lines = ["---"]
  if (typeof object.metadata.description === "string" && object.metadata.description) {
    lines.push(`description: ${yamlScalar(object.metadata.description)}`)
  }
  const mode =
    typeof object.metadata.mode === "string" && (AGENT_MODES as readonly string[]).includes(object.metadata.mode)
      ? object.metadata.mode
      : "subagent"
  lines.push(`mode: ${mode}`)
  if (Array.isArray(object.metadata.tools)) {
    const tools = object.metadata.tools.filter((tool): tool is string => typeof tool === "string")
    lines.push(`tools: [${tools.map((tool) => yamlScalar(tool)).join(", ")}]`)
  }
  if (typeof object.metadata.rung_ceiling === "string" && object.metadata.rung_ceiling) {
    lines.push(`rung_ceiling: ${yamlScalar(object.metadata.rung_ceiling)}`)
  }
  const adapter = parseAgentAdapter(object.metadata.adapter)
  if (adapter) {
    lines.push(`adapter_tier: ${adapter.tier}`)
    lines.push(`adapter_driver: ${adapter.driver}`)
    lines.push(`adapter_cost_class: ${adapter.cost_class}`)
    lines.push(`adapter_capabilities: [${adapter.capabilities.join(", ")}]`)
    if (adapter.command) lines.push(`adapter_command: ${yamlScalar(adapter.command)}`)
  }
  lines.push("---", object.body)
  return lines.join("\n")
}

export function renderTeamObjectFile(object: {
  kind: TeamObjectKind
  name: string
  body: string
  metadata: Record<string, unknown>
}): string {
  if (object.kind === "skill") return renderSkillFile(object)
  if (object.kind === "agent_definition") return renderAgentDefinitionFile(object)
  // Artifacts materialize verbatim: no loader reads them, so no
  // loader shape (frontmatter) is synthesized around the evidence.
  return object.body
}

/**
 * Wire a push's supersedes to the last known head of the object's
 * line: this repo's own last push on that line, else the head the
 * mirror last materialized for it. An explicit supersedes always
 * wins. Branch lines (S-FS4e) wire within their line; a labeled
 * object with no known line head wires to the main line's last known
 * head — its fork point — and with nothing known at all it stays
 * null, which validation refuses (a label forks from a head).
 */
export function wireTeamObjectSupersedes(
  journal: TeamObjectJournal,
  object: TeamObjectWire,
): TeamObjectWire {
  if (object.supersedes) return object
  const key = teamObjectChainKey(object.kind, object.container, object.name)
  const branch = teamObjectBranchLabel(object.metadata)
  if (!branch) {
    return { ...object, supersedes: journal.pushedHeads[key] ?? journal.manifest[key]?.id ?? null }
  }
  const manifest = journal.manifest[key]
  const supersedes =
    journal.pushedBranchHeads[key]?.[branch] ??
    (manifest?.branch === branch ? manifest.id : undefined) ??
    (manifest && !manifest.branch ? manifest.id : undefined) ??
    journal.pushedHeads[key] ??
    null
  return { ...object, supersedes }
}

/**
 * Queue a locally authored object for push. Called by the publish
 * command (the v1 authoring path — the spec prescribes no session-end
 * auto-push for documents). Local admission runs here: an invalid or
 * credential-shaped object is recorded as a terminal rejection and
 * never leaves the machine. When `supersedes` is not set explicitly,
 * it is wired to the chain's last known head — this repo's own last
 * push, else the head the mirror last pulled. Wiring runs before
 * validation so a branch label is judged against the head it will
 * actually supersede (its fork point or its line's head).
 */
export async function queueTeamObjectPush(
  cwd: string,
  object: TeamObjectWire,
  deps?: TeamObjectDeps,
): Promise<QueueResult> {
  const state = await loadTeamSyncState(cwd, deps)
  if (!state.enabled) return "disabled"
  const journal = state.objects
  if (journal.pushed[object.id] || journal.rejected[object.id]) return "duplicate"
  if (journal.pending.some((entry) => entry.id === object.id)) return "duplicate"
  const wired = wireTeamObjectSupersedes(journal, object)
  const reason = validateTeamObject(wired)
  if (reason) {
    journal.rejected[object.id] = { reason, at: (deps?.now ?? Date.now)() }
    await saveTeamSyncState(cwd, state, deps)
    gristWarn(`[grist:team-objects] object ${object.id} held locally: ${reason}`)
    return "rejected"
  }
  journal.pending.push(wired)
  await saveTeamSyncState(cwd, state, deps)
  return "queued"
}

type ObjectPushResultRow = { id: string | null; result: string; reason?: string }

export type ObjectPushSummary = {
  attempted: number
  stored: number
  rejected: number
  pending: number
  error?: string
}

/**
 * Revocation, objects side: the materialized mirror is wiped (files
 * and manifest), the objects cursor resets, and the shared `revoked`
 * pause is set. Pending publishes stay queued, exactly as memory's
 * pending entries do — they belong to the author, not the team.
 */
async function applyObjectsRevoked(cwd: string, state: TeamSyncState, deps?: TeamObjectDeps): Promise<void> {
  const removeDir = deps?.removeDir ?? defaultRemoveDir
  await removeDir(teamObjectsRoot(cwd)).catch(() => undefined)
  await removeDir(teamGlobalObjectsRoot(cwd)).catch(() => undefined)
  state.objects.cursor = 0
  state.objects.manifest = {}
  state.objects.pushedHeads = {}
  state.objects.pushedBranchHeads = {}
  state.revoked = true
  await saveTeamSyncState(cwd, state, deps)
}

/**
 * Push the pending object queue to the gateway, in batches. Best-
 * effort throughout: transport/HTTP failures leave un-acked objects
 * pending for the next sync and record `lastError`.
 */
export async function flushTeamObjectPushes(cwd: string, deps?: TeamObjectDeps): Promise<ObjectPushSummary> {
  const state = await loadTeamSyncState(cwd, deps)
  const journal = state.objects
  const done = (error?: string): ObjectPushSummary => ({
    attempted: 0,
    stored: 0,
    rejected: 0,
    pending: journal.pending.length,
    ...(error ? { error } : {}),
  })
  if (!state.enabled || state.revoked || journal.pending.length === 0) return done()
  const config = (deps?.loadConfig ?? loadInviteConfig)()
  if (!config) return done("not signed in")

  const summary = done()
  const doFetch = deps?.fetch ?? fetch
  while (journal.pending.length > 0) {
    const batch = journal.pending.slice(0, PUSH_BATCH)
    let response: Response
    try {
      response = await doFetch(`${config.gatewayUrl}/v1/team-objects/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...gatewayAuthHeaders(config) },
        body: JSON.stringify({ objects: batch }),
        signal: AbortSignal.timeout(15000),
      })
    } catch (error) {
      summary.error = error instanceof Error ? error.message : String(error)
      break
    }
    if (response.status === 409) {
      // Not in a team (anymore): same revocation semantics as pull.
      await applyObjectsRevoked(cwd, state, deps)
      summary.error = "not in a team"
      break
    }
    if (!response.ok) {
      summary.error = `gateway object push failed: HTTP ${response.status}`
      break
    }
    const body = (await response.json().catch(() => undefined)) as { results?: ObjectPushResultRow[] } | undefined
    const results = new Map((body?.results ?? []).map((row) => [row.id, row]))
    const decided = new Set<string>()
    for (const object of batch) {
      const row = results.get(object.id)
      if (!row) continue
      decided.add(object.id)
      summary.attempted++
      if (row.result === "stored") {
        journal.pushed[object.id] = { at: (deps?.now ?? Date.now)() }
        const key = teamObjectChainKey(object.kind, object.container, object.name)
        const branch = teamObjectBranchLabel(object.metadata)
        if (branch) {
          // Branch lines wire separately (S-FS4e): a branch push must
          // not move the main line's wiring, or the next main edit
          // would supersede the branch head and fork silently.
          journal.pushedBranchHeads[key] = { ...journal.pushedBranchHeads[key], [branch]: object.id }
        } else {
          journal.pushedHeads[key] = object.id
        }
        summary.stored++
      } else {
        journal.rejected[object.id] = { reason: row.reason ?? "rejected", at: (deps?.now ?? Date.now)() }
        summary.rejected++
      }
    }
    journal.pending = journal.pending.filter((object) => !decided.has(object.id))
    if (decided.size === 0) break
  }
  summary.pending = journal.pending.length
  if (!summary.error) {
    journal.lastPushAt = (deps?.now ?? Date.now)()
    delete journal.lastError
  } else {
    journal.lastError = summary.error
  }
  await saveTeamSyncState(cwd, state, deps)
  if (summary.attempted > 0) {
    gristLog(
      `[grist:team-objects] push stored=${summary.stored} rejected=${summary.rejected} pending=${summary.pending}`,
    )
  }
  return summary
}

/** The publish path: queue one authored object and flush immediately. */
export async function publishTeamObject(
  cwd: string,
  object: TeamObjectWire,
  deps?: TeamObjectDeps,
): Promise<{ queue: QueueResult; push: ObjectPushSummary }> {
  const queue = await queueTeamObjectPush(cwd, object, deps)
  const push = await flushTeamObjectPushes(cwd, deps)
  return { queue, push }
}

export type CodeMapPublishDeps = TeamObjectDeps & {
  /** Graph file to publish; defaults to the code-map provider's effective graph. */
  graphPath?: string
  /** Graph reader — separate from the sync deps' readFile, which reads the state file. */
  readGraphFile?: (path: string) => Promise<string>
  /** HEAD resolver; defaults to `git rev-parse HEAD` in the repo. */
  headSha?: (cwd: string) => Promise<string | undefined>
  /** Generator version stamp; defaults to the graph's own stamp, else "graphify". */
  generatorVersion?: string
}

async function defaultHeadSha(cwd: string): Promise<string | undefined> {
  try {
    const { execFile } = await import("node:child_process")
    return await new Promise<string | undefined>((resolve) => {
      execFile("git", ["rev-parse", "HEAD"], { cwd }, (error, stdout) => {
        const sha = typeof stdout === "string" ? stdout.trim() : ""
        resolve(!error && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : undefined)
      })
    })
  } catch {
    return undefined
  }
}

/**
 * Publish-on-generate for code maps (FS4 spec §4, S-FS4d): when this
 * repo has a generated graph on disk, share the snapshot with the team
 * through the ordinary object publish path — same opt-in, same queue,
 * same admission. The graph is generated OUTSIDE Grist (the Graphify
 * CLI writes graphify-out/graph.json; the plugin's augment action
 * writes graph.aug.json), so there is no generation event to hook:
 * callers invoke this at session/task start and after augment, and
 * the deterministic object id — a hash of (commit, graph content) —
 * makes repeat calls idempotent: an unchanged snapshot is a journal
 * duplicate locally and a replay at the gateway, never a new version.
 * A changed graph at a new commit supersedes the team's last head
 * through the queue's ordinary head wiring.
 *
 * Returns the publish outcome, or undefined when there is nothing to
 * publish (no graph on disk, or no git HEAD to stamp it with).
 */
export async function publishLocalCodeMap(
  cwd: string,
  deps?: CodeMapPublishDeps,
): Promise<{ object: TeamObjectWire; queue: QueueResult; push: ObjectPushSummary } | undefined> {
  const readGraphFile =
    deps?.readGraphFile ??
    (async (file: string) => {
      const fsp = await import("node:fs/promises")
      return fsp.readFile(file, "utf-8")
    })
  const candidates = deps?.graphPath
    ? [deps.graphPath]
    : process.env.GRIST_GRAPHIFY_PATH
      ? [process.env.GRIST_GRAPHIFY_PATH]
      : [path.join(cwd, "graphify-out", "graph.aug.json"), path.join(cwd, "graphify-out", "graph.json")]
  let content: string | undefined
  for (const candidate of candidates) {
    content = await readGraphFile(candidate).catch(() => undefined)
    if (content !== undefined) break
  }
  if (content === undefined) return undefined
  const commitSha = await (deps?.headSha ?? defaultHeadSha)(cwd)
  if (!commitSha) return undefined

  let generatorVersion = deps?.generatorVersion
  let nodeCount: number | undefined
  let edgeCount: number | undefined
  try {
    const doc = JSON.parse(content) as {
      graph?: Record<string, unknown>
      nodes?: unknown[]
      links?: unknown[]
      edges?: unknown[]
    }
    if (!generatorVersion) {
      const stamped = doc.graph?.generator_version ?? doc.graph?.version
      generatorVersion = typeof stamped === "string" && stamped ? stamped : "graphify"
    }
    if (Array.isArray(doc.nodes)) nodeCount = doc.nodes.length
    const edges = Array.isArray(doc.links) ? doc.links : doc.edges
    if (Array.isArray(edges)) edgeCount = edges.length
  } catch {
    // An unparseable graph still flows through publishTeamObject,
    // whose local admission rejects it as invalid_schema — the same
    // reason the gateway would give.
    generatorVersion ??= "graphify"
  }

  const id = `obj_${createHash("sha256")
    .update(`${commitSha}:${hashTeamObjectContent(content)}`)
    .digest("hex")
    .slice(0, 24)}`
  const object = buildCodeMapObject({
    content,
    container: deps?.container ?? containerForDirectory(cwd),
    commitSha,
    generatorVersion,
    id,
    nodeCount,
    edgeCount,
  })
  const { queue, push } = await publishTeamObject(cwd, object, deps)
  return { object, queue, push }
}

export type ObjectPullSummary = {
  pulled: number
  tombstoned: number
  revoked: boolean
  cursor: number
  error?: string
}

type PulledObjectWire = TeamObjectWire & {
  author_user_id: string
  status: string
  seq: number
  is_head: boolean
  created_at: number
  updated_at: number
}

/**
 * Pull team objects since the objects cursor and materialize the heads
 * as files. Scoped to this repo's own container plus the team-global
 * container — other repos' objects are theirs. The cursor advances
 * only after every file is written and the journal is saved: a failed
 * materialization leaves the cursor untouched, so the same heads are
 * re-delivered next session and the writes converge idempotently.
 * Pull carries every line's head, labeled in metadata (S-FS4e); which
 * line lands on disk is the pin decision documented inline below.
 */
export async function pullTeamObjects(cwd: string, deps?: TeamObjectDeps): Promise<ObjectPullSummary> {
  const state = await loadTeamSyncState(cwd, deps)
  const journal = state.objects
  const base: ObjectPullSummary = { pulled: 0, tombstoned: 0, revoked: state.revoked, cursor: journal.cursor }
  if (!state.enabled) return base
  if (state.revoked) {
    // Revocation may have been recorded by the memory stream first;
    // the local object wipe still has to happen, network or not.
    if (Object.keys(journal.manifest).length > 0 || journal.cursor > 0) {
      await applyObjectsRevoked(cwd, state, deps)
    }
    return { ...base, revoked: true }
  }
  const config = (deps?.loadConfig ?? loadInviteConfig)()
  if (!config) return { ...base, error: "not signed in" }
  const ownContainer = deps?.container ?? containerForDirectory(cwd)

  let response: Response
  try {
    response = await (deps?.fetch ?? fetch)(`${config.gatewayUrl}/v1/team-objects/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...gatewayAuthHeaders(config) },
      body: JSON.stringify({
        since_seq: journal.cursor,
        containers: [ownContainer, TEAM_GLOBAL_CONTAINER],
      }),
      signal: AbortSignal.timeout(15000),
    })
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) }
  }
  if (!response.ok) return { ...base, error: `gateway object pull failed: HTTP ${response.status}` }
  const body = (await response.json().catch(() => undefined)) as
    | { revoked?: boolean; objects?: PulledObjectWire[]; tombstones?: string[]; next_seq?: number }
    | undefined
  if (!body) return { ...base, error: "gateway object pull returned an unreadable body" }
  if (body.revoked) {
    await applyObjectsRevoked(cwd, state, deps)
    return { pulled: 0, tombstoned: 0, revoked: true, cursor: 0 }
  }

  const writeFile = deps?.writeFile ?? (async (file: string, text: string) => {
    const fsp = await import("node:fs/promises")
    await fsp.writeFile(file, text, "utf-8")
  })
  const mkdir = deps?.mkdir ?? (async (dir: string) => {
    const fsp = await import("node:fs/promises")
    await fsp.mkdir(dir, { recursive: true })
  })
  const removeFile = deps?.removeFile ?? defaultRemoveFile

  try {
    let pulled = 0
    // Line selection (S-FS4e): a pull can carry several heads of one
    // chain — the main line's and each live branch's. Only ONE line
    // may land on disk per chain: the line this repo pins for the
    // kind (journal.branchPins), or the main line when unpinned.
    // Other lines' heads are not written and not manifested — bodies
    // are never journaled, so a skipped head materializes only when a
    // later version on the selected line arrives. Branches never
    // surprise a run: an unpinned repo's disk changes only on the
    // main line, exactly as before branching existed.
    // Code maps (S-FS4d) never materialize either: they are consumed
    // through the list API by commit proximity, and a pulled snapshot
    // must never overwrite or shadow the repo's own graphify-out file.
    const wires = (body.objects ?? []).filter(
      (wire): wire is PulledObjectWire =>
        !!wire &&
        typeof wire.id === "string" &&
        typeof wire.body === "string" &&
        (wire.kind === "skill" ||
          wire.kind === "agent_definition" ||
          wire.kind === "artifact" ||
          wire.kind === "actor_policy" ||
          wire.kind === "mcp_server") &&
        (!wire.status || wire.status === "active"),
    )
    const byChain = new Map<string, PulledObjectWire[]>()
    for (const wire of wires) {
      const key = teamObjectChainKey(wire.kind, wire.container, wire.name)
      const group = byChain.get(key)
      if (group) group.push(wire)
      else byChain.set(key, [wire])
    }
    for (const [key, group] of byChain) {
      const desired = journal.branchPins[group[0]!.kind] ?? null
      const wire = group.find((candidate) => teamObjectBranchLabel(candidate.metadata) === desired)
      if (!wire) continue
      const file = teamObjectPath(cwd, ownContainer, wire)
      const content = renderTeamObjectFile(wire)
      const hash = hashTeamObjectContent(content)
      const existing = journal.manifest[key]
      if (!existing || existing.id !== wire.id || existing.hash !== hash) {
        await mkdir(path.dirname(file))
        await writeFile(file, content)
      }
      const branch = teamObjectBranchLabel(wire.metadata)
      journal.manifest[key] = {
        kind: wire.kind,
        container: wire.container,
        name: wire.name,
        id: wire.id,
        seq: typeof wire.seq === "number" ? wire.seq : 0,
        hash,
        path: path.relative(cwd, file),
        authorUserId: typeof wire.author_user_id === "string" ? wire.author_user_id : "unknown",
        ...(branch ? { branch } : {}),
      }
      pulled++
    }
    let tombstoned = 0
    for (const id of body.tombstones ?? []) {
      for (const [key, entry] of Object.entries(journal.manifest)) {
        if (entry.id !== id) continue
        await removeFile(path.join(cwd, entry.path))
        delete journal.manifest[key]
        tombstoned++
      }
    }
    if (typeof body.next_seq === "number" && Number.isFinite(body.next_seq)) {
      journal.cursor = body.next_seq
    }
    journal.lastPullAt = (deps?.now ?? Date.now)()
    delete journal.lastError
    await saveTeamSyncState(cwd, state, deps)
    if (pulled > 0 || tombstoned > 0) {
      gristLog(`[grist:team-objects] pull objects=${pulled} tombstones=${tombstoned} cursor=${journal.cursor}`)
    }
    return { pulled, tombstoned, revoked: false, cursor: journal.cursor }
  } catch (error) {
    // Nothing was saved: the cursor stays put and the same delta is
    // re-delivered next session. Files already written are complete
    // and hash-identical to what the retry would write.
    return { ...base, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Session-start object sync: flush anything queued offline, then pull + materialize. */
export async function syncTeamObjects(
  cwd: string,
  deps?: TeamObjectDeps,
): Promise<{ push: ObjectPushSummary; pull: ObjectPullSummary }> {
  const push = await flushTeamObjectPushes(cwd, deps)
  const pull = await pullTeamObjects(cwd, deps)
  return { push, pull }
}

export type TeamObjectStatus = {
  enabled: boolean
  revoked: boolean
  cursor: number
  materialized: TeamObjectManifestEntry[]
  /** Per-kind branch pins in force for this repo (S-FS4e). */
  branchPins: Partial<Record<TeamObjectKind, string>>
  pendingCount: number
  pushedCount: number
  rejectedCount: number
  lastPushAt?: number
  lastPullAt?: number
  lastError?: string
  teamRoot: string
  globalRoot: string
}

export function summarizeTeamObjects(state: TeamSyncState, cwd: string): TeamObjectStatus {
  const journal: TeamObjectJournal = state.objects
  return {
    enabled: state.enabled,
    revoked: state.revoked,
    cursor: journal.cursor,
    materialized: Object.values(journal.manifest).toSorted((a, b) =>
      teamObjectChainKey(a.kind, a.container, a.name).localeCompare(teamObjectChainKey(b.kind, b.container, b.name)),
    ),
    branchPins: journal.branchPins,
    pendingCount: journal.pending.length,
    pushedCount: Object.keys(journal.pushed).length,
    rejectedCount: Object.keys(journal.rejected).length,
    ...(journal.lastPushAt ? { lastPushAt: journal.lastPushAt } : {}),
    ...(journal.lastPullAt ? { lastPullAt: journal.lastPullAt } : {}),
    ...(journal.lastError ? { lastError: journal.lastError } : {}),
    teamRoot: teamObjectsRoot(cwd),
    globalRoot: teamGlobalObjectsRoot(cwd),
  }
}
