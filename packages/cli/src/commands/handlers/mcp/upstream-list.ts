import { EOL } from "node:os"
import { Effect } from "effect"
import {
  loadMcpServerRegistrations,
  loadMcpUpstreamState,
  mcpServerDescriptionState,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/**
 * `grist mcp upstream list` — the upstream MCP servers this
 * machine's local endpoint brokers (S-MCPG3): the registrations from
 * the team mirror (names-only credentials; there is nothing secret
 * to list), each with the description state the endpoint has
 * recorded for its tools. A tool marked changed is paused at the
 * endpoint until the change is acknowledged
 * (`grist mcp upstream ack <server> <tool>`).
 */
export default Runtime.handler(Commands.commands.mcp.commands.upstream.commands.list, (input) =>
  Effect.promise(async () => {
    const cwd = process.cwd()
    const registrations = await loadMcpServerRegistrations(cwd)
    const state = loadMcpUpstreamState(cwd)
    const rows = registrations.map((server) => {
      const recorded = mcpServerDescriptionState(cwd, server.container, server.name)
      return {
        name: server.name,
        container: server.container,
        transport:
          server.registration.transport.type === "stdio"
            ? `stdio: ${server.registration.transport.command.join(" ")}`
            : `remote: ${server.registration.transport.url}`,
        capabilities: server.registration.capabilities,
        env_names: server.registration.env,
        ...(server.registration.version_pin ? { version_pin: server.registration.version_pin } : {}),
        declared_tools: Object.entries(server.registration.tools ?? {}).map(([tool, declaration]) => ({
          tool,
          effects: declaration.effects,
        })),
        descriptions: recorded
          ? Object.entries(recorded.tools).map(([tool, toolState]) => ({
              tool,
              status: toolState.status,
              ...(toolState.changed_at ? { changed_at: toolState.changed_at } : {}),
            }))
          : [],
      }
    })
    if (input.format === "json") {
      process.stdout.write(JSON.stringify({ servers: rows, recorded_servers: Object.keys(state.servers) }, null, 2) + EOL)
      return
    }
    if (rows.length === 0) {
      process.stdout.write(
        "No upstream MCP servers registered for this repository. Register one: write the registration JSON (transport, capabilities, environment variable names only) and publish it with: grist team-objects publish <file>.json --kind mcp_server" +
          EOL,
      )
      return
    }
    for (const row of rows) {
      process.stdout.write(
        `${row.name} · container ${row.container} · ${row.transport} · capabilities ${row.capabilities.join(",")}` +
          (row.env_names.length > 0 ? ` · env names ${row.env_names.join(",")}` : "") +
          (row.version_pin ? ` · pinned ${row.version_pin}` : "") +
          EOL,
      )
      if (row.descriptions.length === 0) {
        process.stdout.write("  descriptions: not seen yet (the endpoint baselines them on first use)" + EOL)
      }
      for (const description of row.descriptions) {
        process.stdout.write(
          `  ${description.tool}: ${description.status}${description.status === "changed" ? ` (calls paused; acknowledge with: grist mcp upstream ack ${row.name} ${description.tool})` : ""}` +
            EOL,
        )
      }
    }
  }),
)
