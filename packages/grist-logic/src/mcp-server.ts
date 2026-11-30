import type { McpSkill, McpSkillSummary } from "./mcp-skills.js"
import { parseSkillResourceUri } from "./mcp-skills.js"
import type { McpToolProvider } from "./mcp-tools.js"
import type { McpCaller } from "./mcp-tokens.js"

/**
 * The smallest spec-faithful MCP server for the local skills
 * endpoint (MCP/skills gateway spec §4.2 and D-MCPG6, S-MCPG1).
 *
 * Why hand-rolled: the repo's MCP stack (@modelcontextprotocol/*
 * 2.0.0) is a client stack; its server package exists only as a
 * private dependency of @opencode/core and is not exported for
 * Grist's packages to build on. What this slice needs server-side
 * is small and fully specified: initialize, ping, resources/list,
 * resources/read, prompts/list, prompts/get. This core implements
 * exactly those, nothing else: no tools, no subscriptions, no
 * legacy SSE transport, no proprietary extensions.
 *
 * S-MCPG2 adds the tools surface (tools/list, tools/call) behind an
 * optional tool provider, in the same minimal style, and threads a
 * caller through every request: the machine owner's own session
 * (no token) or a run-scoped token's scope (mcp-tokens.ts). A token
 * caller's world is narrowed here, in the core, whatever provider
 * sits behind it: skills listings are filtered to the token's
 * container, reads outside it answer not-found, and the tool
 * provider receives the caller on every call and enforces the rest.
 *
 * Transports (D-MCPG6): stdio (newline-delimited JSON-RPC) and
 * streamable HTTP (stateless POST), both below. The core itself is
 * transport-agnostic: one parsed JSON-RPC message in, one response
 * object (or undefined for notifications) out.
 *
 * Protocol version: pinned to 2025-11-25 (the version the repo's
 * SDK speaks); initialize also accepts 2025-06-18 and 2025-03-26
 * and echoes the client's choice, per the negotiation rules. An
 * unknown version gets the pinned one in reply, and the client
 * decides whether to proceed.
 */

export const MCP_PROTOCOL_VERSION = "2025-11-25"
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [MCP_PROTOCOL_VERSION, "2025-06-18", "2025-03-26"] as const

export interface McpSkillProvider {
  listSkills(): Promise<McpSkillSummary[]>
  readSkill(ref: { container: string; name: string }): Promise<McpSkill | undefined>
}

type JsonRpcId = string | number | null

type JsonRpcResponse = {
  jsonrpc: "2.0"
  id: JsonRpcId
  result?: unknown
  error?: { code: number; message: string }
}

const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
const RESOURCE_NOT_FOUND = -32002
const UNAUTHORIZED = -32001

function result(id: JsonRpcId, value: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result: value }
}

function failure(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function skillMeta(skill: McpSkillSummary) {
  return {
    "grist/version": skill.version,
    "grist/container": skill.container,
    ...(skill.branch ? { "grist/branch": skill.branch } : {}),
  }
}

/** Prompt names must be unique across the surface. A skill name
 * shared by two containers is qualified with its container,
 * sanitized to the character set MCP clients accept in names. */
function promptNames(skills: McpSkillSummary[]): Map<McpSkillSummary, string> {
  const counts = new Map<string, number>()
  for (const skill of skills) counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1)
  const names = new Map<McpSkillSummary, string>()
  for (const skill of skills) {
    names.set(
      skill,
      counts.get(skill.name) === 1
        ? skill.name
        : `${skill.name}__${skill.container.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
    )
  }
  return names
}

export function createMcpServer(
  provider: McpSkillProvider,
  options?: {
    serverVersion?: string
    /** The Grist tools surface (S-MCPG2). Absent, the server is the S-MCPG1 skills-only endpoint. */
    tools?: McpToolProvider
    /**
     * The caller every message belongs to, or a resolver consulted
     * per message (a token can expire mid-session; the resolver
     * re-verifies, so an expired token's next call is refused).
     * Defaults to the local owner. `handleMessage`'s second argument
     * overrides per message (the HTTP transport authenticates per
     * request).
     */
    caller?: McpCaller | (() => McpCaller)
  },
): { handleMessage: (message: unknown, callerOverride?: McpCaller) => Promise<JsonRpcResponse | undefined> } {
  function resolveCaller(override?: McpCaller): McpCaller {
    if (override) return override
    if (typeof options?.caller === "function") return options.caller()
    return options?.caller ?? { kind: "local" }
  }

  async function handleMessage(message: unknown, callerOverride?: McpCaller): Promise<JsonRpcResponse | undefined> {
    if (Array.isArray(message)) {
      // JSON-RPC batching was removed from MCP in 2025-06-18.
      return failure(null, INVALID_REQUEST, "batching is not supported")
    }
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return failure(null, INVALID_REQUEST, "not a JSON-RPC 2.0 request")
    }
    const id = (typeof message.id === "string" || typeof message.id === "number" ? message.id : null) as JsonRpcId
    const isNotification = !("id" in message)
    if (isNotification) return undefined

    const params = isRecord(message.params) ? message.params : {}
    const caller = resolveCaller(callerOverride)
    // A token caller sees only its own container's skills, listing
    // included: a restricted skill's existence is not leaked, the
    // same rule the skills catalog applies to the local owner.
    const visibleSkills = async () => {
      const skills = await provider.listSkills()
      return caller.kind === "token" ? skills.filter((skill) => skill.container === caller.scope.container) : skills
    }
    const readVisibleSkill = async (ref: { container: string; name: string }) => {
      if (caller.kind === "token" && ref.container !== caller.scope.container) return undefined
      const skill = await provider.readSkill(ref)
      if (caller.kind === "token" && skill && skill.container !== caller.scope.container) return undefined
      return skill
    }
    switch (message.method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined
        const protocolVersion =
          requested && (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : MCP_PROTOCOL_VERSION
        return result(id, {
          protocolVersion,
          capabilities: { resources: {}, prompts: {}, ...(options?.tools ? { tools: {} } : {}) },
          serverInfo: { name: "grist", version: options?.serverVersion ?? "0.0.0" },
        })
      }
      case "ping":
        return result(id, {})
      case "resources/list": {
        const skills = await visibleSkills()
        return result(id, {
          resources: skills.map((skill) => ({
            uri: skill.uri,
            name: skill.name,
            description: skill.description,
            mimeType: "text/markdown",
            _meta: skillMeta(skill),
          })),
        })
      }
      case "resources/read": {
        const uri = typeof params.uri === "string" ? params.uri : ""
        const ref = parseSkillResourceUri(uri)
        const skill = ref ? await readVisibleSkill(ref) : undefined
        if (!skill) return failure(id, RESOURCE_NOT_FOUND, `resource not found: ${uri}`)
        return result(id, {
          contents: [
            {
              uri: skill.uri,
              mimeType: "text/markdown",
              text: skill.body,
              _meta: { ...skillMeta(skill), "grist/files": skill.files },
            },
          ],
        })
      }
      case "prompts/list": {
        const skills = await visibleSkills()
        const names = promptNames(skills)
        return result(id, {
          prompts: skills.map((skill) => ({
            name: names.get(skill)!,
            description: skill.description,
            arguments: [],
          })),
        })
      }
      case "prompts/get": {
        const name = typeof params.name === "string" ? params.name : ""
        const skills = await visibleSkills()
        const names = promptNames(skills)
        const summary = skills.find((skill) => names.get(skill) === name)
        const skill = summary ? await readVisibleSkill(summary) : undefined
        if (!skill) return failure(id, INVALID_PARAMS, `unknown prompt: ${name}`)
        return result(id, {
          description: skill.description,
          messages: [{ role: "user", content: { type: "text", text: skill.body } }],
          _meta: { ...skillMeta(skill), "grist/files": skill.files },
        })
      }
      case "tools/list": {
        if (!options?.tools) return failure(id, METHOD_NOT_FOUND, `method not found: ${message.method}`)
        const tools = await options.tools.listTools(caller)
        return result(id, {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        })
      }
      case "tools/call": {
        if (!options?.tools) return failure(id, METHOD_NOT_FOUND, `method not found: ${message.method}`)
        const name = typeof params.name === "string" ? params.name : ""
        if (!name) return failure(id, INVALID_PARAMS, "tools/call requires a tool name")
        const args = isRecord(params.arguments) ? params.arguments : {}
        return result(id, await options.tools.callTool(caller, name, args))
      }
      default:
        return failure(id, METHOD_NOT_FOUND, `method not found: ${message.method}`)
    }
  }
  return { handleMessage }
}

type McpServerCore = ReturnType<typeof createMcpServer>

/**
 * The stdio transport as a line feeder: feed raw chunks in, get
 * serialized responses out through `write`. Newline-delimited
 * JSON-RPC, one message per line, per the stdio transport spec.
 * Unparseable lines answer with a parse error, never a crash.
 */
export function createMcpStdioSession(
  server: McpServerCore,
  write: (line: string) => void,
): { feed: (chunk: string) => Promise<void>; end: () => Promise<void> } {
  let buffer = ""
  async function dispatch(line: string) {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      write(JSON.stringify(failure(null, PARSE_ERROR, "parse error")) + "\n")
      return
    }
    const response = await server.handleMessage(parsed)
    if (response) write(JSON.stringify(response) + "\n")
  }
  return {
    async feed(chunk: string) {
      buffer += chunk
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) await dispatch(line)
    },
    async end() {
      const rest = buffer
      buffer = ""
      if (rest.trim()) await dispatch(rest)
    },
  }
}

/**
 * The streamable HTTP transport, stateless: one POST of one
 * JSON-RPC message, one JSON response. Notifications answer 202
 * with no body. GET and DELETE are refused: this endpoint keeps no
 * sessions and offers no server-initiated stream in v1. Loopback
 * binding is the CLI's job; this handler assumes it.
 *
 * Authentication is the host's hook, consulted per request: it
 * returns the caller the request authenticates as (the local owner
 * when no credential is presented, a token's scope when a run token
 * is), or a refusal. A refused caller gets a 401 before any method
 * runs: a dead token is dead for the whole endpoint, initialize
 * included. No hook, no per-request caller: the server's own caller
 * (its default, the local owner) stands.
 */
export async function handleMcpHttpRequest(
  server: McpServerCore,
  request: Request,
  options?: { authenticate?: (request: Request) => McpCaller | undefined | Promise<McpCaller | undefined> },
): Promise<Response> {
  const jsonHeaders = { "Content-Type": "application/json" }
  if (request.method !== "POST") {
    return new Response(JSON.stringify(failure(null, INVALID_REQUEST, "method not allowed: POST only")), {
      status: 405,
      headers: { ...jsonHeaders, Allow: "POST" },
    })
  }
  const contentType = request.headers.get("content-type") ?? ""
  if (!contentType.includes("application/json")) {
    return new Response(JSON.stringify(failure(null, INVALID_REQUEST, "content type must be application/json")), {
      status: 415,
      headers: jsonHeaders,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(await request.text())
  } catch {
    return new Response(JSON.stringify(failure(null, PARSE_ERROR, "parse error")), {
      status: 400,
      headers: jsonHeaders,
    })
  }
  const caller = options?.authenticate ? await options.authenticate(request) : undefined
  if (caller?.kind === "refused") {
    const id =
      isRecord(parsed) && (typeof parsed.id === "string" || typeof parsed.id === "number") ? parsed.id : null
    return new Response(JSON.stringify(failure(id, UNAUTHORIZED, caller.reason)), {
      status: 401,
      headers: jsonHeaders,
    })
  }
  const response = await server.handleMessage(parsed, caller)
  if (!response) return new Response(null, { status: 202 })
  return new Response(JSON.stringify(response), { status: 200, headers: jsonHeaders })
}
