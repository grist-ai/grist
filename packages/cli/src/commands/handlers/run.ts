import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"

export default Runtime.handler(Commands.commands.run, (input) =>
  Effect.gen(function* () {
    const separator = process.argv.indexOf("--", 2)
    const message = [...input.message, ...(separator === -1 ? [] : process.argv.slice(separator + 1))]
    const server = yield* ServerConnection.resolve({
      server: Option.getOrUndefined(input.server),
      standalone: input.standalone,
    })
    const auto = input.auto || input.yolo || input.dangerouslySkipPermissions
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
