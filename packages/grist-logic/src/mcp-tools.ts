import path from "node:path"
import type { ActorRun } from "./actors.js"
import { detectVerifyCommand } from "./attempts.js"
import {
  captureActorOutcome,
  failedApproachesFromRecords,
  runCheckCommand,
  snapshotGitState,
  type GitFileState,
} from "./handoff.js"
import { INBOX_BOUNDARIES, postInboxItem, type InboxBoundary } from "./inbox.js"
import { loadInviteConfig, type InviteConfig } from "./invite-config.js"
import { hashMcpArgs, recordMcpAudit, summarizeMcpArgs, type McpAuditRow } from "./mcp-audit.js"
import { runTokenById, type McpCaller } from "./mcp-tokens.js"
import { createMemoryStore } from "./memory/index.js"
import { codeMapSnapshotStale, containerForDirectory, teamObjectBranchLabel } from "./memory/team-objects.js"
import {
  loadTeamSyncState,
  mergeRecallHits,
  queueTeamMemoryPush,
  recallTeamMemory,
  type TeamSyncState,
} from "./memory/team-sync.js"
import type { MemoryHit, MemoryStore } from "./memory/types.js"

/**
 * The Grist tools over MCP (MCP/skills gateway spec §4.3, S-MCPG2):
 * the six tools the local endpoint serves beside the skills
 * resources, each with its declared effects class (spec §5).
 *
 * - `memory_recall` (read): verified memory for a repo and task,
 *   within the standing recall budget. The memory store's admission
 *   gate means everything it holds is verified; failures are not
 *   served here (they have their own tool), and attested reports are
 *   never served as verified, they are not served here at all.
 * - `failed_approaches` (read): the recorded failed approaches for
 *   the container, with evidence and the run that proved each.
 * - `code_map_get` (read): the code map snapshot for a container,
 *   with its commit SHA and staleness flag (S-FS4d semantics).
 * - `filesystem_read` (read): one filesystem object by kind and
 *   name, from the same local sync state the skills catalog serves,
 *   so the S-FS4 visibility predicate applies by construction: an
 *   object this user may not pull is absent, not error-leaked.
 * - `outcome_propose` (write_local): a proposal, never a write.
 *   The submission enters the UNI grading path (§4.4 of the UNI
 *   spec): Grist re-checks what it can and the outcome lands
 *   verified only on a passing re-check, attested otherwise, failed
 *   at full strength. There is no argument a caller can pass that
 *   writes a verified lesson directly; the grade is computed from
 *   git state and a fresh check run, never taken from the proposal.
 * - `inbox_park` (the boundary's cross-boundary class): requests
 *   approval for a cross-boundary action on the fixed D6 Option 2
 *   list. It creates a park, a question in the team inbox; it never
 *   executes the action, and a boundary outside the enumerated list
 *   is refused as out of scope for parking.
 *
 * Scope: a token caller (see mcp-tokens.ts) is confined to its one
 * container, conversation, run and tool set on every call; a call
 * naming anything outside the scope is refused, and a read for
 * another container returns nothing. The local (no-token) caller is
 * the machine owner, served their own synced view.
 *
 * Every call writes one audit row (spec §6) through mcp-audit.ts:
 * argument hash and redacted summary, never raw arguments.
 */

export type McpToolEffectsClass = "read" | "write_local" | "send" | "deploy" | "spend" | "write_external" | "cross_boundary"

export type McpToolDefinition = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /** The declared effects class (spec §5). `inbox_park` declares cross_boundary; its audit rows carry the specific boundary's class. */
  effectsClass: McpToolEffectsClass
}

export type McpToolCallResult = {
  content: { type: "text"; text: string }[]
  isError?: boolean
}

export interface McpToolProvider {
  /** May be asynchronous: the upstream broker (S-MCPG3) reads live catalogs to build its half of the list. */
  listTools(caller: McpCaller): McpToolDefinition[] | Promise<McpToolDefinition[]>
  callTool(caller: McpCaller, name: string, args: Record<string, unknown>): Promise<McpToolCallResult>
}

export type McpToolsDeps = {
  cwd: string
  now?: () => number
  loadState?: (cwd: string) => Promise<TeamSyncState>
  createStore?: (cwd: string) => MemoryStore | undefined
  /** Git baseline for callers with no token (the owner's own session): defaults to a snapshot taken when the provider is created. */
  baseline?: GitFileState
  loadInviteConfig?: () => InviteConfig | undefined
  postInboxItem?: typeof postInboxItem
  runCheck?: typeof runCheckCommand
  audit?: (cwd: string, input: Parameters<typeof recordMcpAudit>[1]) => McpAuditRow
  readFile?: (path: string) => Promise<string>
}

const OBJECT_KINDS = [
  "skill",
  "agent_definition",
  "artifact",
  "listener",
  "workflow",
  "code_map",
  "bot",
  "actor_policy",
  "mcp_server",
]

/** The D6 boundary a park names, as an effects class (spec §5 names the classes send/deploy/spend/write_external). */
const BOUNDARY_EFFECTS: Record<InboxBoundary, McpToolEffectsClass> = {
  send: "send",
  deploy: "deploy",
  "spend-beyond-envelope": "spend",
  "write-outside-environment": "write_external",
}

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "memory_recall",
    description:
      "Recall verified memory for this repository: lessons Grist itself verified (a check ran, a test passed, a user confirmed), ranked for the task within the standing recall budget. Read only. Failed approaches are served by failed_approaches, not here; unverified reports are never served as memory.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The task or topic to recall memory for" },
        container: { type: "string", description: "Container to recall from (defaults to this repository's)" },
        limit: { type: "number", description: "Maximum hits to return" },
      },
      required: ["query"],
    },
    effectsClass: "read",
  },
  {
    name: "failed_approaches",
    description:
      "The recorded failed approaches for this repository, with the evidence each failed on and the run that proved it. Do not retry one unless something has changed since it failed. Read only.",
    inputSchema: {
      type: "object",
      properties: {
        container: { type: "string", description: "Container to read from (defaults to this repository's)" },
        session_id: { type: "string", description: "Only failures proven by this one run (session)" },
        query: { type: "string", description: "Only failures whose approach or evidence mentions this text" },
      },
    },
    effectsClass: "read",
  },
  {
    name: "code_map_get",
    description:
      "The code map snapshot for a container: the generated graph, the commit SHA it was generated at, and whether it is stale against the current commit. Read only.",
    inputSchema: {
      type: "object",
      properties: {
        container: { type: "string", description: "Container whose snapshot to read" },
        name: { type: "string", description: "Snapshot name (defaults to the canonical code-map)" },
      },
    },
    effectsClass: "read",
  },
  {
    name: "filesystem_read",
    description:
      "Read one object from the team filesystem by kind and name, at the version this repository's sync state serves. Objects the caller may not access are absent, exactly as if they did not exist. Read only.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", description: `Object kind: one of ${OBJECT_KINDS.join(", ")}` },
        name: { type: "string", description: "Object name" },
        container: { type: "string", description: "Container the object lives in" },
      },
      required: ["kind", "name"],
    },
    effectsClass: "read",
  },
  {
    name: "outcome_propose",
    description:
      "Report a run outcome to Grist. This is a proposal, never a write: Grist grades it by re-checking what it can (git state, and the repository's check re-run fresh). A passing re-check over real changes lands verified; anything Grist cannot check lands attested, labelled unverified; a failure is recorded at full strength. No submission can write a verified lesson directly.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "What the run did and how it ended, in the actor's own words" },
        status: { type: "string", enum: ["succeeded", "failed"], description: "The run's own verdict on itself (default succeeded)" },
        request: { type: "string", description: "The task that was attempted (defaults to the summary)" },
        actor: { type: "string", description: "The reporting actor's name (a run token's actor wins over this)" },
        container: { type: "string", description: "Container the outcome belongs to (defaults to this repository's)" },
      },
      required: ["summary"],
    },
    effectsClass: "write_local",
  },
  {
    name: "inbox_park",
    description:
      "Request human approval for a cross-boundary action: one of send, deploy, spend-beyond-envelope, write-outside-environment. This creates a question in the team's approvals inbox and never executes the action; a human decides there. Boundaries outside that list are refused as out of scope for parking.",
    inputSchema: {
      type: "object",
      properties: {
        boundary: {
          type: "string",
          enum: [...INBOX_BOUNDARIES],
          description: "The cross-boundary class of the action awaiting approval",
        },
        question: { type: "string", description: "What the human is being asked to approve, stated plainly" },
        detail: { type: "object", description: "Structured context for the decision (recipients, amounts, targets)" },
      },
      required: ["boundary", "question"],
    },
    effectsClass: "cross_boundary",
  },
]

type ToolOutcome =
  | { ok: true; payload: Record<string, unknown>; effectsClass?: McpToolEffectsClass }
  | { ok: false; refused?: boolean; error: string; effectsClass?: McpToolEffectsClass }

function text(payload: Record<string, unknown>): McpToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] }
}

function failureResult(error: string): McpToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify({ error }) }], isError: true }
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * The container a call may touch. A token caller naming any other
 * container is refused outright (the scope is the caller's whole
 * world); a read that would land outside it never happens.
 */
function scopedContainer(
  caller: McpCaller,
  ownContainer: string,
  requested: string | undefined,
): { container: string } | { refusal: string } {
  if (caller.kind === "token") {
    if (requested !== undefined && requested !== caller.scope.container) {
      return { refusal: `container ${requested} is outside this token's scope (${caller.scope.container})` }
    }
    return { container: caller.scope.container }
  }
  return { container: requested ?? ownContainer }
}

export function createMcpToolProvider(deps: McpToolsDeps): McpToolProvider {
  const now = deps.now ?? Date.now
  const loadState = deps.loadState ?? loadTeamSyncState
  const makeStore = deps.createStore ?? ((cwd: string) => createMemoryStore({ cwd }))
  const audit = deps.audit ?? recordMcpAudit
  const readFile =
    deps.readFile ??
    (async (file: string) => {
      const fsp = await import("node:fs/promises")
      return fsp.readFile(file, "utf-8")
    })
  const baseline = deps.baseline ?? snapshotGitState(deps.cwd)
  const ownContainer = containerForDirectory(deps.cwd)

  function listTools(caller: McpCaller): McpToolDefinition[] {
    if (caller.kind === "refused") return []
    if (caller.kind === "token") return MCP_TOOL_DEFINITIONS.filter((tool) => caller.scope.tools.includes(tool.name))
    return MCP_TOOL_DEFINITIONS
  }

  async function callTool(caller: McpCaller, name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    const started = now()
    const definition = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === name)
    let outcome: ToolOutcome
    if (caller.kind === "refused") {
      outcome = { ok: false, refused: true, error: caller.reason }
    } else if (!definition) {
      outcome = { ok: false, error: `unknown tool: ${name}` }
    } else if (caller.kind === "token" && !caller.scope.tools.includes(name)) {
      outcome = { ok: false, refused: true, error: `tool ${name} is outside this token's scope` }
    } else {
      outcome = await dispatch(caller, name, args).catch((error: unknown) => ({
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
    audit(deps.cwd, {
      caller: caller.kind === "token" ? "token" : "local",
      ...(caller.kind === "token" ? { token_id: caller.tokenId } : {}),
      ...(caller.kind === "token" && caller.scope.actor ? { actor: caller.scope.actor } : {}),
      ...(caller.kind === "token" && caller.scope.sessionID ? { run_id: caller.scope.sessionID } : {}),
      ...(caller.kind === "token" && caller.scope.conversationID ? { conversation_id: caller.scope.conversationID } : {}),
      ...(caller.kind === "token" ? { container: caller.scope.container } : {}),
      tool: name,
      effects_class: outcome.effectsClass ?? definition?.effectsClass ?? "read",
      args_hash: hashMcpArgs(args),
      args_summary: summarizeMcpArgs(args),
      status: outcome.ok ? "ok" : outcome.refused ? "refused" : "error",
      ...(outcome.ok ? {} : { error: outcome.error }),
      duration_ms: Math.max(0, now() - started),
      at: started,
    })
    return outcome.ok ? text(outcome.payload) : failureResult(outcome.error)
  }

  async function dispatch(caller: McpCaller, name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    switch (name) {
      case "memory_recall":
        return memoryRecall(caller, args)
      case "failed_approaches":
        return failedApproaches(caller, args)
      case "code_map_get":
        return codeMapGet(caller, args)
      case "filesystem_read":
        return filesystemRead(caller, args)
      case "outcome_propose":
        return outcomePropose(caller, args)
      case "inbox_park":
        return inboxPark(caller, args)
      default:
        return { ok: false, error: `unknown tool: ${name}` }
    }
  }

  async function memoryRecall(caller: McpCaller, args: Record<string, unknown>): Promise<ToolOutcome> {
    const query = stringArg(args, "query")
    if (!query) return { ok: false, error: "memory_recall requires a query" }
    const scoped = scopedContainer(caller, ownContainer, stringArg(args, "container"))
    if ("refusal" in scoped) return { ok: false, refused: true, error: scoped.refusal }
    const store = makeStore(deps.cwd)
    if (!store) return { ok: true, payload: { container: scoped.container, hits: [], note: "memory is off on this machine" } }
    const local = (await store.recall({ query, container: scoped.container, limit: 12 }).catch(() => [] as MemoryHit[])).filter(
      (hit) => hit.outcome !== "check_failed",
    )
    const state = await loadState(deps.cwd).catch(() => undefined)
    const team =
      state && state.enabled && !state.revoked
        ? recallTeamMemory(state, { query, container: scoped.container, limit: 12 }).filter(
            (hit) => hit.outcome !== "check_failed",
          )
        : []
    const hits = mergeRecallHits({ local, team })
    const limit = typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : undefined
    return {
      ok: true,
      payload: {
        container: scoped.container,
        hits: (limit ? hits.slice(0, limit) : hits).map((hit) => ({
          content: hit.content,
          ...(hit.outcome ? { outcome: hit.outcome } : {}),
          ...(hit.score !== undefined ? { score: hit.score } : {}),
          source: hit.team ? "team" : "local",
          ...(hit.team ? { author: hit.team.authorUserId } : {}),
        })),
      },
    }
  }

  async function failedApproaches(caller: McpCaller, args: Record<string, unknown>): Promise<ToolOutcome> {
    const scoped = scopedContainer(caller, ownContainer, stringArg(args, "container"))
    if ("refusal" in scoped) return { ok: false, refused: true, error: scoped.refusal }
    if (caller.kind === "token") {
      const conversation = stringArg(args, "conversation_id")
      if (conversation && caller.scope.conversationID && conversation !== caller.scope.conversationID) {
        return { ok: false, refused: true, error: "conversation is outside this token's scope" }
      }
      const session = stringArg(args, "session_id")
      if (session && caller.scope.sessionID && session !== caller.scope.sessionID) {
        return { ok: false, refused: true, error: "session is outside this token's scope" }
      }
    }
    const store = makeStore(deps.cwd)
    const records = store?.list ? await store.list().catch(() => []) : []
    const state = await loadState(deps.cwd).catch(() => undefined)
    const all = [
      ...records.filter((record) => record.container === scoped.container),
      ...(state && state.enabled && !state.revoked ? state.mirror.filter((entry) => entry.container === scoped.container) : []),
    ]
    let approaches = failedApproachesFromRecords(all)
    const session = stringArg(args, "session_id")
    if (session) approaches = approaches.filter((approach) => approach.run === session)
    const query = stringArg(args, "query")
    if (query) {
      const needle = query.toLowerCase()
      approaches = approaches.filter(
        (approach) => approach.approach.toLowerCase().includes(needle) || approach.evidence.toLowerCase().includes(needle),
      )
    }
    return { ok: true, payload: { container: scoped.container, failed_approaches: approaches } }
  }

  async function codeMapGet(caller: McpCaller, args: Record<string, unknown>): Promise<ToolOutcome> {
    const state = await loadState(deps.cwd).catch(() => undefined)
    if (!state?.enabled) return { ok: false, error: "team sync is off for this repository" }
    const requestedContainer = stringArg(args, "container")
    if (caller.kind === "token" && requestedContainer !== undefined && requestedContainer !== caller.scope.container) {
      return { ok: false, refused: true, error: `container ${requestedContainer} is outside this token's scope` }
    }
    const name = stringArg(args, "name")
    // Locally, code maps live as this repo's published snapshots in
    // the objects journal (S-FS4d: they never materialize, and pulled
    // snapshots are served by the team endpoint, S-MCPG4). The latest
    // wire per chain is the snapshot, exactly as handoff assembly
    // reads it.
    const wires = state.objects.pending.filter(
      (wire) =>
        wire.kind === "code_map" &&
        (caller.kind !== "token" || wire.container === caller.scope.container) &&
        (requestedContainer === undefined || wire.container === requestedContainer) &&
        (name === undefined || wire.name === name),
    )
    const latest = new Map<string, (typeof wires)[number]>()
    for (const wire of wires) latest.set(`${wire.container}:${wire.name}`, wire)
    const head = snapshotGitState(deps.cwd).head
    const snapshots = [...latest.values()].map((wire) => {
      const commitSha = typeof wire.metadata.commit_sha === "string" ? wire.metadata.commit_sha : undefined
      let graph: unknown
      try {
        graph = JSON.parse(wire.body)
      } catch {
        graph = undefined
      }
      return {
        container: wire.container,
        name: wire.name,
        version: wire.id,
        ...(commitSha ? { commit_sha: commitSha } : {}),
        stale: codeMapSnapshotStale(wire.metadata, head),
        ...(typeof wire.metadata.generator_version === "string"
          ? { generator_version: wire.metadata.generator_version }
          : {}),
        ...(graph !== undefined ? { graph } : { body: wire.body }),
      }
    })
    return { ok: true, payload: { snapshots } }
  }

  async function filesystemRead(caller: McpCaller, args: Record<string, unknown>): Promise<ToolOutcome> {
    const kind = stringArg(args, "kind")
    const name = stringArg(args, "name")
    if (!kind || !name) return { ok: false, error: "filesystem_read requires kind and name" }
    if (!OBJECT_KINDS.includes(kind)) return { ok: false, error: `unknown kind: ${kind}` }
    const requestedContainer = stringArg(args, "container")
    if (caller.kind === "token" && requestedContainer !== undefined && requestedContainer !== caller.scope.container) {
      return { ok: false, refused: true, error: `container ${requestedContainer} is outside this token's scope` }
    }
    const state = await loadState(deps.cwd).catch(() => undefined)
    if (!state?.enabled) return { ok: false, error: "team sync is off for this repository" }
    const inScope = (container: string) => caller.kind !== "token" || container === caller.scope.container
    const entry = Object.values(state.objects.manifest).find(
      (candidate) =>
        candidate.kind === kind &&
        candidate.name === name &&
        (requestedContainer === undefined || candidate.container === requestedContainer) &&
        inScope(candidate.container),
    )
    if (entry) {
      const body = await readFile(path.join(deps.cwd, entry.path)).catch(() => undefined)
      if (body !== undefined) {
        return {
          ok: true,
          payload: {
            kind: entry.kind,
            name: entry.name,
            container: entry.container,
            version: entry.id,
            branch: entry.branch ?? null,
            body,
          },
        }
      }
    }
    // This repo's own queued objects (authored here, not yet pushed)
    // are the author's own: visible by construction, and the only
    // local existence of the kinds that never materialize.
    const wire = state.objects.pending
      .filter(
        (candidate) =>
          candidate.kind === kind &&
          candidate.name === name &&
          (requestedContainer === undefined || candidate.container === requestedContainer) &&
          inScope(candidate.container),
      )
      .at(-1)
    if (wire) {
      return {
        ok: true,
        payload: {
          kind: wire.kind,
          name: wire.name,
          container: wire.container,
          version: wire.id,
          branch: teamObjectBranchLabel(wire.metadata),
          pending: true,
          body: wire.body,
        },
      }
    }
    return { ok: false, error: `filesystem object not found: ${kind}/${name}` }
  }

  async function outcomePropose(caller: McpCaller, args: Record<string, unknown>): Promise<ToolOutcome> {
    const summary = stringArg(args, "summary")
    if (!summary) return { ok: false, error: "outcome_propose requires a summary" }
    const scoped = scopedContainer(caller, ownContainer, stringArg(args, "container"))
    if ("refusal" in scoped) return { ok: false, refused: true, error: scoped.refusal }
    const status = args.status === "failed" ? "failed" : "succeeded"
    const actor =
      caller.kind === "token" && caller.scope.actor ? caller.scope.actor : (stringArg(args, "actor") ?? "mcp-client")
    const tokenRecord = caller.kind === "token" ? runTokenById(deps.cwd, caller.tokenId) : undefined
    const before = tokenRecord?.before ?? baseline
    const sessionID =
      caller.kind === "token" && caller.scope.sessionID ? caller.scope.sessionID : `mcp_${crypto.randomUUID()}`
    const run: ActorRun = {
      status,
      text: summary,
      ...(status === "failed" ? { error: summary } : {}),
    }
    const store = makeStore(deps.cwd)
    const capture = await captureActorOutcome({
      ...(store ? { store } : {}),
      directory: deps.cwd,
      container: scoped.container,
      actor,
      request: stringArg(args, "request") ?? summary,
      run,
      sessionID,
      before,
      after: snapshotGitState(deps.cwd),
      verifyCommand: detectVerifyCommand(deps.cwd),
      ...(deps.runCheck ? { runCheck: deps.runCheck } : {}),
    })
    if (capture.record) await queueTeamMemoryPush(deps.cwd, capture.record).catch(() => undefined)
    return {
      ok: true,
      payload: {
        grade: capture.grade,
        reason: capture.reason,
        changed_files: capture.changedFiles,
        ...(capture.verify ? { verify: capture.verify } : {}),
        recorded: capture.record !== undefined || capture.attested !== undefined,
        note:
          capture.grade === "verified"
            ? "Grist re-ran the check itself and it passed over the run's changes; the outcome entered verified memory."
            : capture.grade === "failed"
              ? "The failure is recorded at full strength in the failed approaches memory."
              : "Grist could not independently check this report; it is stored as attested context, never as a verified lesson.",
      },
    }
  }

  async function inboxPark(caller: McpCaller, args: Record<string, unknown>): Promise<ToolOutcome> {
    const boundary = stringArg(args, "boundary")
    const question = stringArg(args, "question")
    if (!boundary || !question) return { ok: false, error: "inbox_park requires boundary and question" }
    if (!(INBOX_BOUNDARIES as readonly string[]).includes(boundary)) {
      return {
        ok: false,
        refused: true,
        error: `boundary ${boundary} is out of scope for parking: only ${INBOX_BOUNDARIES.join(", ")} park in the inbox`,
        effectsClass: "cross_boundary",
      }
    }
    const effectsClass = BOUNDARY_EFFECTS[boundary as InboxBoundary]
    const config = (deps.loadInviteConfig ?? loadInviteConfig)()
    if (!config) {
      return {
        ok: false,
        error:
          "cannot park: this machine is not signed in to the gateway, so there is no team inbox to hold the question. The action has not been taken.",
        effectsClass,
      }
    }
    const detail =
      args.detail && typeof args.detail === "object" && !Array.isArray(args.detail)
        ? (args.detail as Record<string, unknown>)
        : undefined
    const item = await (deps.postInboxItem ?? postInboxItem)(config, {
      source: "question",
      boundary: boundary as InboxBoundary,
      question,
      ...(caller.kind === "token" && caller.scope.sessionID ? { sessionId: caller.scope.sessionID } : {}),
      ...(detail ? { detail } : {}),
    })
    return {
      ok: true,
      effectsClass,
      payload: {
        parked: true,
        item_id: item.id,
        state: item.state,
        expires_at: item.expires_at,
        note: "The action has NOT been executed. A human decides in the approvals inbox; the park expires unanswered rather than proceeding.",
      },
    }
  }

  return { listTools, callTool }
}
