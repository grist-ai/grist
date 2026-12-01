import { Effect } from "effect"
import { EOL } from "node:os"
import { adoptAttemptGroup } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { reportError } from "../env/shared"

/**
 * `grist attempts adopt <group> <index>` (S-ENV4, D-AVR5): settle the
 * group's deferred distillation on the chosen passing attempt. Purely
 * local — the group record and the memory store both live in this
 * checkout's `.grist` state, so no server is involved.
 */
const handler = Effect.fn("cli.attempts.adopt")(function* (
  input: Runtime.Input<typeof Commands.commands.attempts.commands.adopt>,
) {
  const index = Number(input.index)
  if (!Number.isInteger(index) || index < 1) {
    return yield* Effect.fail(new Error(`Attempt index must be a positive whole number (got "${input.index}").`))
  }
  const cwd = process.cwd()
  const result = yield* Effect.tryPromise({
    try: () => adoptAttemptGroup({ targetDirectory: cwd, groupID: input.group, index }),
    catch: (cause) => cause,
  })
  if (result.stranded) {
    process.stdout.write(
      `Attempt ${index} of group ${input.group} is the adopted attempt, but this checkout has no memory store to promote its capture into — nothing was promoted or discarded, and adoption can be retried.` +
        EOL,
    )
    return
  }
  const passer = result.record.passers.find((candidate) => candidate.index === index)
  process.stdout.write(
    `Adopted attempt ${index} of group ${input.group}: ${result.promotion.promoted.length} verified record${result.promotion.promoted.length === 1 ? "" : "s"} distilled into memory from its retained capture; every other passing attempt's capture was discarded.` +
      EOL,
  )
  if (passer?.branch) {
    process.stdout.write(`Adopting its code is still manual:  git merge ${passer.branch}` + EOL)
  }
})

export default Runtime.handler(Commands.commands.attempts.commands.adopt, (input) =>
  handler(input).pipe(Effect.catch(reportError)),
)
