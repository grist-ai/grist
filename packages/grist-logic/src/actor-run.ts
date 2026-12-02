import fs from "node:fs"
import path from "node:path"
import {
  agentAdapterFromFrontmatter,
  builtinActorAdapter,
  builtinActorCommand,
  detectActorClis,
  parseAgentAdapter,
  runClaudeActor,
  runCodexActor,
  runCursorActor,
  runGrokActor,
  runHermesActor,
  runOpenclawActor,
  runOpencodeActor,
  type ActorRun,
  type AgentAdapter,
} from "./actors.js"
import { runAcpActor, runAntigravityActor } from "./acp.js"
import { actorPolicyDenial, loadActorPolicy, meteredSpendFromOutcomes } from "./actor-policy.js"
import { recordGateDecision, type GateDecisionSource } from "./gate.js"
import {
  assembleHandoffPacket,
  attestedContextFor,
  captureActorOutcome,
  failedApproachesFromHits,
  failedApproachesFromRecords,
  renderInvocation,
  snapshotGitState,
  storeHandoffPacket,
  type FailedApproach,
  type HandoffPostedItem,
  type OutcomeGrade,
} from "./handoff.js"
import { detectVerifyCommand } from "./attempts.js"
import { endRunToken, mintRunToken } from "./mcp-tokens.js"
import { listAttested } from "./memory/attested.js"
import { createMemoryStore, type MemoryHit, type MemoryRecord } from "./memory/index.js"
import {
  containerForDirectory,
  codeMapSnapshotStale,
  parseObjectFrontmatter,
  teamGlobalObjectsRoot,
  teamObjectsRoot,
} from "./memory/team-objects.js"
import { loadTeamSyncState, mergeRecallHits, queueTeamMemoryPush, recallTeamMemory } from "./memory/team-sync.js"

/**
 * S-UNI1/2/3/5 — the external run spine, shared by every surface.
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
 * 3. The built-in Tier 1 defaults, when the name is a built-in and its
 *    CLI is installed on this machine.
 *
 * There is deliberately no fourth, parallel config file: a
 * registration that is neither queued, materialized nor built in does
 * not exist for this machine, and the run says so.
 *
 * The run itself: the driver CLI is spawned in the target directory
 * by the logic adapter for its driver, then the completed exchange is
 * recorded as a real session through the session-import path — the
 * one existing API that writes a settled transcript atomically. The
 * session links to the run's conversation exactly like a native
 * run's, and the actor is recorded in session metadata (`actor`,
 * `actor_driver`, `actor_tier`, `actor_cost_class`): metadata is the
 * sanctioned host-annotation channel, so historical rows are
 * untouched and native sessions simply carry no actor. The
 * conversation view reads that metadata back for attribution in the
 * posted stream.
 *
 * S-UNI2 — handoff and grading: before the spawn, the spine assembles
 * the §4.3 handoff packet for this run, stores it per run under
 * `.grist/handoff/<sessionID>.json`, and renders it through the
 * driver's best honest channel (§5.3). After the run, the outcome is
 * graded (§4.4) by logic's capture: Grist re-runs the repo's
 * discovered check over the run's git changes for a verified grade,
 * records failures into the same `check_failed` memory native
 * distillation writes, and files unverifiable success reports in the
 * attested store, never the memory store. The grade rides in session
 * metadata (`outcome_grade`) and the conversation view reads it back
 * onto the outcome item, the same additive path the actor name took.
 *
 * S-UNI5 — team policy: before anything spawns, the spine reads the
 * container's actor policy from the team mirror and refuses a denied
 * actor, or a metered actor on a container at its recorded spend cap,
 * recording the refusal as a gate decision. Because every surface
 * funnels through here, the refusal is total across Grist clients; it
 * is governance plus audit, not a sandbox against the machine's
 * owner.
 *
 * S-MCPG2 — run-scoped token: at run start the spine mints the run's
 * MCP token (scoped to this container, conversation and session,
 * attributed to the actor) and ends it when the actor's process
 * finishes, so the token's live window is exactly the run.
 *
 * S-FAN0 — the spine lives in logic so the server can execute actor
 * runs itself, behind the API the desktop app talks to. The host (the
 * CLI, the server) supplies only what is genuinely host-shaped: id
 * factories, conversation resolution and reading, and the session
 * import of the transfer the spine builds. Everything else — policy,
 * handoff, grading, tokens, the transcript's shape — is here, once.
 */

export type ResolvedActor = {
  name: string
  adapter: AgentAdapter
  /** The registered system prompt (the definition's body), when the resolution path carries one. */
  prompt?: string
}

/**
 * The runner for a registered adapter's driver, or undefined when the
 * driver is admitted but has no runner yet. claude_code, codex,
 * opencode, hermes, openclaw, cursor, grok_build, antigravity and acp
 * run; every other driver refuses by name at the call site rather
 * than falling through to a runner that speaks the wrong protocol.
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
 * The settled transcript of one actor run, in the plain shape the
 * session-import API accepts. The spine builds it; the host decodes
 * and imports it (the CLI through the HTTP import endpoint, the
 * server through the in-process transfer service), so the recorded
 * session is identical whichever surface started the run.
 */
export type ActorSessionTransfer = {
  info: {
    id: string
    projectID: string
    conversationID: string
    metadata: Record<string, string>
    cost: number
    tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
    outcome: "succeeded" | "failed" | "interrupted"
    time: { created: number; updated: number; idle: number }
    title: string
    location: { directory: string }
  }
  messages: Array<
    | { id: string; type: "user"; text: string; time: { created: number } }
    | {
        id: string
        type: "assistant"
        agent: string
        model: { providerID: string; id: string }
        content: Array<{ type: "text"; text: string }>
        cost?: number
        tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
        time: { created: number; completed: number }
      }
    | { id: string; type: "idle"; outcome: "succeeded" | "failed" | "interrupted"; time: { created: number } }
  >
}

export type ActorRunHost = {
  /** The project the recorded session belongs to. */
  projectID: string
  /** The directory recorded as the session's location (the project directory, as the host resolves it). */
  recordDirectory: string
  /**
   * The conversation the run posts into: join the named one (an
   * unknown id is an error, decided before anything spawns) or create
   * a new one under the given title.
   */
  resolveConversation: (input: {
    conversationID?: string
    title: string
  }) => Promise<{ id: string; title: string } | { error: string }>
  /**
   * The conversation's posted stream and memory, for the handoff
   * packet. Best-effort: undefined narrows the packet, never blocks.
   */
  conversationView: (
    conversationID: string,
  ) => Promise<
    | {
        stream: readonly HandoffPostedItem[]
        /** Only the fields the packet's failed-approaches mining reads. */
        memory: readonly Pick<MemoryRecord, "content" | "outcome" | "sessionID" | "metadata">[]
      }
    | undefined
  >
}

export type ActorRunRequest = {
  directory: string
  actor: string
  message: string
  conversationID?: string
  title?: string
  /**
   * How this actor came to run (S-UNI3): an explicit pick, a
   * conversation pin, or the gate's Auto decision, with the decision's
   * one-line reason. Recorded in session metadata (`gate_source`,
   * `gate_reason`) and the completed result; the host's `announce`
   * callback fires with it before the run starts in attended use.
   */
  gate?: { source: GateDecisionSource; reason: string }
  signal?: AbortSignal
  newSessionID: () => string
  newMessageID: () => string
  /** Attended-surface announcement of an Auto or pinned pick (the CLI prints the gate line). */
  announce?: (actorName: string) => void
  host: ActorRunHost
}

export type ActorRunResult =
  | { kind: "error"; message: string }
  | {
      kind: "completed"
      sessionID: string
      conversationID: string
      actor: string
      driver: string
      status: "succeeded" | "failed" | "interrupted"
      grade: OutcomeGrade
      text?: string
      error?: string
      costUSD?: number
      externalSessionID?: string
      gate?: { source: GateDecisionSource; reason: string }
      handoff: { rendering: string; packet: string }
      mcpTokenID: string
      /** The settled transcript for the host to import; the run is not recorded until the host does. */
      transfer: ActorSessionTransfer
    }

export async function executeActorRun(input: ActorRunRequest): Promise<ActorRunResult> {
  const directory = input.directory
  const message = input.message.trim()
  if (!message) return { kind: "error", message: "You must provide a message" }
  const resolved = await resolveActor(directory, input.actor)
  if (!resolved) {
    const builtinCommand = builtinActorCommand(input.actor)
    if (builtinCommand) {
      return {
        kind: "error",
        message: `Actor ${input.actor} is built in, but the ${builtinCommand} CLI is not installed on this machine (see: grist actors detect)`,
      }
    }
    return {
      kind: "error",
      message: `Actor not registered: ${input.actor} (see: grist actors list) — publish an agent definition with an adapter block first: grist team-objects publish <file> --kind agent_definition`,
    }
  }
  const runner = actorRunner(resolved.adapter)
  if (!runner) {
    return {
      kind: "error",
      message: `Actor ${input.actor} uses driver ${resolved.adapter.driver}, which has no run adapter yet: claude_code, codex, opencode, hermes, openclaw, cursor, grok_build, antigravity and acp run so far (grist actors detect shows what is installed)`,
    }
  }

  // Team policy (S-UNI5, UNI spec §9): the container's actor policy
  // governs this spine, which is where explicit picks, pins and Auto
  // decisions all land — so a denial here refuses every client
  // surface at once, and a pin or an explicit pick never overrides
  // policy. The refusal is recorded as a gate decision before
  // anything spawns, so the run leaves its record even though it
  // never ran. Enforcement boundary: this is a Grist client enforcing
  // team governance; the machine's owner can always run the
  // underlying CLI directly, outside Grist.
  const loadedPolicy = await loadActorPolicy(directory).catch(() => undefined)
  if (loadedPolicy) {
    const container = containerForDirectory(directory)
    const refuse = (reason: string): ActorRunResult => {
      recordGateDecision(directory, {
        source: input.gate?.source ?? "explicit",
        container,
        request: message.slice(0, 300),
        requiredCapabilities: [],
        chosen: resolved.name,
        reason,
        candidates: [],
      })
      return {
        kind: "error",
        message:
          `${reason}. Team policy governs every Grist surface: an explicit pick or a pin does not override it. ` +
          `Change it with: grist team-objects publish <policy file> --kind actor_policy`,
      }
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

  const conversation = await input.host.resolveConversation({
    ...(input.conversationID !== undefined ? { conversationID: input.conversationID } : {}),
    title: input.title ?? conversationTitle(message),
  })
  if ("error" in conversation) return { kind: "error", message: conversation.error }
  const conversationID = conversation.id

  // S-UNI2: the session id is created before the run, not after: the
  // stored handoff packet is named by it, and graded capture writes
  // its memory records against it.
  const sessionID = input.newSessionID()
  const container = containerForDirectory(directory)
  const store = createMemoryStore({ cwd: directory })
  const before = snapshotGitState(directory)
  const packet = await assembleRunHandoff({
    host: input.host,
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
  // starts in attended use. The host decides whether and how to
  // announce; an explicit pick was the user's own keystroke and the
  // CLI passes no callback for it.
  input.announce?.(resolved.name)

  const started = Date.now()
  const outcome = await runner({
    adapter: resolved.adapter,
    prompt: invocation.prompt,
    directory,
    signal: input.signal,
    ...(invocation.instructions ? { instructions: invocation.instructions } : {}),
  })
  const ended = Date.now()

  // The actor's process has finished: the run token's window closes
  // here, before Grist's own bookkeeping (grading, recording) runs.
  endRunToken(directory, mcpToken.record.id)

  if (outcome.status === "unavailable") {
    return { kind: "error", message: `Actor not available: ${outcome.error ?? "the driver CLI could not be started"}` }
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

  const status = outcome.status === "succeeded" ? "succeeded" : outcome.status === "interrupted" ? "interrupted" : "failed"
  const transfer: ActorSessionTransfer = {
    info: {
      id: sessionID,
      projectID: input.host.projectID,
      conversationID,
      metadata: {
        actor: resolved.name,
        actor_driver: resolved.adapter.driver,
        actor_tier: resolved.adapter.tier,
        actor_cost_class: resolved.adapter.cost_class,
        handoff_rendering: invocation.rendering,
        handoff_packet: packetPath,
        outcome_grade: grade,
        mcp_token_id: mcpToken.record.id,
        ...(input.gate ? { gate_source: input.gate.source, gate_reason: input.gate.reason } : {}),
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
      time: { created: started, updated: ended, idle: ended },
      title: input.title ?? conversationTitle(message),
      location: { directory: input.host.recordDirectory },
    },
    messages: [
      {
        id: input.newMessageID(),
        type: "user",
        text: message,
        time: { created: started },
      },
      {
        id: input.newMessageID(),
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
        time: { created: started, completed: ended },
      },
      {
        id: input.newMessageID(),
        type: "idle",
        outcome: status,
        time: { created: ended },
      },
    ],
  }
  return {
    kind: "completed",
    sessionID,
    conversationID,
    actor: resolved.name,
    driver: resolved.adapter.driver,
    status,
    grade,
    ...(outcome.text !== undefined ? { text: outcome.text } : {}),
    ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    ...(outcome.costUSD !== undefined ? { costUSD: outcome.costUSD } : {}),
    ...(outcome.externalSessionID ? { externalSessionID: outcome.externalSessionID } : {}),
    ...(input.gate ? { gate: input.gate } : {}),
    handoff: { rendering: invocation.rendering, packet: packetPath },
    mcpTokenID: mcpToken.record.id,
    transfer,
  }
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
  host: ActorRunHost
  directory: string
  conversationID: string
  goal: string
  message: string
  store: ReturnType<typeof createMemoryStore>
  container: string
  headSha?: string
}) {
  const view = await args.host.conversationView(args.conversationID).catch(() => undefined)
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

export function conversationTitle(message: string): string {
  const line = message.split("\n").find((part) => part.trim().length > 0)?.trim() ?? ""
  return line.length > 80 ? line.slice(0, 77) + "..." : line
}
