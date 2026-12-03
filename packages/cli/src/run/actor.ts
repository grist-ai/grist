import { Service } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Schema } from "effect"
import {
  executeActorRun,
  gateDisplayLine,
  type ActorSessionTransfer,
  type GateDecisionSource,
} from "@grist-ai/logic"
import { SessionTransfer } from "@opencode/schema/session-transfer"
import type { ServerConnection } from "../services/server-connection"
import { UI } from "./ui"
import { errorMessage } from "../util/error"

export { actorRunner, resolveActor } from "@grist-ai/logic"

/**
 * S-UNI1 — the CLI host of the external run spine: `grist run
 * --actor <name>`.
 *
 * The spine itself (resolution, team policy, handoff, grading, the
 * run-scoped MCP token, the settled transcript's shape) lives in
 * @grist-ai/logic's executeActorRun, shared with the server surface
 * (S-FAN0) so every client funnels through the same code. This host
 * supplies what is genuinely CLI-shaped: the server connection and
 * its generated client (conversation resolution and reading, the
 * session import over HTTP), SIGINT as the run's abort signal, the
 * gate announcement line, and the attended/JSON output formats.
 *
 * S-UNI3 — Gate v2: this host is also where Auto and pinned runs land
 * (see run/gate.ts and the run handler). How the actor came to run
 * rides in the input's `gate` field and is recorded the same additive
 * way (`gate_source`, `gate_reason` in session metadata, the `gate`
 * object in the JSON result).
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

export async function runExternalActor(input: ActorRunInput): Promise<void> {
  const directory = process.cwd()
  const message = input.message.join(" ").trim()
  const client = OpenCode.make({
    baseUrl: input.server.endpoint.url,
    headers: Service.headers(input.server.endpoint),
    fetch: ((request: RequestInfo | URL, init?: RequestInit) =>
      fetch(request, { ...init, timeout: false } as BunFetchRequestInit)) as typeof fetch,
  })
  const location = await client.location.get({ location: { directory } })

  // Cancel is the adapter's: interrupting this process SIGTERMs the
  // child (the logic runner owns that), and the interrupted outcome
  // is still recorded, like a native interrupted run.
  const controller = new AbortController()
  const onInterrupt = () => controller.abort()
  process.on("SIGINT", onInterrupt)
  const result = await executeActorRun({
    directory,
    actor: input.actor,
    message,
    ...(input.conversation !== undefined ? { conversationID: input.conversation } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.gate ? { gate: input.gate } : {}),
    signal: controller.signal,
    newSessionID: () => Session.ID.create(),
    newMessageID: () => SessionMessage.ID.create(),
    // Gate v2 (§7): an Auto or pinned pick is shown before the run
    // starts in attended use. An explicit --actor pick was the user's
    // own keystroke; it needs no announcement and gets none.
    ...(input.gate && input.gate.source !== "explicit" && input.format === "default"
      ? {
          announce: (actorName: string) =>
            UI.println(UI.Style.TEXT_DIM + gateDisplayLine(actorName, input.gate!.reason)),
        }
      : {}),
    host: {
      projectID: location.project.id,
      recordDirectory: location.directory,
      resolveConversation: async ({ conversationID, title }) => {
        const at = { location: { directory } }
        if (conversationID !== undefined) {
          const list = await client.grist.conversation.list(at)
          const found = list.conversations.find((conversation) => conversation.id === conversationID)
          if (!found) return { error: `Conversation not found: ${conversationID} (see: grist conversation list)` }
          return { id: found.id, title: found.title }
        }
        const created = await client.grist.conversation.create({ ...at, title })
        return { id: created.id, title: created.title }
      },
      conversationView: async (conversationID) => {
        const view = await client.grist.conversation.show({ location: { directory }, id: conversationID })
        return { stream: view.stream, memory: view.memory }
      },
    },
  }).finally(() => process.off("SIGINT", onInterrupt))

  if (result.kind === "error") return fail(input, result.message)

  const recorded = await recordSession(input, result.transfer)
  if (!recorded) return

  if (input.format === "json") {
    process.stdout.write(
      JSON.stringify({
        type: "actor_result",
        timestamp: result.transfer.info.time.updated,
        sessionID: result.sessionID,
        conversationID: result.conversationID,
        actor: result.actor,
        driver: result.driver,
        status: result.status,
        grade: result.grade,
        ...(result.gate
          ? { gate: { source: result.gate.source, chosen: result.actor, reason: result.gate.reason } }
          : {}),
        handoff: result.handoff,
        mcp_token_id: result.mcpTokenID,
        ...(result.text !== undefined ? { text: result.text } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(result.externalSessionID ? { externalSessionID: result.externalSessionID } : {}),
        ...(result.costUSD !== undefined ? { costUSD: result.costUSD } : {}),
      }) + "\n",
    )
  } else {
    if (result.text) UI.println(result.text)
    UI.println(
      UI.Style.TEXT_DIM + `actor ${result.actor} (${result.driver}) · session ${result.sessionID} · grade ${result.grade}`,
    )
    // A failed or interrupted run owes the user its reason in the
    // terminal, not just a grade: the spine carries it, and until
    // now this host dropped it, so a broken actor looked identical
    // to a run whose work was merely rejected by the check.
    if (result.status !== "succeeded" && result.error) UI.error(result.error)
  }
  if (result.status === "failed") process.exitCode = 1
  if (result.status === "interrupted") process.exitCode = 130
}

/**
 * Record the completed exchange as a session via session import: a
 * user message, the actor's assistant message, and the idle marker
 * carrying the outcome — the same settled transcript shape a native
 * run leaves, so the thread model and the posted stream project it
 * unchanged. The spine built the transfer; this host decodes it
 * through the transfer schema (branding the plain ids and validating
 * the whole transcript, exactly as the session import command does)
 * and posts it to the server's import endpoint.
 */
async function recordSession(input: ActorRunInput, transfer: ActorSessionTransfer): Promise<boolean> {
  const data = await Schema.decodeUnknownPromise(SessionTransfer.Data)(transfer).catch((error: unknown) => {
    fail(input, `Could not record the actor run as a session: ${errorMessage(error)}`)
    return undefined
  })
  if (!data) return false
  const encoded = Schema.encodeSync(SessionTransfer.Data)(data)
  const response = await fetch(new URL("/api/experimental/session/import", input.server.endpoint.url), {
    method: "POST",
    headers: { ...Service.headers(input.server.endpoint), "content-type": "application/json" },
    body: JSON.stringify({ ...encoded, location: { directory: transfer.info.location.directory } }),
  }).catch((error: unknown) => {
    fail(input, `Could not record the actor run as a session: ${errorMessage(error)}`)
    return undefined
  })
  if (!response) return false
  if (!response.ok) {
    fail(input, `Could not record the actor run as a session: the server answered ${response.status} ${response.statusText}`)
    return false
  }
  return true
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
