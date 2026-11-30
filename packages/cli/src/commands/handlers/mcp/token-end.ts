import { EOL } from "node:os"
import { Effect } from "effect"
import { endGatewayRunToken, endRunToken, INVITE_REQUIRED_MESSAGE, loadInviteConfig } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/**
 * `grist mcp token end <id>` — end a run-scoped token now: run end
 * or revocation. The token is dead from this moment even inside its
 * TTL, and the end is written to the MCP audit trail against the run.
 * With --gateway, the token lives at the team endpoint and the end
 * lands there (S-MCPG4).
 */
export default Runtime.handler(Commands.commands.mcp.commands.token.commands.end, (input) =>
  Effect.promise(async () => {
    if (input.gateway) {
      const config = loadInviteConfig()
      if (!config) {
        process.stderr.write(INVITE_REQUIRED_MESSAGE + EOL)
        process.exitCode = 1
        return
      }
      try {
        const result = await endGatewayRunToken(config, input.id)
        if (!result.ended) {
          process.stderr.write(`No live gateway run token with id ${input.id} (see: grist mcp token list --gateway)` + EOL)
          process.exitCode = 1
          return
        }
        process.stdout.write(
          (input.format === "json"
            ? JSON.stringify({ id: input.id, ended: true })
            : `Ended gateway run token ${input.id}`) + EOL,
        )
      } catch (error) {
        process.stderr.write((error instanceof Error ? error.message : String(error)) + EOL)
        process.exitCode = 1
      }
      return
    }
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
