import { Service } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Schema } from "effect"
import fs from "node:fs"
import path from "node:path"
import {
  agentAdapterFromFrontmatter,
  loadTeamSyncState,
  parseAgentAdapter,
  parseObjectFrontmatter,
  runClaudeActor,
  runCodexActor,
  teamGlobalObjectsRoot,
  teamObjectsRoot,
  type ActorRun,
  type AgentAdapter,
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
 * the logic adapter for its driver (claude_code and codex have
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
 */

export type ActorRunInput = {
  server: ServerConnection.Resolved
  actor: string
  message: string[]
  conversation?: string
  title?: string
  format: "default" | "json"
}

type ResolvedActor = {
  name: string
  adapter: AgentAdapter
  /** The registered system prompt (the definition's body), when the resolution path carries one. */
  prompt?: string
}

/**
 * The runner for a registered adapter's driver, or undefined when
 * the driver is admitted but has no runner yet. claude_code and
 * codex run; every other driver refuses by name at the call site
 * rather than falling through to a runner that speaks the wrong
 * protocol.
 */
export function actorRunner(
  adapter: AgentAdapter,
): ((input: { adapter: AgentAdapter; prompt: string; directory: string; signal?: AbortSignal }) => Promise<ActorRun>) | undefined {
  if (adapter.driver === "claude_code") return runClaudeActor
  if (adapter.driver === "codex") return runCodexActor
  return undefined
}

export async function runExternalActor(input: ActorRunInput): Promise<void> {
  const directory = process.cwd()
  const message = input.message.join(" ").trim()
  if (!message) return fail(input, "You must provide a message")
  const resolved = await resolveActor(directory, input.actor)
  if (!resolved) {
    return fail(
      input,
      `Actor not registered: ${input.actor} (see: grist actors list) — publish an agent definition with an adapter block first: grist team-objects publish <file> --kind agent_definition`,
    )
  }
  const runner = actorRunner(resolved.adapter)
  if (!runner) {
    return fail(
      input,
      `Actor ${input.actor} uses driver ${resolved.adapter.driver}, which has no run adapter yet: claude_code and codex run so far (grist actors detect shows what is installed)`,
    )
  }

  const client = OpenCode.make({
    baseUrl: input.server.endpoint.url,
    headers: Service.headers(input.server.endpoint),
    fetch: ((request: RequestInfo | URL, init?: RequestInit) =>
      fetch(request, { ...init, timeout: false } as BunFetchRequestInit)) as typeof fetch,
  })
  const location = await client.location.get({ location: { directory } })
  const conversationID = await resolveConversation(client, input, message, directory)
  if (!conversationID) return

  const controller = new AbortController()
  const onInterrupt = () => controller.abort()
  process.on("SIGINT", onInterrupt)
  const started = Date.now()
  const outcome = await runner({
    adapter: resolved.adapter,
    prompt: resolved.prompt ? `${resolved.prompt}\n\n${message}` : message,
    directory,
    signal: controller.signal,
  }).finally(() => process.off("SIGINT", onInterrupt))
  const ended = Date.now()

  if (outcome.status === "unavailable") {
    return fail(input, `Actor not available: ${outcome.error ?? "the driver CLI could not be started"}`)
  }

  const sessionID = await recordSession(input, {
    projectID: location.project.id,
    directory: location.directory,
    conversationID,
    resolved,
    message,
    outcome,
    started,
    ended,
  })
  if (!sessionID) return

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
        text: outcome.text,
        ...(outcome.externalSessionID ? { externalSessionID: outcome.externalSessionID } : {}),
        ...(outcome.costUSD !== undefined ? { costUSD: outcome.costUSD } : {}),
      }) + "\n",
    )
  } else {
    if (outcome.text) UI.println(outcome.text)
    UI.println(UI.Style.TEXT_DIM + `actor ${resolved.name} (${resolved.adapter.driver}) · session ${sessionID}`)
  }
  if (outcome.status === "failed") process.exitCode = 1
  if (outcome.status === "interrupted") process.exitCode = 130
}

/**
 * Resolve a registered actor by definition name: the local journal's
 * queued definitions first (authored here, not yet pushed), then the
 * materialized mirror files in container-then-global precedence — the
 * same precedence the harness's own definition loaders use.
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
  return undefined
}

/**
 * The conversation an external run posts into, mirroring the native
 * run's target rules: an explicit `--conversation` joins (validated
 * against the project's list, failing before anything spawns); absent,
 * a new conversation is created titled from the title flag or the
 * message's first line.
 */
async function resolveConversation(
  client: ReturnType<typeof OpenCode.make>,
  input: ActorRunInput,
  message: string,
  directory: string,
): Promise<string | undefined> {
  const location = { location: { directory } }
  if (input.conversation !== undefined) {
    const list = await client.grist.conversation.list(location)
    const found = list.conversations.find((conversation) => conversation.id === input.conversation)
    if (!found) {
      fail(input, `Conversation not found: ${input.conversation} (see: grist conversation list)`)
      return undefined
    }
    return found.id
  }
  const created = await client.grist.conversation.create({
    ...location,
    title: input.title ?? conversationTitle(message),
  })
  return created.id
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
    projectID: string
    directory: string
    conversationID: string
    resolved: ResolvedActor
    message: string
    outcome: ActorRun
    started: number
    ended: number
  },
): Promise<string | undefined> {
  const { resolved, outcome } = args
  const status = outcome.status === "succeeded" ? "succeeded" : outcome.status === "interrupted" ? "interrupted" : "failed"
  const sessionID = Session.ID.create()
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
