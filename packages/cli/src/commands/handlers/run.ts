import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { containerForDirectory, gateDisplayLine, getConversationPin, NATIVE_ACTOR, recordGateDecision } from "@grist-ai/logic"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import { UI } from "../../run/ui"

const CAPABILITY_TAG = /^[a-z][a-z0-9_.]*$/

/** Parse `--needs a,b` into validated, deduped capability tags. */
function parseNeeds(raw: string | undefined): { tags: string[] } | { error: string } {
  if (raw === undefined) return { tags: [] }
  const tags = [...new Set(raw.split(",").map((tag) => tag.trim()).filter((tag) => tag.length > 0))]
  const invalid = tags.filter((tag) => !CAPABILITY_TAG.test(tag))
  if (invalid.length > 0) return { error: `--needs: invalid capability tag ${invalid.join(", ")} (tags are lowercase words, digits, dots, underscores)` }
  return { tags }
}

/**
 * Show a gate decision before a native run starts: a dim line in
 * attended use, a `gate_decision` line in JSON output. (External
 * runs show theirs inside the actor spine, which owns their output.)
 */
function emitGateDisplay(format: "default" | "json", decision: { chosen: string; source: string; reason: string }): void {
  if (format === "json") {
    process.stdout.write(
      JSON.stringify({ type: "gate_decision", timestamp: Date.now(), chosen: decision.chosen, source: decision.source, reason: decision.reason }) + EOL,
    )
    return
  }
  UI.println(UI.Style.TEXT_DIM + gateDisplayLine(decision.chosen, decision.reason))
}

export default Runtime.handler(Commands.commands.run, (input) =>
  Effect.gen(function* () {
    const separator = process.argv.indexOf("--", 2)
    const message = [...input.message, ...(separator === -1 ? [] : process.argv.slice(separator + 1))]
    const server = yield* ServerConnection.resolve({
      server: Option.getOrUndefined(input.server),
      standalone: input.standalone,
    })
    const auto = input.auto || input.yolo || input.dangerouslySkipPermissions
    const directory = process.cwd()
    const joined = message.join(" ").trim()
    const conversation = Option.getOrUndefined(input.conversation)
    const title = Option.getOrUndefined(input.title)

    // S-UNI1: --actor runs the task with a registered external actor
    // (an agent definition with an adapter block) instead of the native
    // loop. External runs always start a fresh session — there is no
    // foreign session to continue or fork — so the combination is
    // refused rather than silently reinterpreted.
    const actor = Option.getOrUndefined(input.actor)
    if (actor !== undefined) {
      if (Option.isSome(input.session) || input.continue || input.fork || Option.isSome(input.attempts)) {
        process.stderr.write("--actor starts a fresh external session; it cannot be combined with --session, --continue, --fork, or --attempts." + EOL)
        process.exitCode = 1
        return
      }
      // S-UNI3: the explicit pick is a decision too, and it is
      // recorded like one — with the honest note that the gate did
      // not score it. The per-message override beats Auto and any
      // conversation pin by construction: it is handled first.
      recordGateDecision(directory, {
        source: "explicit",
        container: containerForDirectory(directory),
        ...(conversation ? { conversationID: conversation } : {}),
        request: joined.slice(0, 300),
        requiredCapabilities: [],
        chosen: actor,
        reason: "picked explicitly with --actor; the gate did not score",
        candidates: [],
      })
      const { runExternalActor } = yield* Effect.promise(() => import("../../run/actor"))
      yield* Effect.promise(() =>
        runExternalActor({
          server,
          actor,
          message,
          conversation,
          title,
          format: input.format,
          gate: { source: "explicit", reason: "picked explicitly with --actor" },
        }),
      )
      return
    }
    // S-ENV3: --attempts runs the task as parallel attempts in fresh
    // environments instead of a single run (see run/attempts.ts).
    const attempts = input.attempts
    if (Option.isSome(attempts)) {
      if (Option.isSome(input.session) || input.continue || input.fork) {
        process.stderr.write("--attempts starts fresh sessions; it cannot be combined with --session, --continue, or --fork." + EOL)
        process.exitCode = 1
        return
      }
      const { runAttemptsCommand } = yield* Effect.promise(() => import("../../run/attempts"))
      const code = yield* Effect.promise(() =>
        runAttemptsCommand({
          server,
          message,
          attempts: attempts.value,
          attemptKind: input.attemptKind,
          verify: Option.getOrUndefined(input.verify),
          checkpoint: Option.getOrUndefined(input.checkpoint),
          env: Option.getOrUndefined(input.env),
          agent: Option.getOrUndefined(input.agent),
          model: Option.getOrUndefined(input.model),
          format: input.format,
          auto,
          title: Option.getOrUndefined(input.title),
        }),
      )
      if (code !== 0) process.exitCode = code
      return
    }

    // S-UNI3, Gate v2 (§7): a plain fresh run is routed by the gate.
    // The gate engages only for the plain case — a new session, an
    // argv message, no file attachments, no environment target —
    // because the external spine runs in the working directory and
    // takes none of those; anything richer keeps exactly the native
    // behavior it has today. Resumed and forked sessions keep the
    // actor they already belong to.
    const fresh = !Option.isSome(input.session) && !input.continue && !input.fork
    if (fresh && input.file.length === 0 && Option.isNone(input.env) && joined.length > 0) {
      const needs = parseNeeds(Option.getOrUndefined(input.needs))
      if ("error" in needs) {
        process.stderr.write(needs.error + EOL)
        process.exitCode = 1
        return
      }
      const pin = conversation ? getConversationPin(directory, conversation) : undefined
      if (pin !== undefined && pin !== NATIVE_ACTOR) {
        // A pin is never overridden by the gate. A pin whose actor
        // has gone away fails loudly and names the way out, rather
        // than silently rerouting the conversation.
        const { resolveActor, actorRunner, runExternalActor } = yield* Effect.promise(() => import("../../run/actor"))
        const resolved = yield* Effect.promise(() => resolveActor(directory, pin))
        if (!resolved) {
          process.stderr.write(
            `Conversation ${conversation} is pinned to actor ${pin}, which is not registered (clear the pin: grist conversation pin ${conversation} --clear)` + EOL,
          )
          process.exitCode = 1
          return
        }
        if (!actorRunner(resolved.adapter)) {
          process.stderr.write(
            `Conversation ${conversation} is pinned to actor ${pin}, which uses driver ${resolved.adapter.driver}, which has no run adapter yet (clear the pin: grist conversation pin ${conversation} --clear)` + EOL,
          )
          process.exitCode = 1
          return
        }
        const reason = "pinned for this conversation"
        recordGateDecision(directory, {
          source: "pin",
          container: containerForDirectory(directory),
          ...(conversation ? { conversationID: conversation } : {}),
          request: joined.slice(0, 300),
          requiredCapabilities: needs.tags,
          chosen: pin,
          reason,
          candidates: [],
        })
        yield* Effect.promise(() =>
          runExternalActor({ server, actor: pin, message, conversation, title, format: input.format, gate: { source: "pin", reason } }),
        )
        return
      }
      if (pin === NATIVE_ACTOR && conversation) {
        const reason = "pinned to the native actor for this conversation"
        recordGateDecision(directory, {
          source: "pin",
          container: containerForDirectory(directory),
          conversationID: conversation,
          request: joined.slice(0, 300),
          requiredCapabilities: needs.tags,
          chosen: NATIVE_ACTOR,
          reason,
          candidates: [],
        })
        emitGateDisplay(input.format, { chosen: NATIVE_ACTOR, source: "pin", reason })
      } else {
        const { evaluateGate } = yield* Effect.promise(() => import("../../run/gate"))
        const evaluation = yield* Effect.promise(() =>
          evaluateGate({ directory, message: joined, requiredCapabilities: needs.tags, conversationID: conversation }),
        )
        if (evaluation) {
          if (evaluation.decision.chosen !== NATIVE_ACTOR) {
            const { runExternalActor } = yield* Effect.promise(() => import("../../run/actor"))
            yield* Effect.promise(() =>
              runExternalActor({
                server,
                actor: evaluation.decision.chosen,
                message,
                conversation,
                title,
                format: input.format,
                gate: { source: "auto", reason: evaluation.decision.reason },
              }),
            )
            return
          }
          emitGateDisplay(input.format, { chosen: NATIVE_ACTOR, source: "auto", reason: evaluation.decision.reason })
        }
      }
    }

    const { runNonInteractive } = yield* Effect.promise(() => import("../../run/run"))
    yield* Effect.promise(() =>
      runNonInteractive({
        server,
        message,
        continue: input.continue,
        session: Option.getOrUndefined(input.session),
        fork: input.fork,
        model: Option.getOrUndefined(input.model),
        agent: Option.getOrUndefined(input.agent),
        format: input.format,
        file: [...input.file],
        title: Option.getOrUndefined(input.title),
        env: Option.getOrUndefined(input.env),
        conversation: Option.getOrUndefined(input.conversation),
        thinking: input.thinking,
        auto,
      }),
    )
  }),
)
