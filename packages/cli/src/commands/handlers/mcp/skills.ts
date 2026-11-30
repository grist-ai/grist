import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { listSkillsFromEndpoint, McpClientError, readSkillFromEndpoint } from "./skills-client"

/**
 * `grist mcp skills` — Grist's own consumer of a local MCP skills
 * endpoint (S-MCPG1): list what the endpoint serves, or read one
 * skill in full. It connects over streamable HTTP and performs the
 * real MCP handshake, so it doubles as the check that the endpoint
 * `grist mcp serve` starts is usable by clients generally, not only
 * by Grist internals.
 */
export default Runtime.handler(Commands.commands.mcp.commands.skills, (input) =>
  Effect.promise(async () => {
    const json = input.format === "json"
    const fail = (message: string) => {
      process.exitCode = 1
      process.stdout.write((json ? JSON.stringify({ error: message }, null, 2) : `Cannot load skills: ${message}`) + EOL)
    }
    try {
      const read = Option.getOrUndefined(input.read)
      if (read) {
        const skill = await readSkillFromEndpoint(input.url, read)
        if (json) {
          process.stdout.write(JSON.stringify(skill, null, 2) + EOL)
          return
        }
        process.stdout.write(
          `${skill.name} · version ${skill.version ?? "unknown"} · container ${skill.container ?? "unknown"}` +
            (skill.branch ? ` · branch ${skill.branch}` : "") +
            EOL +
            EOL +
            skill.body +
            EOL,
        )
        return
      }
      const skills = await listSkillsFromEndpoint(input.url)
      if (json) {
        process.stdout.write(JSON.stringify({ skills }, null, 2) + EOL)
        return
      }
      if (skills.length === 0) {
        process.stdout.write("No skills served by this endpoint" + EOL)
        return
      }
      process.stdout.write(
        skills
          .map(
            (skill) =>
              `${skill.name} · ${skill.container ?? ""} · version ${skill.version ?? "unknown"}` +
              (skill.branch ? ` · branch ${skill.branch}` : "") +
              (skill.description ? `${EOL}  ${skill.description}` : ""),
          )
          .join(EOL) +
          EOL,
      )
    } catch (error) {
      return fail(error instanceof McpClientError ? error.message : `cannot reach ${input.url} (${error instanceof Error ? error.message : String(error)})`)
    }
  }),
)
