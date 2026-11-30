import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { InviteConfig } from "./invite-config.js"
import { listMcpSkills, readMcpSkill } from "./mcp-skills.js"
import {
  createMcpServer,
  createMcpStdioSession,
  handleMcpHttpRequest,
  MCP_PROTOCOL_VERSION,
  type McpSkillProvider,
} from "./mcp-server.js"
import { MCP_TOOL_DEFINITIONS, type McpToolProvider } from "./mcp-tools.js"
import { MCP_TOOL_NAMES, type McpCaller } from "./mcp-tokens.js"
import { pullTeamObjects, type TeamObjectDeps } from "./memory/team-objects.js"
import { loadTeamSyncState, setTeamMemoryEnabled } from "./memory/team-sync.js"

const SKILLS = [
  {
    name: "deploy-check",
    description: "Pre-deploy verification",
    version: "obj_1",
    container: "repo-x",
    branch: null,
    uri: "grist://skills/repo-x/deploy-check",
    body: "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nRun the smoke suite.",
    files: [{ path: "SKILL.md", sha256: "abc123", bytes: 42 }],
  },
  {
    name: "deploy-check",
    description: "Draft line of the same skill",
    version: "obj_2",
    container: "other-repo",
    branch: "draft",
    uri: "grist://skills/other-repo/deploy-check",
    body: "Draft body.",
    files: [{ path: "SKILL.md", sha256: "def456", bytes: 11 }],
  },
]

function fakeProvider(): McpSkillProvider {
  return {
    async listSkills() {
      return SKILLS.map(({ body, files, ...summary }) => summary)
    },
    async readSkill(ref) {
      return SKILLS.find((skill) => skill.container === ref.container && skill.name === ref.name)
    },
  }
}

/**
 * A scripted JSON-RPC client at the message level: it performs the
 * initialize handshake properly and then issues requests, exactly
 * as a real MCP client would against any transport.
 */
function scriptedClient(server: ReturnType<typeof createMcpServer>) {
  let nextId = 0
  async function request(method: string, params?: Record<string, unknown>) {
    const response = await server.handleMessage({ jsonrpc: "2.0", id: ++nextId, method, params })
    if (!response) throw new Error(`no response to ${method}`)
    return response
  }
  async function initialize(protocolVersion = MCP_PROTOCOL_VERSION) {
    const response = await request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "scripted-client", version: "0" },
    })
    await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })
    return response
  }
  return { request, initialize }
}

describe("MCP server core (S-MCPG1)", () => {
  test("initialize negotiates the pinned protocol version and declares resources and prompts only", async () => {
    const client = scriptedClient(createMcpServer(fakeProvider(), { serverVersion: "9.9.9" }))
    const response = await client.initialize()
    const typed = response as { result: Record<string, unknown> }
    expect(typed.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION)
    expect(typed.result.capabilities).toEqual({ resources: {}, prompts: {} })
    expect(typed.result.serverInfo).toEqual({ name: "grist", version: "9.9.9" })

    const older = await client.initialize("2025-03-26")
    expect((older as { result: Record<string, unknown> }).result.protocolVersion).toBe("2025-03-26")
    const unknown = await client.initialize("1999-01-01")
    expect((unknown as { result: Record<string, unknown> }).result.protocolVersion).toBe(MCP_PROTOCOL_VERSION)
  })

  test("resources/list carries name, description, version, container and branch; read returns body and file manifest", async () => {
    const client = scriptedClient(createMcpServer(fakeProvider()))
    await client.initialize()
    const list = (await client.request("resources/list")) as {
      result: { resources: Record<string, unknown>[] }
    }
    expect(list.result.resources).toHaveLength(2)
    expect(list.result.resources[0]).toEqual({
      uri: "grist://skills/repo-x/deploy-check",
      name: "deploy-check",
      description: "Pre-deploy verification",
      mimeType: "text/markdown",
      _meta: { "grist/version": "obj_1", "grist/container": "repo-x" },
    })
    expect(list.result.resources[1]!._meta).toEqual({
      "grist/version": "obj_2",
      "grist/container": "other-repo",
      "grist/branch": "draft",
    })

    const read = (await client.request("resources/read", { uri: "grist://skills/repo-x/deploy-check" })) as {
      result: { contents: Record<string, unknown>[] }
    }
    expect(read.result.contents[0]!.text).toBe(SKILLS[0]!.body)
    expect(read.result.contents[0]!._meta).toEqual({
      "grist/version": "obj_1",
      "grist/container": "repo-x",
      "grist/files": [{ path: "SKILL.md", sha256: "abc123", bytes: 42 }],
    })

    const missing = (await client.request("resources/read", { uri: "grist://skills/repo-x/nope" })) as {
      error: { code: number }
    }
    expect(missing.error.code).toBe(-32002)
  })

  test("prompts/list and prompts/get expose the same skills, with container-qualified names on collision", async () => {
    const client = scriptedClient(createMcpServer(fakeProvider()))
    await client.initialize()
    const list = (await client.request("prompts/list")) as {
      result: { prompts: { name: string; description: string; arguments: unknown[] }[] }
    }
    expect(list.result.prompts.map((prompt) => prompt.name)).toEqual([
      "deploy-check__repo-x",
      "deploy-check__other-repo",
    ])
    const got = (await client.request("prompts/get", { name: "deploy-check__other-repo" })) as {
      result: { messages: { role: string; content: { type: string; text: string } }[] }
    }
    expect(got.result.messages[0]!.content.text).toBe("Draft body.")
    const unknown = (await client.request("prompts/get", { name: "nope" })) as { error: { code: number } }
    expect(unknown.error.code).toBe(-32602)
  })

  test("ping answers, unknown methods fail with method-not-found, notifications get no response", async () => {
    const server = createMcpServer(fakeProvider())
    const client = scriptedClient(server)
    expect(((await client.request("ping")) as { result: unknown }).result).toEqual({})
    const unknown = (await client.request("tools/list")) as { error: { code: number } }
    expect(unknown.error.code).toBe(-32601)
    expect(
      await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeUndefined()
  })
})

describe("MCP stdio transport", () => {
  test("newline-delimited messages across chunk boundaries answer in order; garbage gets a parse error", async () => {
    const written: string[] = []
    const session = createMcpStdioSession(createMcpServer(fakeProvider()), (line) => written.push(line))
    const init = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "c", version: "0" } },
    })
    await session.feed(init.slice(0, 20))
    expect(written).toEqual([])
    await session.feed(init.slice(20) + "\n" + JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))
    await session.feed("\nnot json\n" + JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n")
    await session.end()
    const responses = written.map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(responses.map((response) => response.id)).toEqual([1, null, 2])
    expect((responses[0]!.result as Record<string, unknown>).protocolVersion).toBe(MCP_PROTOCOL_VERSION)
    expect((responses[1]!.error as Record<string, unknown>).code).toBe(-32700)
  })
})

describe("MCP streamable HTTP transport", () => {
  function post(server: ReturnType<typeof createMcpServer>, body: unknown, headers?: Record<string, string>) {
    return handleMcpHttpRequest(
      server,
      new Request("http://127.0.0.1:8931/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    )
  }

  test("a POSTed request answers 200 JSON; a notification answers 202 with no body", async () => {
    const server = createMcpServer(fakeProvider())
    const response = await post(server, { jsonrpc: "2.0", id: 7, method: "resources/list" })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as { id: number; result: { resources: unknown[] } }
    expect(payload.id).toBe(7)
    expect(payload.result.resources).toHaveLength(2)

    const notification = await post(server, { jsonrpc: "2.0", method: "notifications/initialized" })
    expect(notification.status).toBe(202)
    expect(await notification.text()).toBe("")
  })

  test("GET is refused, a non-JSON content type is refused, and malformed JSON is a parse error", async () => {
    const server = createMcpServer(fakeProvider())
    const get = await handleMcpHttpRequest(server, new Request("http://127.0.0.1:8931/mcp", { method: "GET" }))
    expect(get.status).toBe(405)
    const wrongType = await handleMcpHttpRequest(
      server,
      new Request("http://127.0.0.1:8931/mcp", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "{}",
      }),
    )
    expect(wrongType.status).toBe(415)
    const malformed = await post(server, "{oops")
    expect(malformed.status).toBe(400)
    expect(((await malformed.json()) as { error: { code: number } }).error.code).toBe(-32700)
  })
})

describe("MCP tools surface and caller scoping (S-MCPG2)", () => {
  function fakeTools(): McpToolProvider & { calls: { caller: McpCaller; name: string }[] } {
    const calls: { caller: McpCaller; name: string }[] = []
    return {
      calls,
      listTools(caller) {
        if (caller.kind === "refused") return []
        const all = MCP_TOOL_DEFINITIONS
        return caller.kind === "token" ? all.filter((tool) => caller.scope.tools.includes(tool.name)) : all
      },
      async callTool(caller, name) {
        calls.push({ caller, name })
        if (caller.kind === "refused") {
          return { content: [{ type: "text" as const, text: JSON.stringify({ error: caller.reason }) }], isError: true }
        }
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, tool: name }) }] }
      },
    }
  }

  test("initialize declares tools only when a tool provider is attached; tools/list and tools/call dispatch", async () => {
    const tools = fakeTools()
    const client = scriptedClient(createMcpServer(fakeProvider(), { tools }))
    const init = (await client.initialize()) as { result: { capabilities: Record<string, unknown> } }
    expect(init.result.capabilities).toEqual({ resources: {}, prompts: {}, tools: {} })
    const list = (await client.request("tools/list")) as { result: { tools: { name: string; inputSchema: unknown }[] } }
    expect(list.result.tools.map((tool) => tool.name)).toEqual([...MCP_TOOL_NAMES])
    expect(list.result.tools[0]!.inputSchema).toBeDefined()
    const call = (await client.request("tools/call", { name: "memory_recall", arguments: { query: "x" } })) as {
      result: { content: { text: string }[] }
    }
    expect(JSON.parse(call.result.content[0]!.text)).toEqual({ ok: true, tool: "memory_recall" })
    const unnamed = (await client.request("tools/call", { arguments: {} })) as { error: { code: number } }
    expect(unnamed.error.code).toBe(-32602)
  })

  test("a token caller sees only its container's skills and only its scoped tools", async () => {
    const tools = fakeTools()
    const caller: McpCaller = {
      kind: "token",
      tokenId: "tok_1",
      scope: { container: "repo-x", tools: ["memory_recall"] },
    }
    const client = scriptedClient(createMcpServer(fakeProvider(), { tools, caller }))
    await client.initialize()
    const resources = (await client.request("resources/list")) as { result: { resources: { uri: string }[] } }
    expect(resources.result.resources.map((resource) => resource.uri)).toEqual(["grist://skills/repo-x/deploy-check"])
    const prompts = (await client.request("prompts/list")) as { result: { prompts: { name: string }[] } }
    expect(prompts.result.prompts.map((prompt) => prompt.name)).toEqual(["deploy-check"])
    const outside = (await client.request("resources/read", { uri: "grist://skills/other-repo/deploy-check" })) as {
      error: { code: number }
    }
    expect(outside.error.code).toBe(-32002)
    const list = (await client.request("tools/list")) as { result: { tools: { name: string }[] } }
    expect(list.result.tools.map((tool) => tool.name)).toEqual(["memory_recall"])
    await client.request("tools/call", { name: "memory_recall", arguments: { query: "x" } })
    expect(tools.calls[0]!.caller).toEqual(caller)
  })

  test("HTTP authentication: a refused caller gets 401 before any method; a token caller is threaded per request", async () => {
    const tools = fakeTools()
    const server = createMcpServer(fakeProvider(), { tools })
    const authenticate = (request: Request): McpCaller | undefined => {
      const header = request.headers.get("authorization")
      if (!header) return { kind: "local" }
      if (header === "Bearer good") {
        return { kind: "token", tokenId: "tok_1", scope: { container: "repo-x", tools: ["memory_recall"] } }
      }
      return { kind: "refused", reason: "run token expired" }
    }
    const refused = await handleMcpHttpRequest(
      server,
      new Request("http://127.0.0.1:8931/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer stale" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: {} }),
      }),
      { authenticate },
    )
    expect(refused.status).toBe(401)
    expect(((await refused.json()) as { error: { code: number; message: string } }).error.message).toBe("run token expired")

    const ok = await handleMcpHttpRequest(
      server,
      new Request("http://127.0.0.1:8931/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer good" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
      }),
      { authenticate },
    )
    expect(ok.status).toBe(200)
    const payload = (await ok.json()) as { result: { tools: { name: string }[] } }
    expect(payload.result.tools.map((tool) => tool.name)).toEqual(["memory_recall"])
  })
})

describe("the catalog behind the protocol (integration)", () => {
  test("a scripted client loads the same skill a materialization wrote, at the same version", async () => {
    const CONFIG: InviteConfig = { code: "invite-code-1", gatewayUrl: "http://gateway.test", kind: "invite" }
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grist-mcp-server-"))
    await setTeamMemoryEnabled(cwd, true)
    const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (url.endsWith("/v1/team-objects/pull")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        const sinceSeq = typeof body.since_seq === "number" ? body.since_seq : 0
        const objects =
          sinceSeq < 1
            ? [
                {
                  id: "obj_1",
                  kind: "skill",
                  container: "repo-x",
                  name: "deploy-check",
                  body: "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nRun the smoke suite.",
                  metadata: {},
                  supersedes: null,
                  author_user_id: "gu_teammate1",
                  status: "active",
                  seq: 1,
                  is_head: true,
                  created_at: 1_700_000_000_000,
                  updated_at: 1_700_000_000_000,
                },
              ]
            : []
        return Response.json({ objects, tombstones: [], next_seq: 1 })
      }
      return new Response("not found", { status: 404 })
    }
    const deps: TeamObjectDeps = { fetch: fetchStub as typeof fetch, loadConfig: () => CONFIG, container: "repo-x" }
    await pullTeamObjects(cwd, deps)

    const provider: McpSkillProvider = {
      listSkills: async () => listMcpSkills(await loadTeamSyncState(cwd), cwd),
      readSkill: async (ref) => readMcpSkill(await loadTeamSyncState(cwd), cwd, ref),
    }
    const client = scriptedClient(createMcpServer(provider))
    await client.initialize()
    const list = (await client.request("resources/list")) as {
      result: { resources: { uri: string; _meta: Record<string, string> }[] }
    }
    expect(list.result.resources).toHaveLength(1)
    expect(list.result.resources[0]!._meta["grist/version"]).toBe("obj_1")
    const read = (await client.request("resources/read", { uri: list.result.resources[0]!.uri })) as {
      result: { contents: { text: string }[] }
    }
    const entry = (await loadTeamSyncState(cwd)).objects.manifest["skill:repo-x:deploy-check"]!
    expect(read.result.contents[0]!.text).toBe(fs.readFileSync(path.join(cwd, entry.path), "utf-8"))
  })
})
