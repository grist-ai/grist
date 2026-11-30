import type { GristConversationView } from "@opencode/client"
import { Effect } from "effect"
import { EOL } from "node:os"
import { getConversationPin } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { conversationClient, currentLocation, reportError } from "./shared"

const handler = Effect.fn("cli.conversation.show")(function* (
  input: Runtime.Input<typeof Commands.commands.conversation.commands.show>,
) {
  const client = yield* conversationClient(input)
  const view = yield* Effect.tryPromise({
    try: (signal) => client.grist.conversation.show({ ...currentLocation, id: input.id }, { signal }),
    catch: (cause) => cause,
  })
  // The conversation's Gate v2 actor pin is local project state
  // (S-UNI3); it is shown alongside the server's view when one is set.
  const pinnedActor = getConversationPin(process.cwd(), input.id)
  const output =
    (input.format === "json"
      ? JSON.stringify(pinnedActor ? { ...view, pinnedActor } : view, null, 2)
      : formatView(view, pinnedActor)) + EOL
  process.stdout.write(output)
})

export default Runtime.handler(Commands.commands.conversation.commands.show, (input) =>
  handler(input).pipe(Effect.catch(reportError)),
)

function formatView(view: GristConversationView, pinnedActor?: string) {
  const lines = [
    `${view.conversation.id}\t${view.conversation.status}\t${view.conversation.title.replace(/[\r\n\t]/g, " ")}`,
    ...(pinnedActor ? [`Pinned actor:\t${pinnedActor}`] : []),
    "",
    "Sessions:",
    ...(view.conversation.sessionIDs.length === 0
      ? ["  (none)"]
      : view.conversation.sessionIDs.map((sessionID) => `  ${sessionID}`)),
    "",
    "Posted stream:",
    ...(view.stream.length === 0 ? ["  (empty)"] : view.stream.map((item) => `  ${formatItem(item)}`)),
    "",
    "Memory:",
    ...(view.memory.length === 0
      ? ["  (none)"]
      : view.memory.map((record) => `  [${record.outcome}] ${record.content.replace(/[\r\n]+/g, " ")}`)),
  ]
  return lines.join(EOL)
}

function formatItem(item: GristConversationView["stream"][number]): string {
  // Actor attribution (S-UNI1): items from an external run name their
  // actor; native items carry none and render exactly as before.
  const actor = item.actor ? ` (actor ${item.actor})` : ""
  switch (item.kind) {
    case "user":
      return `user${actor}: ${item.text ?? ""}`
    case "message":
      return `assistant${actor}: ${item.text ?? ""}`
    case "outcome":
      // Outcome grade (S-UNI2): an external run's outcome names its
      // §4.4 trust grade; native outcomes carry none and render
      // exactly as before.
      return `outcome${actor}: ${item.status ?? ""}${item.grade ? ` · ${item.grade}` : ""}`
    case "question":
      return `question${actor}: ${item.reason ?? "approval requested"}`
    case "files":
      return `files${actor}: ${(item.files ?? []).join(", ")}`
    case "lifecycle":
      return `lifecycle${actor}: ${item.event ?? ""}`
  }
}
