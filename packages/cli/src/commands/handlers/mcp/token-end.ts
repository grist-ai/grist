import { EOL } from "node:os"
import { Effect } from "effect"
import { endRunToken } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/**
 * `grist mcp token end <id>` — end a run-scoped token now: run end
 * or revocation. The token is dead from this moment even inside its
 * TTL, and the end is written to the MCP audit trail against the run.
 */
export default Runtime.handler(Commands.commands.mcp.commands.token.commands.end, (input) =>
  Effect.promise(async () => {
    const ended = endRunToken(process.cwd(), input.id)
    if (!ended) {
      process.stderr.write(`No live run token with id ${input.id} (see: grist mcp token list)` + EOL)
      process.exitCode = 1
      return
    }
    process.stdout.write(
      (input.format === "json" ? JSON.stringify({ id: input.id, ended: true }) : `Ended run token ${input.id}`) + EOL,
    )
  }),
)
