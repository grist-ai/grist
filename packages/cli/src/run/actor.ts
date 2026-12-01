import { Service } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Schema } from "effect"
import fs from "node:fs"
import path from "node:path"
import {
  actorPolicyDenial,
  agentAdapterFromFrontmatter,
  assembleHandoffPacket,
  attestedContextFor,
  builtinActorAdapter,
  builtinActorCommand,
  captureActorOutcome,
  codeMapSnapshotStale,
  containerForDirectory,
  createMemoryStore,
  detectActorClis,
  detectVerifyCommand,
  failedApproachesFromHits,
  failedApproachesFromRecords,
  gateDisplayLine,
  listAttested,
  endRunToken,
  loadActorPolicy,
  loadTeamSyncState,
  mergeRecallHits,
  mintRunToken,
  meteredSpendFromOutcomes,
  parseAgentAdapter,
  parseObjectFrontmatter,
  queueTeamMemoryPush,
  recallTeamMemory,
  recordGateDecision,
  renderInvocation,
  runAcpActor,
  runAntigravityActor,
  runClaudeActor,
  runCodexActor,
  runCursorActor,
  runGrokActor,
  runHermesActor,
  runOpenclawActor,
  runOpencodeActor,
  snapshotGitState,
  storeHandoffPacket,
  teamGlobalObjectsRoot,
  teamObjectsRoot,
  type ActorRun,
  type AgentAdapter,
  type FailedApproach,
  type GateDecisionSource,
  type MemoryHit,
  type OutcomeGrade,
} from "@grist-ai/logic"
import { SessionTransfer } from "@opencode/schema/session-transfer"
import type { ServerConnection } from "../services/server-connection"
import { UI } from "./ui"
import { errorMessage } from "../util/error"

/**
 * S-UNI1 — the external run spine: `grist run --actor <name>`.
 *
 * An actor is a registered external agent: an `agent_definition` whose
 * adapter block (UNI spec §4.2) names a foreign loop. Resolution uses
 * the paths the harness already has, in this order:
 *
 * 1. This repo's local team-objects journal: a definition published
 *    from here that is still queued (`pending`) carries its adapter in
 *    wire metadata directly.
 * 2. The materialized mirror: pulled definitions live as files under
 *    `.grist/team/agent_definition/<name>.md` (this repo's container)
 *    and `.grist/team-global/agent_definition/<name>.md`, in the
 *    harness's definition format — the adapter rides in flat
 *    frontmatter fields, the same rendering the pull path writes.
 *
 * There is deliberately no third, parallel config file: a registration
 * that is neither queued nor materialized does not exist for this
 * machine, and the run says so.
 *
 * The run itself: the driver CLI is spawned in the target directory by
 * the logic adapter for its driver (claude_code, codex, opencode,
 * hermes, openclaw, cursor, grok_build, antigravity and acp have
 * runners; other admitted drivers refuse by name), then the completed
 * exchange is recorded as a real session through the session-import
 * path — the one existing API that writes a settled transcript
 * atomically. The session links to the run's conversation exactly like
 * a native run's (auto-create titled from the message, or the
 * `--conversation` join, validated before anything spawns), and the
 * actor is recorded in session metadata (`actor`, `actor_driver`,
 * `actor_tier`, `actor_cost_class`): metadata is the sanctioned
 * host-annotation channel, so historical rows are untouched and native
 * sessions simply carry no actor. The conversation view reads that
 * metadata back for attribution in the posted stream.
 *
 * Cancel is the adapter's: interrupting this process SIGTERMs the
 * child (the logic runner owns that), and the interrupted outcome is
 * still recorded, like a native interrupted run.
 *
 * S-UNI2 — handoff and grading: before the spawn, the spine assembles
 * the §4.3 handoff packet for this run (conversation goal and posted
 * history, the failed approaches list, verified recall under the
 * standing budget, attested context labelled as such, the code map
 * reference, artifact pointers), stores it per run under
 * `.grist/handoff/<sessionID>.json`, and renders it through the
 * driver's best honest channel (§5.3): a genuine instruction
 * channel where the driver has one (claude_code, codex, opencode,
 * grok_build, antigravity), a prompt prefix for the drivers without
 * one (hermes, openclaw, cursor, acp). The rendering used rides in session metadata next to
 * the packet pointer. After the run, the outcome is graded (§4.4) by
 * logic's capture: Grist re-runs the repo's discovered check over the
 * run's git changes for a verified grade, records failures into the
 * same `check_failed` memory native distillation writes, and files
 * unverifiable success reports in the attested store, never the
 * memory store. The grade rides in session metadata
 * (`outcome_grade`) and the conversation view reads it back onto the
 * outcome item, the same additive path the actor name took.
 *
 * S-UNI3 — Gate v2: this spine is also where Auto and pinned runs
 * land (see run/gate.ts and the run handler). How the actor came to
 * run rides in the input's `gate` field and is recorded the same
 * additive way (`gate_source`, `gate_reason` in session metadata,
 * the `gate` object in the JSON result).
 *
 * S-UNI5 — team policy: before anything spawns, the spine reads the
 * container's actor policy from the team mirror and refuses a
 * denied actor, or a metered actor on a container at its recorded
 * spend cap, recording the refusal as a gate decision. Because
 * every surface funnels through here, the refusal is total across
 * Grist clients; it is governance plus audit, not a sandbox
 * against the machine's owner.
 *
 * S-MCPG2 — run-scoped token: at run start the spine mints the
 * run's MCP token (scoped to this container, conversation and
 * session, attributed to the actor) and ends it when the actor's
 * process finishes, so the token's live window is exactly the run.
 * Mint and end are written to the MCP audit trail against the run,
 * and the token's id (never its value) rides in session metadata
 * (`mcp_token_id`) and the JSON result. The token is the credential
 * a broker hands the run's own MCP configuration; wiring it into a
 * given driver's MCP config belongs to that driver's setup, not to
 * this spine.
 */

export type ActorRunInput = {
  server: ServerConnection.Resolved
  actor: string
  message: string[]
  conversation?: string
  title?: string
  format: "default" | "json"
  /**
   * How this actor came to run (S-UNI3): an explicit `--actor` pick,
   * a conversation pin, or the gate's Auto decision, with the
   * decision's one-line reason. Recorded in session metadata
   * (`gate_source`, `gate_reason`) and the JSON result; Auto and pin
   * decisions are also shown before the run starts in attended use.
   */
  gate?: { source: GateDecisionSource; reason: string }
}

type ResolvedActor = {
  name: string
  adapter: AgentAdapter
  /** The registered system prompt (the definition's body), when the resolution path carries one. */
  prompt?: string
}

/**
 * The runner for a registered adapter's driver, or undefined when
 * the driver is admitted but has no runner yet. claude_code, codex,
 * opencode, hermes, openclaw, cursor, grok_build, antigravity and
 * acp run; every other driver refuses by name at the call site
 * rather than falling through to a runner that speaks the wrong
 * protocol.
 */
export function actorRunner(
  adapter: AgentAdapter,
): (
    (input: {
      adapter: AgentAdapter
      prompt: string
      directory: string
      signal?: AbortSignal
      instructions?: string
    }) => Promise<ActorRun>
  ) | undefined {
  if (adapter.driver === "claude_code") return runClaudeActor
  if (adapter.driver === "codex") return runCodexActor
  if (adapter.driver === "opencode") return runOpencodeActor
  if (adapter.driver === "hermes") return runHermesActor
  if (adapter.driver === "openclaw") return runOpenclawActor
  if (adapter.driver === "cursor") return runCursorActor
  if (adapter.driver === "grok_build") return runGrokActor
  if (adapter.driver === "antigravity") return runAntigravityActor
  if (adapter.driver === "acp") return runAcpActor
  return undefined
}

export async function runExternalActor(input: ActorRunInput): Promise<void> {
  const directory = process.cwd()
  const message = input.message.join(" ").trim()
  if (!message) return fail(input, "You must provide a message")
  const resolved = await resolveActor(directory, input.actor)
  if (!resolved) {
    const builtinCommand = builtinActorCommand(input.actor)
    if (builtinCommand) {
      return fail(
        input,
        `Actor ${input.actor} is built in, but the ${builtinCommand} CLI is not installed on this machine (see: grist actors detect)`,
      )
    }
    return fail(
      input,
      `Actor not registered: ${input.actor} (see: grist actors list) — publish an agent definition with an adapter block first: grist team-objects publish <file> --kind agent_definition`,
    )
  }
  const runner = actorRunner(resolved.adapter)
  if (!runner) {
    return fail(
      input,
      `Actor ${input.actor} uses driver ${resolved.adapter.driver}, which has no run adapter yet: claude_code, codex, opencode, hermes, openclaw, cursor, grok_build, antigravity and acp run so far (grist actors detect shows what is installed)`,
    )
  }

  // Team policy (S-UNI5, UNI spec §9): the container's actor policy
  // governs this spine, which is where explicit --actor picks, pins
  // and Auto decisions all land — so a denial here refuses every
  // client surface at once, and a pin or an explicit pick never
  // overrides policy. The refusal is recorded as a gate decision
  // before anything spawns, so the run leaves its record even
  // though it never ran. Enforcement boundary: this is a Grist
  // client enforcing team governance; the machine's owner can
  // always run the underlying CLI directly, outside Grist.
  const loadedPolicy = await loadActorPolicy(directory).catch(() => undefined)
  if (loadedPolicy) {
    const container = containerForDirectory(directory)
    const refuse = (reason: string) => {
      recordGateDecision(directory, {
        source: input.gate?.source ?? "explicit",
        container,
        request: message.slice(0, 300),
        requiredCapabilities: [],
        chosen: resolved.name,
        reason,
        candidates: [],
      })
      return fail(
        input,
        `${reason}. Team policy governs every Grist surface: an explicit pick or a pin does not override it. ` +
          `Change it with: grist team-objects publish <policy file> --kind actor_policy`,
      )
    }
    const denial = actorPolicyDenial(loadedPolicy.policy, resolved.name)
    if (denial) return refuse(denial)
    const capUsd = loadedPolicy.policy.metered_cap_usd
    if (capUsd !== undefined && resolved.adapter.cost_class === "metered_api") {
      const policyStore = createMemoryStore({ cwd: directory })
      const policyRecords = policyStore?.list ? await policyStore.list().catch(() => []) : []
      const recorded = meteredSpendFromOutcomes({
        records: policyRecords,
        attested: listAttested({ cwd: directory, container }),
        container,
      }).spendUsd
      if (recorded >= capUsd) {
        return refuse(
          `team policy caps metered spend for this container at $${capUsd} and $${recorded} is already recorded from graded outcomes`,
        )
      }
    }
  }

  const client = OpenCode.make({
    baseUrl: input.server.endpoint.url,
    headers: Service.headers(input.server.endpoint),
    fetch: ((request: RequestInfo | URL, init?: RequestInit) =>
      fetch(request, { ...init, timeout: false } as BunFetchRequestInit)) as typeof fetch,
  })
  const location = await client.location.get({ location: { directory } })
  const conversation = await resolveConversation(client, input, message, directory)
  if (!conversation) return
  const conversationID = conversation.id

  // S-UNI2: the session id is created before the run, not after: the
  // stored handoff packet is named by it, and graded capture writes
  // its memory records against it.
  const sessionID = Session.ID.create()
  const container = containerForDirectory(directory)
  const store = createMemoryStore({ cwd: directory })
  const before = snapshotGitState(directory)
  const packet = await assembleRunHandoff({
    client,
    directory,
    conversationID,
    goal: conversation.title,
    message,
    store,
    container,
    headSha: before.head,
  })
  const invocation = renderInvocation({
    driver: resolved.adapter.driver,
    packet,
    basePrompt: resolved.prompt ? `${resolved.prompt}\n\n${message}` : message,
  })
  const packetPath = storeHandoffPacket(directory, {
    version: 1,
    sessionID,
    actor: resolved.name,
    driver: resolved.adapter.driver,
    rendering: invocation.rendering,
    storedAt: Date.now(),
    packet,
  })

  // S-MCPG2: the run's MCP token, minted at run start and scoped to
  // this run. It is live for exactly the actor's working window and
  // is ended below as soon as the actor's process finishes.
  const mcpToken = mintRunToken(directory, {
    scope: { container, conversationID, sessionID, actor: resolved.name },
  })

  // Gate v2 (§7): an Auto or pinned pick is shown before the run
  // starts in attended use. An explicit --actor pick was the user's
  // own keystroke; it needs no announcement and gets none.
  if (input.gate && input.gate.source !== "explicit" && input.format === "default") {
    UI.println(UI.Style.TEXT_DIM + gateDisplayLine(resolved.name, input.gate.reason))
  }

  const controller = new AbortController()
  const onInterrupt = () => controller.abort()
  process.on("SIGINT", onInterrupt)
  const started = Date.now()
  const outcome = await runner({
    adapter: resolved.adapter,
    prompt: invocation.prompt,
    directory,
    signal: controller.signal,
    ...(invocation.instructions ? { instructions: invocation.instructions } : {}),
  }).finally(() => process.off("SIGINT", onInterrupt))
  const ended = Date.now()

  // The actor's process has finished: the run token's window closes
  // here, before Grist's own bookkeeping (grading, recording) runs.
  endRunToken(directory, mcpToken.record.id)

  if (outcome.status === "unavailable") {
    return fail(input, `Actor not available: ${outcome.error ?? "the driver CLI could not be started"}`)
  }

  // Grade and capture (§4.4). Best-effort by design: a grading failure
  // must never sink a run that already happened, so a capture error
  // falls back to the honest floor grade (attested for a success,
  // failed for anything else).
  const after = snapshotGitState(directory)
  const capture = await captureActorOutcome({
    ...(store ? { store } : {}),
    directory,
    container,
    actor: resolved.name,
    costClass: resolved.adapter.cost_class,
    request: message,
    run: outcome,
    sessionID,
    before,
    after,
    verifyCommand: detectVerifyCommand(directory),
  }).catch(() => undefined)
  const grade: OutcomeGrade = capture?.grade ?? (outcome.status === "succeeded" ? "attested" : "failed")
  if (capture?.record) {
    // Mirror native capture's team queueing: the record joins the
    // repo's pending team pushes; the flush rides later syncs.
    await queueTeamMemoryPush(directory, capture.record).catch(() => undefined)
  }

  const recorded = await recordSession(input, {
    sessionID,
    projectID: location.project.id,
    directory: location.directory,
    conversationID,
    resolved,
    message,
    outcome,
    started,
    ended,
    grade,
    handoff: { rendering: invocation.rendering, packet: packetPath },
    mcpTokenID: mcpToken.record.id,
    ...(input.gate ? { gate: input.gate } : {}),
  })
  if (!recorded) return

  if (input.format === "json") {
    process.stdout.write(
      JSON.stringify({
        type: "actor_result",
        timestamp: ended,
        sessionID,
        conversationID,
        actor: resolved.name,
        driver: resolved.adapter.driver,
        status: outcome.status,
        grade,
        ...(input.gate
          ? { gate: { source: input.gate.source, chosen: resolved.name, reason: input.gate.reason } }
          : {}),
        handoff: { rendering: invocation.rendering, packet: packetPath },
        mcp_token_id: mcpToken.record.id,
        text: outcome.text,
        ...(outcome.externalSessionID ? { externalSessionID: outcome.externalSessionID } : {}),
        ...(outcome.costUSD !== undefined ? { costUSD: outcome.costUSD } : {}),
      }) + "\n",
    )
  } else {
    if (outcome.text) UI.println(outcome.text)
    UI.println(
      UI.Style.TEXT_DIM + `actor ${resolved.name} (${resolved.adapter.driver}) · session ${sessionID} · grade ${grade}`,
    )
  }
  if (outcome.status === "failed") process.exitCode = 1
  if (outcome.status === "interrupted") process.exitCode = 130
}

/**
 * Resolve an actor by name: the local journal's queued definitions
 * first (authored here, not yet pushed), then the materialized mirror
 * files in container-then-global precedence — the same precedence the
 * harness's own definition loaders use — and finally the built-in
 * Tier 1 defaults, when the name is a built-in and its CLI is
 * installed on this machine.
 */
export async function resolveActor(directory: string, name: string): Promise<ResolvedActor | undefined> {
  const state = await loadTeamSyncState(directory)
  if (state.enabled) {
    const queued = state.objects.pending.find(
      (object) => object.kind === "agent_definition" && object.name === name && object.metadata.adapter !== undefined,
    )
    const adapter = queued ? parseAgentAdapter(queued.metadata.adapter) : undefined
    if (queued && adapter) return { name, adapter, prompt: queued.body }
  }
  for (const root of [teamObjectsRoot(directory), teamGlobalObjectsRoot(directory)]) {
    const file = path.join(root, "agent_definition", `${name}.md`)
    if (!fs.existsSync(file)) continue
    const content = fs.readFileSync(file, "utf-8")
    const frontmatter = parseObjectFrontmatter(content)
    const adapter = agentAdapterFromFrontmatter(frontmatter.fields)
    if (adapter) return { name, adapter, prompt: frontmatter.rest.trim() || undefined }
    // A materialized definition with the name but no adapter is a
    // native definition, not an actor — say so by falling through to
    // the not-registered error rather than running it natively.
    return undefined
  }
  // Built-in floor: the Tier 1 CLIs resolve by name with no
  // registration at all, provided the CLI is installed on this
  // machine. Reaching here means no definition file carries the
  // name, so nothing registered is being shadowed.
  const builtin = builtinActorAdapter(name)
  if (builtin) {
    const detection = detectActorClis().find((entry) => entry.driver === builtin.driver)
    if (detection?.installed) return { name, adapter: builtin }
  }
  return undefined
}

/**
 * The conversation an external run posts into, mirroring the native
 * run's target rules: an explicit `--conversation` joins (validated
 * against the project's list, failing before anything spawns); absent,
 * a new conversation is created titled from the title flag or the
 * message's first line. The title comes back with the id: it is the
 * packet's goal line.
 */
async function resolveConversation(
  client: ReturnType<typeof OpenCode.make>,
  input: ActorRunInput,
  message: string,
  directory: string,
): Promise<{ id: string; title: string } | undefined> {
  const location = { location: { directory } }
  if (input.conversation !== undefined) {
    const list = await client.grist.conversation.list(location)
    const found = list.conversations.find((conversation) => conversation.id === input.conversation)
    if (!found) {
      fail(input, `Conversation not found: ${input.conversation} (see: grist conversation list)`)
      return undefined
    }
    return { id: found.id, title: found.title }
  }
  const created = await client.grist.conversation.create({
    ...location,
    title: input.title ?? conversationTitle(message),
  })
  return { id: created.id, title: created.title }
}

/**
 * Gather one run's handoff packet sources and assemble the packet
 * (S-UNI2, §4.3). Every source is best-effort: a conversation view
 * that cannot be read, a memory store that is off, a repo that never
 * opted into team sync — each narrows the packet, none blocks the
 * run. Priority for the failed approaches list is the conversation's
 * own failures first (this work's traps), then the repo's recorded
 * failures, then anything recall surfaced, deduped by evidence.
 */
async function assembleRunHandoff(args: {
  client: ReturnType<typeof OpenCode.make>
  directory: string
  conversationID: string
  goal: string
  message: string
  store: ReturnType<typeof createMemoryStore>
  container: string
  headSha?: string
}) {
  const view = await args.client.grist.conversation
    .show({ location: { directory: args.directory }, id: args.conversationID })
    .catch(() => undefined)
  const state = await loadTeamSyncState(args.directory).catch(() => undefined)
  const teamUsable = !!state?.enabled && !state.revoked

  let hits: MemoryHit[] = []
  if (args.store) {
    const local = await args.store.recall({ query: args.message, container: args.container, limit: 12 }).catch(() => [])
    hits = local
    if (teamUsable && state) {
      const team = recallTeamMemory(state, { query: args.message, container: args.container, limit: 12 })
      if (team.length > 0) hits = mergeRecallHits({ local, team })
    }
  }

  const failed: FailedApproach[] = []
  const seenEvidence = new Set<string>()
  const addFailed = (entries: FailedApproach[]) => {
    for (const entry of entries) {
      if (seenEvidence.has(entry.evidence)) continue
      seenEvidence.add(entry.evidence)
      failed.push(entry)
    }
  }
  if (view) addFailed(failedApproachesFromRecords(view.memory))
  if (args.store?.list) {
    const records = await args.store.list().catch(() => [])
    addFailed(failedApproachesFromRecords(records.filter((record) => record.container === args.container)))
  }
  addFailed(failedApproachesFromHits(hits))

  const codeMapWire = state?.objects.pending.filter((wire) => wire.kind === "code_map").at(-1)
  const commitSha = typeof codeMapWire?.metadata.commit_sha === "string" ? codeMapWire.metadata.commit_sha : undefined

  return assembleHandoffPacket({
    goal: args.goal,
    request: args.message,
    posted: view?.stream ?? [],
    failedApproaches: failed,
    verifiedHits: hits.filter((hit) => hit.outcome !== "check_failed"),
    attested: attestedContextFor(args.directory, args.container),
    ...(codeMapWire && commitSha
      ? {
          codeMap: {
            name: codeMapWire.name,
            commitSha,
            stale: codeMapSnapshotStale({ commit_sha: commitSha }, args.headSha),
          },
        }
      : {}),
    artifacts: state
      ? Object.values(state.objects.manifest)
          .filter((entry) => entry.kind === "artifact")
          .map((entry) => entry.path)
      : [],
  })
}

function conversationTitle(message: string): string {
  const line = message.split("\n").find((part) => part.trim().length > 0)?.trim() ?? ""
  return line.length > 80 ? line.slice(0, 77) + "..." : line
}

/**
 * Record the completed exchange as a session via session import: a
 * user message, the actor's assistant message, and the idle marker
 * carrying the outcome — the same settled transcript shape a native
 * run leaves, so the thread model and the posted stream project it
 * unchanged. Returns the new session's id.
 */
async function recordSession(
  input: ActorRunInput,
  args: {
    sessionID: string
    projectID: string
    directory: string
    conversationID: string
    resolved: ResolvedActor
    message: string
    outcome: ActorRun
    started: number
    ended: number
    grade: OutcomeGrade
    handoff: { rendering: string; packet: string }
    mcpTokenID: string
    gate?: { source: GateDecisionSource; reason: string }
  },
): Promise<string | undefined> {
  const { resolved, outcome } = args
  const status = outcome.status === "succeeded" ? "succeeded" : outcome.status === "interrupted" ? "interrupted" : "failed"
  const sessionID = args.sessionID
  const transfer = {
    info: {
      id: sessionID,
      projectID: args.projectID,
      conversationID: args.conversationID,
      metadata: {
        actor: resolved.name,
        actor_driver: resolved.adapter.driver,
        actor_tier: resolved.adapter.tier,
        actor_cost_class: resolved.adapter.cost_class,
        handoff_rendering: args.handoff.rendering,
        handoff_packet: args.handoff.packet,
        outcome_grade: args.grade,
        mcp_token_id: args.mcpTokenID,
        ...(args.gate ? { gate_source: args.gate.source, gate_reason: args.gate.reason } : {}),
        ...(outcome.externalSessionID ? { actor_session: outcome.externalSessionID } : {}),
      },
      cost: outcome.costUSD ?? 0,
      tokens: {
        input: outcome.inputTokens ?? 0,
        output: outcome.outputTokens ?? 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      outcome: status,
      time: { created: args.started, updated: args.ended, idle: args.ended },
      title: input.title ?? conversationTitle(args.message),
      location: { directory: args.directory },
    },
    messages: [
      {
        id: SessionMessage.ID.create(),
        type: "user",
        text: args.message,
        time: { created: args.started },
      },
      {
        id: SessionMessage.ID.create(),
        type: "assistant",
        agent: resolved.name,
        model: { providerID: resolved.adapter.driver, id: resolved.adapter.driver },
        content: [{ type: "text", text: outcome.text || outcome.error || "" }],
        ...(outcome.costUSD !== undefined ? { cost: outcome.costUSD } : {}),
        tokens: {
          input: outcome.inputTokens ?? 0,
          output: outcome.outputTokens ?? 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        time: { created: args.started, completed: args.ended },
      },
      {
        id: SessionMessage.ID.create(),
        type: "idle",
        outcome: status,
        time: { created: args.ended },
      },
    ],
  }
  // Decode-then-encode through the transfer schema, exactly as the
  // session import command does: the decode brands the plain ids and
  // validates the whole transcript before it reaches the server.
  const data = await Schema.decodeUnknownPromise(SessionTransfer.Data)(transfer).catch((error: unknown) => {
    fail(input, `Could not record the actor run as a session: ${errorMessage(error)}`)
    return undefined
  })
  if (!data) return undefined
  const encoded = Schema.encodeSync(SessionTransfer.Data)(data)
  const response = await fetch(new URL("/api/experimental/session/import", input.server.endpoint.url), {
    method: "POST",
    headers: { ...Service.headers(input.server.endpoint), "content-type": "application/json" },
    body: JSON.stringify({ ...encoded, location: { directory: args.directory } }),
  }).catch((error: unknown) => {
    fail(input, `Could not record the actor run as a session: ${errorMessage(error)}`)
    return undefined
  })
  if (!response) return undefined
  if (!response.ok) {
    fail(input, `Could not record the actor run as a session: the server answered ${response.status} ${response.statusText}`)
    return undefined
  }
  return sessionID
}

function fail(input: Pick<ActorRunInput, "format">, message: string): void {
  process.exitCode = 1
  if (input.format === "json") {
    process.stdout.write(
      JSON.stringify({ type: "error", timestamp: Date.now(), sessionID: "", error: { type: "unknown", message } }) + "\n",
    )
    return
  }
  UI.error(message)
}
