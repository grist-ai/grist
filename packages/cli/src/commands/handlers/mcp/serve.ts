import { createServer } from "node:http"
import { EOL } from "node:os"
import { Effect } from "effect"
import {
  callerForToken,
  createMcpBrokerProvider,
  createMcpServer,
  createMcpStdioSession,
  createMcpToolProvider,
  handleMcpHttpRequest,
  listMcpSkills,
  loadTeamSyncState,
  readMcpSkill,
  type McpCaller,
  type McpSkillProvider,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { OPENCODE_VERSION } from "../../../version"

/**
 * `grist mcp serve` — the local MCP endpoint (MCP/skills gateway
 * spec §4.1, S-MCPG1 + S-MCPG2 + S-MCPG3). It serves this project's team
 * skills as MCP resources (with a prompts surface) from the local
 * team sync state, at exactly the versions materialization serves,
 * plus the six Grist tools (memory_recall, failed_approaches,
 * code_map_get, filesystem_read, outcome_propose, inbox_park) over
 * the same state and stores, plus the tools of every registered
 * upstream MCP server (kind mcp_server), brokered under namespaced
 * names with per-container deny, description-change pause and
 * cross-boundary parking applied (spec §4.5, §5).
 *
 * Caller identity: the endpoint serves the local user's own synced
 * view. The state on disk was pulled under that user's gateway
 * account, and the gateway's pull applies the S-FS4 visibility
 * predicate: concealed objects are never delivered, and losing
 * access arrives as a tombstone that removes the local file and its
 * manifest entry. The catalog therefore serves precisely what this
 * user may pull, listing included.
 *
 * A caller presenting a run-scoped token (`Authorization: Bearer
 * grist_rt_…` on HTTP, or GRIST_MCP_TOKEN in the environment of a
 * stdio serve) is narrowed to that token's scope: one container,
 * one conversation, one run, its tool subset, until the token
 * expires or its run ends. A token can only narrow the owner's
 * view, never widen it; verification re-runs per request, so a
 * token that dies mid-session refuses the next call. No credential
 * a caller could present reaches beyond this machine's own state;
 * remote callers authenticate at the team endpoint (S-MCPG4).
 *
 * Point an external agent at it:
 *   stdio (Claude Code):  claude mcp add grist -- grist mcp serve
 *   streamable HTTP:      grist mcp serve --transport http --port 8931
 *                         then configure the client for http://127.0.0.1:8931/mcp
 *   with a run token:     grist mcp token mint, then hand the agent
 *                         the token as its endpoint credential.
 *
 * The state is re-read on every request, so a sync that lands while
 * the endpoint runs is served on the next call, never a stale copy.
 * Every tool call writes one row to `.grist/mcp-audit.jsonl`
 * (argument hashes and redacted summaries, never argument bodies).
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
    // The tools surface is the Grist tools wrapped in the upstream
    // broker (S-MCPG3): registered mcp_server objects' tools join
    // the same list and call surface, namespaced, governed by the
    // per-container deny rules, the description pause and the
    // cross-boundary park. The broker owns its upstream connections:
    // stdio children it spawned die when it closes, at shutdown.
    const tools = createMcpBrokerProvider({ cwd, inner: createMcpToolProvider({ cwd }) })

    if (input.transport === "http") {
      const port = input.port
      // Per-request authentication: no credential is the machine
      // owner's own session; a Bearer run token narrows the caller
      // to its scope and is re-verified on every request.
      const authenticate = (request: Request): McpCaller => {
        const header = request.headers.get("authorization")
        if (!header) return { kind: "local" }
        const match = /^Bearer\s+(.+)$/i.exec(header.trim())
        if (!match) return { kind: "refused", reason: "unsupported authorization scheme: run tokens are Bearer credentials" }
        return callerForToken(cwd, match[1]!)
      }
      const server = createMcpServer(provider, { serverVersion: OPENCODE_VERSION, tools })
      const httpServer = createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = []
          for await (const chunk of request) chunks.push(chunk as Buffer)
          const webRequest = new Request(`http://127.0.0.1:${port}/mcp`, {
            method: request.method,
            headers: request.headers as Record<string, string>,
            body: request.method === "POST" ? Buffer.concat(chunks) : undefined,
          })
          const webResponse = await handleMcpHttpRequest(server, webRequest, { authenticate })
          response.writeHead(webResponse.status, Object.fromEntries(webResponse.headers.entries()))
          response.end(await webResponse.text())
        })().catch(() => {
          if (!response.headersSent) response.writeHead(500)
          response.end()
        })
      })
      await new Promise<void>((resolve) => httpServer.listen(port, "127.0.0.1", resolve))
      process.stdout.write(
        `grist mcp: serving team skills and Grist tools for ${cwd} over streamable HTTP at http://127.0.0.1:${port}/mcp` +
          EOL +
          `Point a client at that URL, or load skills from it: grist mcp skills --url http://127.0.0.1:${port}/mcp` +
          EOL +
          `Scope a caller to one run: grist mcp token mint, then send the token as Authorization: Bearer <token>` +
          EOL,
      )
      await new Promise<void>((resolve) => {
        process.once("SIGINT", () => resolve())
        process.once("SIGTERM", () => resolve())
      })
      httpServer.close()
      await tools.close()
      return
    }

    // Stdio: a run token in the environment narrows the session to
    // its scope (the broker that spawned this process for one run
    // sets it); re-verified per message, so expiry ends the session's
    // access on the next call. Without one, the caller is the owner.
    const envToken = process.env.GRIST_MCP_TOKEN?.trim()
    const server = createMcpServer(provider, {
      serverVersion: OPENCODE_VERSION,
      tools,
      ...(envToken ? { caller: () => callerForToken(cwd, envToken) } : {}),
    })
    // Stdio: stdout is the protocol channel, so every human-facing
    // line goes to stderr.
    process.stderr.write(
      `grist mcp: serving team skills and Grist tools for ${cwd} over stdio${envToken ? " (run-token scoped)" : ""}. ` +
        `Point a client at this command, e.g.: claude mcp add grist -- grist mcp serve` +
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
    await tools.close()
  }),
)
