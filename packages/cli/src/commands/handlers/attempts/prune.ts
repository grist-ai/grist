import { Effect } from "effect"
import { EOL } from "node:os"
import { pruneAttemptGroups } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { reportError } from "../env/shared"

/**
 * `grist attempts prune` (S-ENV4, D-AVR4): close every retained
 * attempt group in this checkout — settle distillation on the winner
 * (or the adopted attempt), delete the kept alsoVerified branches,
 * and drop the group records. Purely local file and git work.
 */
const handler = Effect.fn("cli.attempts.prune")(function* (
  input: Runtime.Input<typeof Commands.commands.attempts.commands.prune>,
) {
  void input
  const cwd = process.cwd()
  const results = yield* Effect.tryPromise({
    try: () => pruneAttemptGroups({ targetDirectory: cwd, repoDirectory: cwd }),
    catch: (cause) => cause,
  })
  if (results.length === 0) {
    process.stdout.write("No retained attempt groups in this checkout." + EOL)
    return
  }
  for (const result of results) {
    const adopted = result.record.adoptedIndex ?? result.record.winnerIndex
    if (result.stranded) {
      process.stdout.write(
        `Group ${result.record.groupID}: distillation is stranded (no memory store in this checkout); the group was left open and nothing was deleted.` +
          EOL,
      )
      continue
    }
    const lines = [
      `Group ${result.record.groupID}: distilled attempt ${adopted} (${result.promotion.promoted.length} record${result.promotion.promoted.length === 1 ? "" : "s"} promoted).`,
    ]
    if (result.deletedBranches.length > 0) lines.push(`Deleted kept branches: ${result.deletedBranches.join(", ")}.`)
    if (result.failedBranches.length > 0) {
      lines.push(`Could not delete: ${result.failedBranches.join(", ")} (checked out elsewhere?).`)
    }
    process.stdout.write(lines.join(" ") + EOL)
  }
})

export default Runtime.handler(Commands.commands.attempts.commands.prune, (input) =>
  handler(input).pipe(Effect.catch(reportError)),
)
