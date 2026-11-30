import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { containerForDirectory, MCP_TOOL_NAMES, mintRunToken } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/**
 * `grist mcp token mint` — mint a run-scoped token for an MCP caller
 * the user is about to run (spec §4.4, S-MCPG2): an external agent
 * with no adapter, a hosted agent, a brokered run. The token is
 * printed exactly once, here; only its hash is stored. Hand it to
 * the agent's MCP configuration as the endpoint credential:
 * `Authorization: Bearer <token>` on the HTTP endpoint, or the
 * GRIST_MCP_TOKEN environment variable for a stdio endpoint the
 * agent spawns.
 */
export default Runtime.handler(Commands.commands.mcp.commands.token.commands.mint, (input) =>
  Effect.promise(async () => {
    const cwd = process.cwd()
    const toolsRaw = Option.getOrUndefined(input.tools)
    const tools = toolsRaw
      ? toolsRaw.split(",").map((name) => name.trim()).filter((name) => name.length > 0)
      : undefined
    if (tools) {
      // A scope may name the gateway tools, and brokered upstream
      // tools by their namespaced names (<server>__<tool>, S-MCPG3):
      // naming one is how a run is granted a brokered tool beyond
      // the read class its default scope already covers.
      const brokeredName = /^[a-z0-9][a-z0-9_-]*__[A-Za-z0-9][A-Za-z0-9._-]*$/
      const unknown = tools.filter(
        (name) => !(MCP_TOOL_NAMES as readonly string[]).includes(name) && !brokeredName.test(name),
      )
      if (unknown.length > 0) {
        process.stderr.write(
          `Unknown tool name: ${unknown.join(", ")} (the gateway tools are: ${MCP_TOOL_NAMES.join(", ")}; brokered upstream tools are named <server>__<tool>)` +
            EOL,
        )
        process.exitCode = 1
        return
      }
    }
    const ttlMinutes = Option.getOrUndefined(input.ttl)
    const { token, record } = mintRunToken(cwd, {
      scope: {
        container: Option.getOrUndefined(input.container) ?? containerForDirectory(cwd),
        conversationID: Option.getOrUndefined(input.conversation),
        sessionID: Option.getOrUndefined(input.session),
        actor: Option.getOrUndefined(input.actor),
        ...(tools ? { tools } : {}),
      },
      ...(ttlMinutes !== undefined ? { ttlMs: ttlMinutes * 60_000 } : {}),
    })
    if (input.format === "json") {
      process.stdout.write(
        JSON.stringify({
          token,
          id: record.id,
          container: record.scope.container,
          conversation: record.scope.conversationID ?? null,
          session: record.scope.sessionID ?? null,
          actor: record.scope.actor ?? null,
          tools: record.scope.tools,
          expires_at: record.expiresAt,
        }) + EOL,
      )
      return
    }
    process.stdout.write(
      `Run token (shown once, only its hash is stored):` + EOL + token + EOL + EOL,
    )
    process.stdout.write(
      `id ${record.id} · container ${record.scope.container} · tools ${record.scope.tools.join(", ")} · expires ${new Date(record.expiresAt).toISOString()}` +
        EOL +
        `Give it to the agent as the MCP endpoint credential (Authorization: Bearer <token>, or GRIST_MCP_TOKEN for stdio). End it with: grist mcp token end ${record.id}` +
        EOL,
    )
  }),
)
