import type { EnvironmentCheckpoint } from "@opencode/client"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { currentLocation, envClient, reportError } from "./shared"

const handler = Effect.fn("cli.env.checkpoints")(function* (
  input: Runtime.Input<typeof Commands.commands.env.commands.checkpoints>,
) {
  const client = yield* envClient(input)
  const result = yield* Effect.tryPromise({
    try: (signal) => client.grist.environment.checkpoint.list({ ...currentLocation, name: input.name }, { signal }),
    catch: (cause) => cause,
  })
  const output =
    (input.format === "json" ? JSON.stringify(result.checkpoints, null, 2) : formatList(result.checkpoints, input.name)) +
    EOL
  process.stdout.write(output)
})

export default Runtime.handler(Commands.commands.env.commands.checkpoints, (input) =>
  handler(input).pipe(Effect.catch(reportError)),
)

function formatList(checkpoints: ReadonlyArray<EnvironmentCheckpoint>, name: string) {
  if (checkpoints.length === 0) return `No checkpoints for environment ${name}`
  return checkpoints
    .map((checkpoint) =>
      [
        checkpoint.id,
        new Date(checkpoint.time.created).toISOString(),
        checkpoint.commit ? checkpoint.commit.slice(0, 12) : "",
        checkpoint.checkpointCommit ? "commit" : "recorded",
        `${checkpoint.files.length} files`,
        checkpoint.sessionID ?? "",
        (checkpoint.message ?? "").replace(/[\r\n\t]+/g, " "),
      ].join("\t"),
    )
    .join(EOL)
}
