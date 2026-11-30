import { createHash } from "node:crypto"
import {
  brokeredToolName,
  brokeredToolServerPrefix,
  codeMapSnapshotStale,
  connectMcpUpstream,
  defaultWeight,
  failedApproachesFromRecords,
  hashMcpArgs,
  hashTeamObjectContent,
  hashToolDescription,
  isCrossBoundaryEffects,
  MCP_TOOL_DEFINITIONS,
  mcpServerToolPrefix,
  mcpToolDenial,
  parseObjectFrontmatter,
  skillResourceUri,
  summarizeMcpArgs,
  upstreamToolEffects,
  type McpCaller,
  type McpEffectsClass,
  type McpSkill,
  type McpSkillProvider,
  type McpSkillSummary,
  type McpTokenScope,
  type McpToolCallResult,
  type McpToolDefinition,
  type McpToolProvider,
  type McpUpstreamConnection,
  type McpUpstreamToolInfo,
} from "@grist-ai/logic"
import { parseMcpServerRegistration, type McpServerRegistration } from "./mcp-servers.js"
import {
  INBOX_BOUNDARIES,
  type ApiKeyKind,
  type GatewayStore,
  type InboxBoundary,
  type McpRunTokenRow,
  type TeamObjectListRow,
  type TeamRole,
} from "./store.js"

/**
 * The team MCP endpoint (MCP/skills gateway spec §4.1 and §4.5,
 * slice S-MCPG4): the same surface the local endpoint serves
 * (skills as resources and prompts per §4.2, the six Grist tools
 * per §4.3, brokered upstream tools per §4.5), served by the
 * gateway over streamable HTTP from GATEWAY state: team objects,
 * team memory, the team's inbox, and the graded outcomes the
 * gateway holds. The protocol core and the tool definitions are
 * the local endpoint's own (logic mcp-server.ts, mcp-tools.ts);
 * what lives here is the gateway-side data providers behind those
 * shapes, plus the hosted broker. Nothing here forks a tool
 * definition.
 *
 * Callers authenticate two ways (§4.4):
 *
 * - A standing account credential (the account holder's own invite
 *   credential, a Firebase session, or a delegated `grist_sk_...`
 *   API key): the user-configured client case. The caller acts as
 *   their account, with their real team identity and container
 *   ACLs; every read below runs through the store's ACL-filtered
 *   reads with that identity, so a concealed container's objects
 *   and memory are absent, listing included.
 * - A run-scoped token minted at this gateway (store
 *   mcp_run_tokens): one team, one container, one conversation and
 *   run where applicable, a subset of the tool surface, expiring
 *   at run end or TTL, whichever first. The token's run executes
 *   as its minter: reads are the minter's ACL-filtered reads,
 *   narrowed further to the token's container, and its parks are
 *   the minter's parks.
 *
 * Grading at the gateway, stated exactly (spec §4.4 of the UNI
 * spec, applied to a hosted caller): the gateway holds no git
 * state for the caller's machine and runs no checks there, so it
 * can verify nothing about a hosted run's work. A hosted
 * `outcome_propose` therefore lands exactly two ways: a reported
 * failure is recorded at full strength as a team memory failure
 * (failures never needed the verification standard), and a
 * reported success lands ATTESTED, in the attested store, never in
 * team memory. There is no argument a caller can pass that makes
 * a hosted proposal verified; verified lessons reach team memory
 * only through the existing push path, whose entries were graded
 * by a Grist harness that could re-check them.
 *
 * Brokering at the gateway covers REMOTE registrations only: the
 * gateway never spawns a stdio process. A remote registration's
 * declared credential names resolve from the account holder's
 * gateway provider credential (the existing provider-key flow:
 * encrypted at rest, decrypted in memory only) under the upstream
 * client's standing convention: exactly one declared name is sent
 * as the server's Bearer credential (the team owner's credential
 * first, per team key sharing; the caller's own as fallback). A
 * registration declaring several names, or one whose account
 * holder has configured no credential, is UNCONFIGURED at the
 * gateway: its tools are excluded from the surface and the
 * dashboard says so, never silently faked.
 *
 * Cross-boundary calls park for every caller at this endpoint
 * (spec §5 rule 2, hosted form): a brokered upstream exposes no
 * approval surface the gateway could surface instead, and a
 * hosted endpoint cannot tell an attended client from an
 * unattended one beyond the credential it holds, so the park is
 * the approval, exactly as at the local endpoint. A parked call
 * does not execute.
 *
 * Every call writes one audit row in the §6 shape into the
 * gateway's unified audit trail (kind `mcp`): argument hash and
 * redacted summary, never raw arguments.
 */

/** How one request to the team endpoint authenticated. */
export type GatewayMcpIdentity =
  | {
      kind: "account"
      teamId: string
      uid: string
      userId: string | null
      inviteCode: string
      keyId: string | null
      keyKind: ApiKeyKind | null
      role: TeamRole
    }
  | { kind: "token"; teamId: string; token: McpRunTokenRow }

/** A token record's liveness at a moment (mirrors logic runTokenState). */
export function gatewayRunTokenState(row: McpRunTokenRow, now = Date.now()): "live" | "expired" | "ended" {
  if (row.ended_at !== null) return "ended"
  if (now >= row.expires_at) return "expired"
  return "live"
}

/** The token's scope in the core's shape (its tools JSON, parsed). */
export function gatewayTokenScope(row: McpRunTokenRow): McpTokenScope {
  let tools: string[] = []
  try {
    const parsed = JSON.parse(row.tools) as unknown
    if (Array.isArray(parsed)) tools = parsed.filter((tool): tool is string => typeof tool === "string")
  } catch {
    tools = []
  }
  return {
    container: row.container,
    ...(row.conversation_id ? { conversationID: row.conversation_id } : {}),
    ...(row.session_id ? { sessionID: row.session_id } : {}),
    ...(row.actor ? { actor: row.actor } : {}),
    tools,
  }
}

/**
 * The caller the protocol core narrows by. A token identity maps
 * to its scope, so the core confines its skills surface to the
 * token's container. An account identity maps to the core's
 * un-narrowed caller: the providers below enforce the account's
 * own ACLs on every read, which is the gateway's narrowing.
 */
export function coreCallerForIdentity(identity: GatewayMcpIdentity): McpCaller {
  if (identity.kind === "token") {
    return { kind: "token", tokenId: identity.token.id, scope: gatewayTokenScope(identity.token) }
  }
  return { kind: "local" }
}

/** The account a call is attributed to: a token's minter, or the account holder. */
function identityAccount(
  store: GatewayStore,
  identity: GatewayMcpIdentity,
): { uid: string; userId: string | null; inviteCode: string } {
  if (identity.kind === "account") {
    return { uid: identity.uid, userId: identity.userId, inviteCode: identity.inviteCode }
  }
  const minter = store.getAccount(identity.token.minter_uid)
  return {
    uid: identity.token.minter_uid,
    userId: identity.token.minter_user_id,
    inviteCode: minter?.invite_code ?? "",
  }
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

/** The D6 boundary a park names, as an effects class (mirrors the local tool's mapping). */
const BOUNDARY_EFFECTS: Record<InboxBoundary, string> = {
  send: "send",
  deploy: "deploy",
  "spend-beyond-envelope": "spend",
  "write-outside-environment": "write_external",
}

/** The D6 boundary a cross-boundary effects class parks under (mirrors the local broker). */
const BOUNDARY_FOR_EFFECTS: Record<string, InboxBoundary> = {
  send: "send",
  deploy: "deploy",
  spend: "spend-beyond-envelope",
  write_external: "write-outside-environment",
}

const READ_TOOL_SET = ["memory_recall", "failed_approaches", "code_map_get", "filesystem_read"]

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

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

function metadataOf(row: TeamObjectListRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.metadata) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** The line a head row belongs to: its own metadata branch label
 * (push keeps labels complete on branch-line versions), null for
 * the main line. */
function branchOf(row: TeamObjectListRow): string | null {
  const branch = metadataOf(row).branch
  return typeof branch === "string" && branch.length > 0 ? branch : null
}

export type GatewayMcpDeps = {
  store: GatewayStore
  identity: GatewayMcpIdentity
  /** How long an inbox park waits for a human before failing closed. */
  inboxTtlMs: number
  now?: () => number
  /**
   * Upstream connections, shared across requests for the gateway's
   * lifetime (a remote session is a gateway asset, not a request
   * asset). Keyed by team, container, server and registration id.
   */
  connections: Map<string, Promise<McpUpstreamConnection>>
  /** Upstream transport override (tests): replaces connectMcpUpstream. */
  connectUpstream?: (
    registration: McpServerRegistration,
    env: Record<string, string>,
  ) => Promise<McpUpstreamConnection>
}

export function createGatewayMcpProviders(deps: GatewayMcpDeps): {
  skills: McpSkillProvider
  tools: McpToolProvider
} {
  const { store, identity } = deps
  const now = deps.now ?? Date.now
  const teamId = identity.teamId
  const account = identityAccount(store, identity)
  const uid = account.uid
  const scope = identity.kind === "token" ? gatewayTokenScope(identity.token) : undefined

  // ---- audit ------------------------------------------------------------

  function auditCall(input: {
    tool: string
    server: string
    effectsClass: string
    args: Record<string, unknown>
    status: "ok" | "error" | "refused"
    error?: string
    container?: string
    started: number
  }) {
    const auditActor = scope?.actor ?? (identity.kind === "account" ? (account.userId ?? undefined) : undefined)
    store.recordMcpAuditRow({
      teamId,
      actorUid: uid,
      row: {
        caller: identity.kind === "token" ? "token" : identity.keyId ? "api_key" : "account",
        ...(identity.kind === "token" ? { token_id: identity.token.id } : {}),
        ...(auditActor ? { actor: auditActor } : {}),
        ...(scope?.sessionID ? { run_id: scope.sessionID } : {}),
        ...(scope?.conversationID ? { conversation_id: scope.conversationID } : {}),
        ...(input.container ? { container: input.container } : {}),
        tool: input.tool,
        server: input.server,
        effects_class: input.effectsClass,
        args_hash: hashMcpArgs(input.args),
        args_summary: summarizeMcpArgs(input.args),
        status: input.status,
        ...(input.error ? { error: input.error } : {}),
        duration_ms: Math.max(0, now() - input.started),
        at: input.started,
      },
    })
  }

  // ---- skills (§4.2 from gateway team state) -----------------------------

  function skillHeads(): TeamObjectListRow[] {
    return store.listTeamObjects(teamId, { uid }, { kind: "skill", headOnly: true, limit: 200 })
  }

  function skillDescription(row: TeamObjectListRow): string {
    const declared = metadataOf(row).description
    if (typeof declared === "string" && declared.trim()) return declared
    return parseObjectFrontmatter(row.body).fields.description ?? ""
  }

  const skills: McpSkillProvider = {
    async listSkills(): Promise<McpSkillSummary[]> {
      // The main line only: the gateway does not know a caller's
      // repo branch pin, and a connected agent never silently
      // receives a branch variant (§4.2). A pinned branch head is
      // reachable explicitly through filesystem_read's branch arg.
      return skillHeads()
        .filter((row) => branchOf(row) === null)
        .map((row) => ({
          name: row.name,
          description: skillDescription(row),
          version: row.id,
          container: row.container,
          branch: null,
          uri: skillResourceUri(row.container, row.name),
        }))
        .toSorted((a, b) => a.container.localeCompare(b.container) || a.name.localeCompare(b.name))
    },
    async readSkill(ref: { container: string; name: string }): Promise<McpSkill | undefined> {
      const row = skillHeads().find(
        (candidate) =>
          candidate.container === ref.container && candidate.name === ref.name && branchOf(candidate) === null,
      )
      if (!row) return undefined
      return {
        name: row.name,
        description: skillDescription(row),
        version: row.id,
        container: row.container,
        branch: null,
        uri: skillResourceUri(row.container, row.name),
        body: row.body,
        files: [
          {
            path: "SKILL.md",
            sha256: hashTeamObjectContent(row.body),
            bytes: Buffer.byteLength(row.body, "utf-8"),
          },
        ],
      }
    },
  }

  // ---- shared scope discipline -------------------------------------------

  /**
   * The container a call may touch, the local endpoint's rule: a
   * token caller naming any other container is refused outright;
   * an account caller names one or ranges over what it can read.
   */
  function scopedContainer(
    requested: string | undefined,
  ): { container: string | undefined } | { refusal: string } {
    if (scope) {
      if (requested !== undefined && requested !== scope.container) {
        return { refusal: `container ${requested} is outside this token's scope (${scope.container})` }
      }
      return { container: scope.container }
    }
    return { container: requested }
  }

  function visible(container: string): boolean {
    return store.teamContainerAccess(teamId, container, uid) !== "none"
  }

  // ---- the six Grist tools, gateway data providers ------------------------

  type ToolOutcome =
    | { ok: true; payload: Record<string, unknown>; effectsClass?: string }
    | { ok: false; refused?: boolean; error: string; effectsClass?: string }

  async function memoryRecall(args: Record<string, unknown>): Promise<ToolOutcome> {
    const query = stringArg(args, "query")
    if (!query) return { ok: false, error: "memory_recall requires a query" }
    const scoped = scopedContainer(stringArg(args, "container"))
    if ("refusal" in scoped) return { ok: false, refused: true, error: scoped.refusal }
    const rows = store
      .listTeamMemory(teamId, { container: scoped.container, limit: 200 }, { uid })
      .filter((row) => row.status === "active" && row.outcome !== "check_failed")
    // Ranking mirrors the local store's shape: query term overlap,
    // outcome weight, and a 30-day recency half-life. The gateway
    // holds only verified entries (its push path admits nothing
    // else), so everything served here is verified memory; failures
    // have their own tool and attested reports are never served.
    const terms = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 2))]
    const scored = rows.map((row) => {
      const content = row.content.toLowerCase()
      const overlap = terms.length
        ? terms.filter((term) => content.includes(term)).length / terms.length
        : 0
      const recency = Math.pow(0.5, Math.max(0, now() - row.created_at) / (30 * 24 * 3_600_000))
      return { row, score: (0.25 + overlap) * row.weight * recency }
    })
    scored.sort((a, b) => b.score - a.score)
    const limit =
      typeof args.limit === "number" && args.limit > 0 ? Math.min(50, Math.floor(args.limit)) : 12
    return {
      ok: true,
      payload: {
        ...(scoped.container ? { container: scoped.container } : {}),
        hits: scored.slice(0, limit).map(({ row, score }) => ({
          content: row.content,
          outcome: row.outcome,
          score: Math.round(score * 1000) / 1000,
          source: "team" as const,
          container: row.container,
          ...(row.author_user_id ? { author: row.author_user_id } : {}),
        })),
      },
    }
  }

  async function failedApproaches(args: Record<string, unknown>): Promise<ToolOutcome> {
    const scoped = scopedContainer(stringArg(args, "container"))
    if ("refusal" in scoped) return { ok: false, refused: true, error: scoped.refusal }
    if (scope) {
      const session = stringArg(args, "session_id")
      if (session && scope.sessionID && session !== scope.sessionID) {
        return { ok: false, refused: true, error: "session is outside this token's scope" }
      }
    }
    const rows = store
      .listTeamMemory(teamId, { container: scoped.container, outcome: "check_failed", limit: 200 }, { uid })
      .filter((row) => row.status === "active")
    const records = rows.map((row) => {
      let metadata: Record<string, string> = {}
      try {
        const parsed = JSON.parse(row.metadata) as Record<string, unknown>
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "string") metadata[key] = value
        }
      } catch {
        metadata = {}
      }
      return {
        content: row.content,
        outcome: "check_failed" as const,
        sessionID: metadata.session_id,
        metadata,
      }
    })
    let approaches = failedApproachesFromRecords(records)
    const session = stringArg(args, "session_id")
    if (session) approaches = approaches.filter((approach) => approach.run === session)
    const query = stringArg(args, "query")
    if (query) {
      const needle = query.toLowerCase()
      approaches = approaches.filter(
        (approach) =>
          approach.approach.toLowerCase().includes(needle) ||
          approach.evidence.toLowerCase().includes(needle),
      )
    }
    return {
      ok: true,
      payload: { ...(scoped.container ? { container: scoped.container } : {}), failed_approaches: approaches },
    }
  }

  async function codeMapGet(args: Record<string, unknown>): Promise<ToolOutcome> {
    const requestedContainer = stringArg(args, "container")
    if (scope && requestedContainer !== undefined && requestedContainer !== scope.container) {
      return {
        ok: false,
        refused: true,
        error: `container ${requestedContainer} is outside this token's scope (${scope.container})`,
      }
    }
    const name = stringArg(args, "name")
    const rows = store
      .listTeamObjects(teamId, { uid }, { kind: "code_map", headOnly: true, limit: 200 })
      .filter(
        (row) =>
          (!scope || row.container === scope.container) &&
          (requestedContainer === undefined || row.container === requestedContainer) &&
          (name === undefined || row.name === name),
      )
    const callerHead = stringArg(args, "commit_sha")
    const snapshots = rows.map((row) => {
      const metadata = metadataOf(row)
      const commitSha = typeof metadata.commit_sha === "string" ? metadata.commit_sha : undefined
      let graph: unknown
      try {
        graph = JSON.parse(row.body)
      } catch {
        graph = undefined
      }
      return {
        container: row.container,
        name: row.name,
        version: row.id,
        ...(commitSha ? { commit_sha: commitSha } : {}),
        // Staleness is judged against the caller's own HEAD when
        // the caller names it (the gateway has no checkout); with
        // no HEAD named, the snapshot's commit rides along and the
        // flag reads not-stale, the helper's unknown case.
        stale: codeMapSnapshotStale(metadata, callerHead),
        ...(typeof metadata.generator_version === "string"
          ? { generator_version: metadata.generator_version }
          : {}),
        ...(graph !== undefined ? { graph } : { body: row.body }),
      }
    })
    return { ok: true, payload: { snapshots } }
  }

  async function filesystemRead(args: Record<string, unknown>): Promise<ToolOutcome> {
    const kind = stringArg(args, "kind")
    const name = stringArg(args, "name")
    if (!kind || !name) return { ok: false, error: "filesystem_read requires kind and name" }
    if (!OBJECT_KINDS.includes(kind)) return { ok: false, error: `unknown kind: ${kind}` }
    const requestedContainer = stringArg(args, "container")
    if (scope && requestedContainer !== undefined && requestedContainer !== scope.container) {
      return {
        ok: false,
        refused: true,
        error: `container ${requestedContainer} is outside this token's scope (${scope.container})`,
      }
    }
    const branch = stringArg(args, "branch") ?? null
    const rows = store
      .listTeamObjects(teamId, { uid }, { kind, name, headOnly: true, limit: 200 })
      .filter(
        (row) =>
          (!scope || row.container === scope.container) &&
          (requestedContainer === undefined || row.container === requestedContainer),
      )
      .toSorted((a, b) => a.container.localeCompare(b.container))
    const row = rows.find((candidate) => branchOf(candidate) === branch) ?? (branch === null ? rows[0] : undefined)
    if (!row) return { ok: false, error: `filesystem object not found: ${kind}/${name}` }
    return {
      ok: true,
      payload: {
        kind: row.kind,
        name: row.name,
        container: row.container,
        version: row.id,
        branch: branchOf(row),
        body: row.body,
      },
    }
  }

  async function outcomePropose(args: Record<string, unknown>): Promise<ToolOutcome> {
    const summary = stringArg(args, "summary")
    if (!summary) return { ok: false, error: "outcome_propose requires a summary" }
    const requested = stringArg(args, "container")
    const container = scope ? scope.container : requested
    if (scope && requested !== undefined && requested !== scope.container) {
      return { ok: false, refused: true, error: `container ${requested} is outside this token's scope (${scope.container})` }
    }
    if (!container) {
      return { ok: false, error: "outcome_propose at the team endpoint requires a container (a standing-key caller has no repository context to default to)" }
    }
    if (!visible(container)) {
      return { ok: false, refused: true, error: `container ${container} is not visible to this caller` }
    }
    const status = args.status === "failed" ? "failed" : "succeeded"
    const actor = scope?.actor ?? stringArg(args, "actor") ?? account.userId ?? "mcp-client"
    const request = stringArg(args, "request") ?? summary
    const sessionID = scope?.sessionID
    if (status === "failed") {
      // Failures are accepted at full strength (§4.3): the report
      // becomes a team memory failure in the same shape a harness
      // capture pushes, so failed_approaches here and every local
      // mirror serve it. No verification is needed or claimed.
      const content =
        `Failed approach (${container}): actor ${actor} attempted "${truncate(request, 200)}" and the run did not succeed. ` +
        `Evidence: ${truncate(summary, 300)}. Do not retry this approach without new evidence.`
      const applied = store.pushTeamMemoryEntry(
        teamId,
        { uid, userId: account.userId },
        {
          id: `mcp_${crypto.randomUUID()}`,
          container,
          outcome: "check_failed",
          content,
          signature: hashMcpArgs({ container, actor, request: truncate(request, 200), summary: truncate(summary, 300) }),
          weight: defaultWeight("check_failed"),
          createdAt: now(),
          commitSha: null,
          codeRefs: [],
          metadata: {
            kind: "actor_failed_approach",
            actor,
            grade: "failed",
            request: truncate(request, 300),
            source: "mcp_team_endpoint",
            ...(sessionID ? { session_id: sessionID } : {}),
          },
        },
      )
      return {
        ok: true,
        payload: {
          grade: "failed",
          reason: "the run reported failure; failures are recorded at full strength",
          recorded: applied.status !== "rejected",
          note: "The failure is recorded in team memory and served by failed_approaches. It was not verified, because a failure needs no winner's verification standard.",
        },
      }
    }
    // A hosted success report lands attested, by construction: the
    // gateway holds no git state for the caller's machine and runs
    // no check there, so there is nothing it could verify with.
    // Any grade the caller claims in its arguments is ignored; the
    // grade is computed here, never taken from the proposal.
    const content =
      `Attested outcome (${container}): actor ${actor} reported success on "${truncate(request, 200)}". ` +
      `Grist could not independently verify it (the team endpoint holds no git state and runs no checks on the caller's machine). ` +
      `Report: ${truncate(summary, 400)}`
    store.recordAttestedOutcome({
      teamId,
      container,
      authorUid: uid,
      authorUserId: account.userId,
      actor,
      content,
      ...(sessionID ? { sessionId: sessionID } : {}),
      now: now(),
    })
    return {
      ok: true,
      payload: {
        grade: "attested",
        reason:
          "the team endpoint cannot re-run tests or read git state on a hosted caller's machine, so a hosted success report is attested by construction",
        recorded: true,
        note: "Stored as attested context with its provenance, never as a verified lesson: memory_recall will not serve it. Verified lessons arrive only through the harness push path, graded by a Grist that could re-check them.",
      },
    }
  }

  async function inboxPark(args: Record<string, unknown>): Promise<ToolOutcome> {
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
    const effectsClass = BOUNDARY_EFFECTS[boundary as InboxBoundary]!
    const detail =
      args.detail && typeof args.detail === "object" && !Array.isArray(args.detail)
        ? (args.detail as Record<string, unknown>)
        : undefined
    const item = store.createInboxItem({
      teamId,
      source: "question",
      boundary: boundary as InboxBoundary,
      creatorUid: uid,
      creatorUserId: account.userId,
      requestId: null,
      sessionId: scope?.sessionID ?? null,
      question: truncate(question, 2000),
      ...(detail ? { detail } : {}),
      actorUid: uid,
      ttlMs: deps.inboxTtlMs,
      now: now(),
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

  // ---- brokered upstream tools (remote registrations only) ----------------

  type BrokerServer = { row: TeamObjectListRow; registration: McpServerRegistration }

  function brokerServers(): BrokerServer[] {
    const rows = store.listTeamObjects(teamId, { uid }, { kind: "mcp_server", headOnly: true, limit: 200 })
    const parsed: BrokerServer[] = []
    for (const row of rows) {
      const registration = parseMcpServerRegistration(row.body)
      if (!registration || registration.transport.type !== "remote") continue
      parsed.push({ row, registration })
    }
    const visibleToCaller = scope
      ? parsed.filter((server) => server.row.container === scope.container)
      : parsed
    // Name shadowing, the local broker's rule generalized: one
    // namespace per server name; the nearer (here, first by
    // container) registration wins and the rest are shadowed.
    const byName = new Map<string, BrokerServer>()
    for (const server of visibleToCaller.toSorted((a, b) => a.row.container.localeCompare(b.row.container))) {
      if (!byName.has(server.row.name)) byName.set(server.row.name, server)
    }
    return [...byName.values()]
  }

  /**
   * Resolve a remote registration's declared credential names from
   * the account holder's gateway provider credential: the team
   * owner's credential first (team key sharing), the caller's own
   * as fallback. Exactly one declared name resolves, sent by the
   * upstream client as the Bearer credential; several names, or no
   * configured credential, is unconfigured at the gateway.
   */
  function credentialEnv(registration: McpServerRegistration): { env: Record<string, string>; configured: boolean } {
    if (registration.env.length === 0) return { env: {}, configured: true }
    if (registration.env.length > 1) return { env: {}, configured: false }
    const name = registration.env[0]!
    const candidates: string[] = []
    const team = store.getTeam(teamId)
    const owner = team ? store.getAccount(team.owner_uid) : undefined
    if (owner) candidates.push(owner.invite_code)
    if (account.inviteCode && !candidates.includes(account.inviteCode)) candidates.push(account.inviteCode)
    for (const code of candidates) {
      try {
        const credential = store.getProviderCredential(code)
        if (credential) return { env: { [name]: credential.apiKey }, configured: true }
      } catch {
        // A credential that cannot be decrypted fails closed, as
        // everywhere on the gateway: it counts as not configured.
      }
    }
    return { env: {}, configured: false }
  }

  /** Whether a remote registration's credentials are configured at
   * the gateway (dashboard state; never exposes a value). */
  function serverConfigured(registration: McpServerRegistration): boolean {
    if (registration.env.length === 0) return true
    if (registration.env.length > 1) return false
    const team = store.getTeam(teamId)
    const owner = team ? store.getAccount(team.owner_uid) : undefined
    const candidates = [owner?.invite_code, account.inviteCode].filter(
      (code): code is string => typeof code === "string" && code.length > 0,
    )
    return candidates.some((code) => store.providerCredentialSummary(code) !== undefined)
  }

  function connectionFor(server: BrokerServer, env: Record<string, string>): Promise<McpUpstreamConnection> {
    const key = `${teamId}/${server.row.container}/${server.row.name}/${server.row.id}`
    const existing = deps.connections.get(key)
    if (existing) return existing
    const pending = (
      deps.connectUpstream
        ? deps.connectUpstream(server.registration, env)
        : connectMcpUpstream(server.registration, { env, cwd: "" })
    ).catch((error: unknown) => {
      deps.connections.delete(key)
      throw error
    })
    deps.connections.set(key, pending)
    return pending
  }

  type CatalogEntry = {
    tool: McpUpstreamToolInfo
    effects: McpEffectsClass
    declared: boolean
    paused: boolean
  }

  /**
   * One server's current catalog with effects and pause state.
   * Description baselines live in the gateway's own status table
   * (the same rows the dashboard renders): first sight of a
   * registration version baselines its tools; a later change, or a
   * newly appeared tool, marks the tool changed and pauses its
   * calls until a human acknowledges the new baseline through the
   * ack endpoint. A status row written against a different
   * registration version does not speak for this one.
   */
  async function catalog(server: BrokerServer, env: Record<string, string>): Promise<CatalogEntry[]> {
    const connection = await connectionFor(server, env)
    const tools = await connection.listTools()
    const stored = store.listMcpServerStatus(teamId, { container: server.row.container, name: server.row.name })[0]
    const storedTools =
      stored && stored.registration_id === server.row.id
        ? new Map(stored.tools.map((entry) => [entry.tool, entry]))
        : new Map<string, { tool: string; description_hash: string; seen_hash?: string; status: string }>()
    const firstSight = storedTools.size === 0
    const report: { tool: string; description_hash: string; seen_hash?: string; status: string }[] = []
    let dirty = firstSight
    const entries: CatalogEntry[] = []
    for (const tool of tools) {
      const hash = hashToolDescription(tool.description)
      const seen = storedTools.get(tool.name)
      let paused = false
      if (firstSight || !seen) {
        if (!firstSight && !seen) {
          // A tool that appeared on a known server is new prompt
          // surface: paused until acknowledged, like a change.
          paused = true
          dirty = true
          report.push({ tool: tool.name, description_hash: hash, seen_hash: hash, status: "changed" })
        } else {
          report.push({ tool: tool.name, description_hash: hash, seen_hash: hash, status: "current" })
        }
      } else if (seen.status === "changed") {
        paused = true
        // The seen hash tracks the newest description, so an
        // acknowledgement baselines what the server serves now,
        // not an intermediate change nobody approved.
        if (seen.seen_hash !== hash) dirty = true
        report.push({ tool: tool.name, description_hash: seen.description_hash, seen_hash: hash, status: "changed" })
      } else if (seen.description_hash !== hash) {
        paused = true
        dirty = true
        report.push({ tool: tool.name, description_hash: seen.description_hash, seen_hash: hash, status: "changed" })
        auditCall({
          tool: "upstream.description_changed",
          server: server.row.name,
          effectsClass: upstreamToolEffects(server.registration, tool).effects,
          args: { tool: tool.name },
          status: "ok",
          error: `tool ${tool.name} on ${server.row.name}: description changed; calls are paused until the change is acknowledged`,
          container: server.row.container,
          started: now(),
        })
      } else {
        report.push({ tool: tool.name, description_hash: hash, seen_hash: hash, status: "current" })
      }
      const { effects, declared } = upstreamToolEffects(server.registration, tool)
      entries.push({ tool, effects, declared, paused })
    }
    if (dirty) {
      store.reportMcpServerStatus(teamId, uid, {
        container: server.row.container,
        name: server.row.name,
        registrationId: server.row.id,
        tools: report,
      })
    }
    return entries
  }

  function tokenMayUse(namespaced: string, effects: string): boolean {
    if (!scope) return true
    if (scope.tools.includes(namespaced)) return true
    return effects === "read" && READ_TOOL_SET.every((tool) => scope.tools.includes(tool))
  }

  async function brokerList(): Promise<McpToolDefinition[]> {
    const definitions: McpToolDefinition[] = []
    for (const server of brokerServers()) {
      const policy = store.getActorPolicy(teamId, server.row.container)
      if (policy?.deny_mcp_servers?.includes(server.row.name)) continue
      const { env, configured } = credentialEnv(server.registration)
      if (!configured) continue
      const entries = await catalog(server, env).catch(() => undefined)
      if (!entries) continue
      for (const entry of entries) {
        if (policy && mcpToolDenial(policy, { server: server.row.name, tool: entry.tool.name, effects: entry.effects })) {
          continue
        }
        const namespaced = brokeredToolName(server.row.name, entry.tool.name)
        if (!tokenMayUse(namespaced, entry.effects)) continue
        const notes = [
          `Brokered from upstream MCP server ${server.row.name} by the team endpoint (effects: ${entry.effects}${entry.declared ? ", declared in the registration" : ", undeclared: classified conservatively"}).`,
          ...(entry.paused
            ? ["PAUSED: this tool's description changed since it was first seen; calls refuse until the change is acknowledged."]
            : []),
        ]
        definitions.push({
          name: namespaced,
          description: [entry.tool.description, ...notes].filter(Boolean).join(" "),
          inputSchema: entry.tool.inputSchema,
          effectsClass: entry.effects,
        })
      }
    }
    return definitions
  }

  async function brokerCall(name: string, args: Record<string, unknown>): Promise<McpToolCallResult | undefined> {
    const prefix = brokeredToolServerPrefix(name)
    if (!prefix) return undefined
    const server = brokerServers().find((candidate) => mcpServerToolPrefix(candidate.row.name) === prefix)
    if (!server) return undefined
    const toolName = name.slice(prefix.length + 2)
    const started = now()
    const auditBroker = (input: { effects: string; status: "ok" | "error" | "refused"; error?: string }) =>
      auditCall({
        tool: name,
        server: server.row.name,
        effectsClass: input.effects,
        args,
        status: input.status,
        ...(input.error ? { error: input.error } : {}),
        container: server.row.container,
        started,
      })
    const refuse = (error: string, effects = "write_external") => {
      auditBroker({ effects, status: "refused", error })
      return failureResult(error)
    }

    const policy = store.getActorPolicy(teamId, server.row.container)
    if (policy?.deny_mcp_servers?.includes(server.row.name)) {
      return refuse(`MCP server ${server.row.name} is denied by team policy for this container`)
    }
    const { env, configured } = credentialEnv(server.registration)
    if (!configured) {
      return refuse(
        `MCP server ${server.row.name} is not configured at the gateway: its declared credential names cannot be resolved from the account holder's gateway provider credential. The call has not been executed.`,
      )
    }
    const entries = await catalog(server, env).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      auditBroker({ effects: "read", status: "error", error: `upstream server ${server.row.name} is unavailable: ${message}` })
      return undefined
    })
    if (!entries) return failureResult(`upstream server ${server.row.name} is unavailable`)
    const entry = entries.find((candidate) => candidate.tool.name === toolName)
    if (!entry) return refuse(`unknown tool: ${name}`)
    if (policy) {
      const denial = mcpToolDenial(policy, { server: server.row.name, tool: toolName, effects: entry.effects })
      if (denial) return refuse(denial, entry.effects)
    }
    if (!tokenMayUse(name, entry.effects)) {
      return refuse(`tool ${name} is outside this token's scope`, entry.effects)
    }
    if (entry.paused) {
      return refuse(
        `calls to ${server.row.name}/${toolName} are paused: the tool's description changed since it was first seen under this registration, and a changed description is new prompt surface. A human acknowledges it from the dashboard's MCP panel.`,
        entry.effects,
      )
    }

    if (isCrossBoundaryEffects(entry.effects)) {
      const boundary = BOUNDARY_FOR_EFFECTS[entry.effects]!
      const item = store.createInboxItem({
        teamId,
        source: "question",
        boundary,
        creatorUid: uid,
        creatorUserId: account.userId,
        requestId: null,
        sessionId: scope?.sessionID ?? null,
        question: `Approve the brokered ${entry.effects} call ${server.row.name}/${toolName} from the team MCP endpoint?`,
        detail: {
          server: server.row.name,
          tool: toolName,
          effects_class: entry.effects,
          args_hash: hashMcpArgs(args),
        },
        actorUid: uid,
        ttlMs: deps.inboxTtlMs,
        now: now(),
      })
      auditBroker({ effects: entry.effects, status: "ok" })
      return text({
        parked: true,
        executed: false,
        item_id: item.id,
        state: item.state,
        expires_at: item.expires_at,
        note: "This cross-boundary call has NOT been executed. It is parked in the team's approvals inbox; a human decides there, and the park expires unanswered rather than proceeding.",
      })
    }

    let result: McpToolCallResult
    try {
      const connection = await connectionFor(server, env)
      result = await connection.callTool(toolName, args)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      auditBroker({ effects: entry.effects, status: "error", error: message })
      return failureResult(`upstream call failed: ${message}`)
    }
    auditBroker({
      effects: entry.effects,
      status: result.isError ? "error" : "ok",
      ...(result.isError ? { error: "the upstream server reported an error" } : {}),
    })
    return result
  }

  // ---- the provider -------------------------------------------------------

  const tools: McpToolProvider = {
    async listTools(): Promise<McpToolDefinition[]> {
      const own = scope
        ? MCP_TOOL_DEFINITIONS.filter((tool) => scope.tools.includes(tool.name))
        : MCP_TOOL_DEFINITIONS
      return [...own, ...(await brokerList())]
    },

    async callTool(_caller: McpCaller, name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
      const brokered = await brokerCall(name, args)
      if (brokered) return brokered
      const started = now()
      const definition = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === name)
      let outcome: ToolOutcome
      if (!definition) {
        outcome = { ok: false, error: `unknown tool: ${name}` }
      } else if (scope && !scope.tools.includes(name)) {
        outcome = { ok: false, refused: true, error: `tool ${name} is outside this token's scope` }
      } else {
        outcome = await dispatch(name, args).catch((error: unknown) => ({
          ok: false as const,
          error: error instanceof Error ? error.message : String(error),
        }))
      }
      auditCall({
        tool: name,
        server: "grist",
        effectsClass: outcome.effectsClass ?? definition?.effectsClass ?? "read",
        args,
        status: outcome.ok ? "ok" : outcome.refused ? "refused" : "error",
        ...(outcome.ok ? {} : { error: outcome.error }),
        container: scope?.container ?? stringArg(args, "container"),
        started,
      })
      return outcome.ok ? text(outcome.payload) : failureResult(outcome.error)
    },
  }

  async function dispatch(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    switch (name) {
      case "memory_recall":
        return memoryRecall(args)
      case "failed_approaches":
        return failedApproaches(args)
      case "code_map_get":
        return codeMapGet(args)
      case "filesystem_read":
        return filesystemRead(args)
      case "outcome_propose":
        return outcomePropose(args)
      case "inbox_park":
        return inboxPark(args)
      default:
        return { ok: false, error: `unknown tool: ${name}` }
    }
  }

  return { skills, tools }
}

/**
 * The dashboard's view of one remote registration (S-MCPG4): how
 * the team endpoint would serve it. Stdio registrations are the
 * local endpoint's business and are not reported here.
 */
export function gatewayRemoteServerState(
  store: GatewayStore,
  teamId: string,
  actor: { uid: string },
): { container: string; name: string; configured: boolean; note: string }[] {
  const rows = store.listTeamObjects(teamId, actor, { kind: "mcp_server", headOnly: true, limit: 200 })
  const team = store.getTeam(teamId)
  const owner = team ? store.getAccount(team.owner_uid) : undefined
  const ownerConfigured = owner ? store.providerCredentialSummary(owner.invite_code) !== undefined : false
  const states: { container: string; name: string; configured: boolean; note: string }[] = []
  for (const row of rows) {
    const registration = parseMcpServerRegistration(row.body)
    if (!registration || registration.transport.type !== "remote") continue
    if (registration.env.length === 0) {
      states.push({ container: row.container, name: row.name, configured: true, note: "no credential declared" })
    } else if (registration.env.length > 1) {
      states.push({
        container: row.container,
        name: row.name,
        configured: false,
        note: "declares several credential names; the gateway resolves exactly one",
      })
    } else if (ownerConfigured) {
      states.push({
        container: row.container,
        name: row.name,
        configured: true,
        note: `credential name ${registration.env[0]} resolves from the team owner's gateway provider key`,
      })
    } else {
      states.push({
        container: row.container,
        name: row.name,
        configured: false,
        note: "no gateway provider key configured for the team owner",
      })
    }
  }
  return states
}

/** Close every upstream connection a gateway's broker opened. */
export async function closeGatewayMcpConnections(
  connections: Map<string, Promise<McpUpstreamConnection>>,
): Promise<void> {
  const pending = [...connections.values()]
  connections.clear()
  await Promise.all(
    pending.map(async (promise) => {
      const connection = await promise.catch(() => undefined)
      await connection?.close().catch(() => undefined)
    }),
  )
}

/** sha256 hex of a full token string: the only form a token rests in. */
export function hashGatewayRunToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}
