import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { clearConversationPin, getConversationPin, NATIVE_ACTOR, setConversationPin } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { resolveActor } from "../../../run/actor"
import { conversationClient, currentLocation, reportError } from "./shared"

/**
 * `grist conversation pin <id>` — Gate v2's conversation pin (UNI
 * spec §§7, 8): show the pin with no flags, set it with
 * `--actor <name>` (or `--actor native` for the native loop), clear
 * it with `--clear`. The pin lives with the project
 * (`.grist/conversation-pins.json`): conversations are local-only
 * (D12), so their pins are local state too. Setting a pin validates
 * that the conversation exists and, for an external actor, that the
 * name is registered, so a pin can never point at nothing silently;
 * if a pinned actor is later unregistered, Auto runs in the
 * conversation fail loudly and name the pin rather than rerouting.
 */
const handler = Effect.fn("cli.conversation.pin")(function* (
  input: Runtime.Input<typeof Commands.commands.conversation.commands.pin>,
) {
  const client = yield* conversationClient(input)
  const list = yield* Effect.tryPromise({
    try: (signal) => client.grist.conversation.list(currentLocation, { signal }),
    catch: (cause) => cause,
  })
  if (!list.conversations.some((conversation) => conversation.id === input.id)) {
    throw new Error(`Conversation not found: ${input.id} (see: grist conversation list)`)
  }
  const cwd = process.cwd()
  const actor = Option.getOrUndefined(input.actor)
  let action: "pinned" | "cleared" | "shown"
  let pinnedActor: string | undefined
  if (input.clear) {
    const previous = clearConversationPin(cwd, input.id)
    action = "cleared"
    pinnedActor = undefined
    if (input.format === "json") {
      process.stdout.write(JSON.stringify({ conversation: input.id, pinnedActor: null, action, was: previous ?? null }) + EOL)
      return
    }
    process.stdout.write(
      (previous
        ? `Conversation ${input.id} pin cleared (was pinned to ${previous})`
        : `Conversation ${input.id} is not pinned`) + EOL,
    )
    return
  }
  if (actor !== undefined) {
    if (actor !== NATIVE_ACTOR) {
      const resolved = yield* Effect.promise(() => resolveActor(cwd, actor))
      if (!resolved) {
        throw new Error(`Actor not registered: ${actor} (see: grist actors list)`)
      }
    }
    setConversationPin(cwd, input.id, actor)
    action = "pinned"
    pinnedActor = actor
  } else {
    action = "shown"
    pinnedActor = getConversationPin(cwd, input.id)
  }
  if (input.format === "json") {
    process.stdout.write(JSON.stringify({ conversation: input.id, pinnedActor: pinnedActor ?? null, action }) + EOL)
    return
  }
  process.stdout.write(
    (pinnedActor
      ? `Conversation ${input.id} is pinned to ${pinnedActor === NATIVE_ACTOR ? "the native actor" : `actor ${pinnedActor}`}`
      : `Conversation ${input.id} is not pinned (Gate v2 Auto decides)`) + EOL,
  )
})

export default Runtime.handler(Commands.commands.conversation.commands.pin, (input) =>
  handler(input).pipe(Effect.catch(reportError)),
)
