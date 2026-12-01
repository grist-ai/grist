import { Effect } from "effect"
import { EOL } from "node:os"
import { closeAttemptGroupsForEnvironment } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { currentLocation, envClient, reportError } from "./shared"

const handler = Effect.fn("cli.env.remove")(function* (
  input: Runtime.Input<typeof Commands.commands.env.commands.remove>,
) {
  const client = yield* envClient(input)
  yield* Effect.tryPromise({
    try: (signal) =>
      client.grist.environment.remove({ ...currentLocation, name: input.name, force: input.force }, { signal }),
    catch: (cause) => cause,
  })
  process.stdout.write(`Removed environment ${input.name}` + EOL)
  // S-ENV4 (D-AVR4): when the removed environment was an attempts
  // group's winner, the group's kept alsoVerified branches end with
  // it and its deferred distillation settles on the winner (or the
  // adopted attempt). Best-effort local work — the environment is
  // already removed, so a failure here is reported, never fatal.
  const closed = yield* Effect.promise(() =>
    closeAttemptGroupsForEnvironment({
      targetDirectory: process.cwd(),
      repoDirectory: process.cwd(),
      environmentName: input.name,
    }).catch(() => []),
  )
  for (const result of closed) {
    if (result.stranded) {
      process.stdout.write(
        `Attempt group ${result.record.groupID}: distillation could not settle (no memory store in this checkout); the group was left open — see \`grist attempts prune\`.` +
          EOL,
      )
      continue
    }
    const adopted = result.record.adoptedIndex ?? result.record.winnerIndex
    const lines = [
      `Attempt group ${result.record.groupID} closed with its winner's environment: distilled attempt ${adopted} (${result.promotion.promoted.length} record${result.promotion.promoted.length === 1 ? "" : "s"} promoted).`,
    ]
    if (result.deletedBranches.length > 0) lines.push(`Deleted kept branches: ${result.deletedBranches.join(", ")}.`)
    if (result.failedBranches.length > 0) lines.push(`Could not delete: ${result.failedBranches.join(", ")}.`)
    process.stdout.write(lines.join(" ") + EOL)
  }
})

export default Runtime.handler(Commands.commands.env.commands.remove, (input) =>
  handler(input).pipe(Effect.catch(reportError)),
)
