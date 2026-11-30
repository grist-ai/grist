import { createServer } from "node:http"
import { EOL } from "node:os"
import { Effect } from "effect"
import {
  createMcpServer,
  createMcpStdioSession,
  handleMcpHttpRequest,
  listMcpSkills,
  loadTeamSyncState,
  readMcpSkill,
  type McpSkillProvider,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { OPENCODE_VERSION } from "../../../version"

/**
 * `grist mcp serve` — the local MCP endpoint (MCP/skills gateway
 * spec §4.1/§4.2, S-MCPG1). It serves this project's team skills as
 * MCP resources (with a prompts surface) from the local team sync
 * state, at exactly the versions materialization serves.
 *
 * Caller identity: the endpoint serves the local user's own synced
 * view. The state on disk was pulled under that user's gateway
 * account, and the gateway's pull applies the S-FS4 visibility
 * predicate: concealed objects are never delivered, and losing
 * access arrives as a tombstone that removes the local file and its
 * manifest entry. The catalog therefore serves precisely what this
 * user may pull, listing included. There is no credential a stdio
 * or loopback caller could present to widen that view; remote
 * callers authenticate at the team endpoint (S-MCPG4), not here.
 *
 * Point an external agent at it:
 *   stdio (Claude Code):  claude mcp add grist-skills -- grist mcp serve
 *   streamable HTTP:      grist mcp serve --transport http --port 8931
 *                         then configure the client for http://127.0.0.1:8931/mcp
 *
 * The state is re-read on every request, so a sync that lands while
 * the endpoint runs is served on the next call, never a stale copy.
 */
export default Runtime.handler(Commands.commands.mcp.commands.serve, (input) =>
  Effect.promise(async () => {
    const cwd = process.cwd()
    const state = await loadTeamSyncState(cwd)
    if (!state.enabled) {
      process.stderr.write(
        `Cannot serve: team sync is off for ${cwd} — opt in first: grist team-memory enable` + EOL,
      )
      process.exitCode = 1
      return
    }
    const provider: McpSkillProvider = {
      listSkills: async () => listMcpSkills(await loadTeamSyncState(cwd), cwd),
      readSkill: async (ref) => readMcpSkill(await loadTeamSyncState(cwd), cwd, ref),
    }
    const server = createMcpServer(provider, { serverVersion: OPENCODE_VERSION })

    if (input.transport === "http") {
      const port = input.port
      const httpServer = createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = []
          for await (const chunk of request) chunks.push(chunk as Buffer)
          const webRequest = new Request(`http://127.0.0.1:${port}/mcp`, {
            method: request.method,
            headers: request.headers as Record<string, string>,
            body: request.method === "POST" ? Buffer.concat(chunks) : undefined,
          })
          const webResponse = await handleMcpHttpRequest(server, webRequest)
          response.writeHead(webResponse.status, Object.fromEntries(webResponse.headers.entries()))
          response.end(await webResponse.text())
        })().catch(() => {
          if (!response.headersSent) response.writeHead(500)
          response.end()
        })
      })
      await new Promise<void>((resolve) => httpServer.listen(port, "127.0.0.1", resolve))
      process.stdout.write(
        `grist mcp: serving team skills for ${cwd} over streamable HTTP at http://127.0.0.1:${port}/mcp` +
          EOL +
          `Point a client at that URL, or load skills from it: grist mcp skills --url http://127.0.0.1:${port}/mcp` +
          EOL,
      )
      await new Promise<void>((resolve) => {
        process.once("SIGINT", () => resolve())
        process.once("SIGTERM", () => resolve())
      })
      httpServer.close()
      return
    }

    // Stdio: stdout is the protocol channel, so every human-facing
    // line goes to stderr.
    process.stderr.write(
      `grist mcp: serving team skills for ${cwd} over stdio. ` +
        `Point a client at this command, e.g.: claude mcp add grist-skills -- grist mcp serve` +
        EOL,
    )
    const session = createMcpStdioSession(server, (line) => {
      process.stdout.write(line)
    })
    await new Promise<void>((resolve) => {
      process.stdin.setEncoding("utf-8")
      process.stdin.on("data", (chunk: string) => {
        void session.feed(chunk)
      })
      process.stdin.on("end", () => {
        void session.end().then(resolve)
      })
      process.stdin.on("close", () => resolve())
      process.stdin.resume()
    })
  }),
)
