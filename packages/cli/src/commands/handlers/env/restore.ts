import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { currentLocation, envClient, reportError } from "./shared"

const handler = Effect.fn("cli.env.restore")(function* (
  input: Runtime.Input<typeof Commands.commands.env.commands.restore>,
) {
  const client = yield* envClient(input)
  const result = yield* Effect.tryPromise({
    try: (signal) =>
      client.grist.environment.checkpoint.restore(
        { ...currentLocation, name: input.name, checkpointID: input.checkpoint, force: input.force },
        { signal },
      ),
    catch: (cause) => cause,
  })
  if (input.format === "json") {
    process.stdout.write(JSON.stringify(result, null, 2) + EOL)
    return
  }
  process.stdout.write(
    `Restored environment ${result.environmentName} to checkpoint ${result.checkpointID}` +
      (result.commit ? ` at ${result.commit.slice(0, 12)}` : "") +
      ` — verified ${result.filesChecked} files and ${result.stateFilesChecked} state file${result.stateFilesChecked === 1 ? "" : "s"} against the manifest` +
      EOL,
  )
  if (result.note) process.stdout.write(result.note + EOL)
})

export default Runtime.handler(Commands.commands.env.commands.restore, (input) =>
  handler(input).pipe(Effect.catch(reportError)),
)
