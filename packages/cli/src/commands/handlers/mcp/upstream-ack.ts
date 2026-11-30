import { EOL } from "node:os"
import { Effect, Option } from "effect"
import {
  acknowledgeToolDescription,
  containerForDirectory,
  hashMcpArgs,
  recordMcpAudit,
  reportMcpUpstreamStatus,
  summarizeMcpArgs,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/**
 * `grist mcp upstream ack <server> <tool>` — acknowledge one
 * upstream tool's changed description (S-MCPG3, MCP spec §4.5): the
 * description the endpoint last saw becomes the baseline and the
 * tool's calls resume. This is a human's explicit act, so it is
 * recorded in the MCP audit trail and reported to the gateway,
 * whose copy is what the dashboard renders.
 */
export default Runtime.handler(Commands.commands.mcp.commands.upstream.commands.ack, (input) =>
  Effect.promise(async () => {
    const cwd = process.cwd()
    const container = Option.getOrUndefined(input.container) ?? containerForDirectory(cwd)
    const entry = acknowledgeToolDescription(cwd, { container, name: input.server, tool: input.tool })
    if (!entry) {
      process.exitCode = 1
      process.stdout.write(
        (input.format === "json"
          ? JSON.stringify({ error: `no changed description recorded for ${input.server}/${input.tool} in container ${container}` })
          : `Nothing to acknowledge: no changed description is recorded for ${input.server}/${input.tool} in container ${container}. See: grist mcp upstream list`) + EOL,
      )
      return
    }
    const now = Date.now()
    recordMcpAudit(cwd, {
      caller: "local",
      container,
      tool: "upstream.description_acknowledged",
      server: input.server,
      effects_class: "write_local",
      args_hash: hashMcpArgs({ server: input.server, tool: input.tool }),
      args_summary: summarizeMcpArgs({ server: input.server, tool: input.tool }),
      status: "ok",
      duration_ms: 0,
      at: now,
    })
    await reportMcpUpstreamStatus(cwd, entry).catch(() => false)
    if (input.format === "json") {
      process.stdout.write(
        JSON.stringify({ server: input.server, tool: input.tool, container, status: "current" }, null, 2) + EOL,
      )
      return
    }
    process.stdout.write(
      `Acknowledged: ${input.server}/${input.tool} now baselines at the seen description; its calls resume.` + EOL,
    )
  }),
)
