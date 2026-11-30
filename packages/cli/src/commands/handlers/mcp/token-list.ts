import { EOL } from "node:os"
import { Effect } from "effect"
import {
  INVITE_REQUIRED_MESSAGE,
  listGatewayRunTokens,
  listRunTokens,
  loadInviteConfig,
  runTokenState,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/**
 * `grist mcp token list` — this repository's run-scoped tokens:
 * scope, expiry, and liveness. Records carry hashes, never token
 * values, so listing is safe any time. With --gateway, the team
 * endpoint's tokens instead (the caller's own; team owner/admins
 * see the team's), read over the gateway API.
 */
export default Runtime.handler(Commands.commands.mcp.commands.token.commands.list, (input) =>
  Effect.promise(async () => {
    if (input.gateway) {
      const config = loadInviteConfig()
      if (!config) {
        process.stderr.write(INVITE_REQUIRED_MESSAGE + EOL)
        process.exitCode = 1
        return
      }
      try {
        const tokens = await listGatewayRunTokens(config)
        if (input.format === "json") {
          process.stdout.write(JSON.stringify(tokens, null, 2) + EOL)
          return
        }
        if (tokens.length === 0) {
          process.stdout.write("No run tokens at the team endpoint. Mint one: grist mcp token mint --gateway" + EOL)
          return
        }
        for (const token of tokens) {
          const scope = [
            `container ${token.container}`,
            token.conversation_id ? `conversation ${token.conversation_id}` : undefined,
            token.session_id ? `run ${token.session_id}` : undefined,
            token.actor ? `actor ${token.actor}` : undefined,
          ]
            .filter(Boolean)
            .join(" · ")
          process.stdout.write(
            `${token.id} · ${token.state} · ${scope} · tools ${token.tools.join(",")} · expires ${new Date(token.expires_at).toISOString()}` +
              EOL,
          )
        }
      } catch (error) {
        process.stderr.write((error instanceof Error ? error.message : String(error)) + EOL)
        process.exitCode = 1
      }
      return
    }
    const tokens = listRunTokens(process.cwd())
    if (input.format === "json") {
      process.stdout.write(
        JSON.stringify(
          tokens.map((record) => ({
            id: record.id,
            container: record.scope.container,
            conversation: record.scope.conversationID ?? null,
            session: record.scope.sessionID ?? null,
            actor: record.scope.actor ?? null,
            tools: record.scope.tools,
            created_at: record.createdAt,
            expires_at: record.expiresAt,
            ended_at: record.endedAt ?? null,
            state: runTokenState(record),
          })),
          null,
          2,
        ) + EOL,
      )
      return
    }
    if (tokens.length === 0) {
      process.stdout.write("No run tokens for this repository. Mint one: grist mcp token mint" + EOL)
      return
    }
    for (const record of tokens) {
      const scope = [
        `container ${record.scope.container}`,
        record.scope.conversationID ? `conversation ${record.scope.conversationID}` : undefined,
        record.scope.sessionID ? `run ${record.scope.sessionID}` : undefined,
        record.scope.actor ? `actor ${record.scope.actor}` : undefined,
      ]
        .filter(Boolean)
        .join(" · ")
      process.stdout.write(
        `${record.id} · ${runTokenState(record)} · ${scope} · tools ${record.scope.tools.join(",")} · expires ${new Date(record.expiresAt).toISOString()}` +
          EOL,
      )
    }
  }),
)
