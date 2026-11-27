import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { currentLocation, envClient, reportError } from "./shared"

const handler = Effect.fn("cli.env.checkpoint")(function* (
  input: Runtime.Input<typeof Commands.commands.env.commands.checkpoint>,
) {
  const client = yield* envClient(input)
  const created = yield* Effect.tryPromise({
    try: (signal) =>
      client.grist.environment.checkpoint.create(
        {
          ...currentLocation,
          name: input.name,
          message: Option.getOrUndefined(input.message),
          sessionID: Option.getOrUndefined(input.session) ?? process.env.OPENCODE_SESSION_ID,
        },
        { signal },
      ),
    catch: (cause) => cause,
  })
  if (input.format === "json") {
    process.stdout.write(JSON.stringify(created, null, 2) + EOL)
    return
  }
  process.stdout.write(
    `Checkpoint ${created.id} for environment ${created.environmentName}` +
      (created.commit ? ` at ${created.commit.slice(0, 12)}` : "") +
      (created.checkpointCommit ? " (new checkpoint commit)" : " (no new commit)") +
      `: ${created.files.length} files, ${created.stateFiles.length} state file${created.stateFiles.length === 1 ? "" : "s"}` +
      EOL,
  )
})

export default Runtime.handler(Commands.commands.env.commands.checkpoint, (input) =>
  handler(input).pipe(Effect.catch(reportError)),
)
