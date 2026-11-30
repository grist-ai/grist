import { MCP_PROTOCOL_VERSION } from "@grist-ai/logic"

/**
 * A minimal MCP client for skill endpoints (S-MCPG1): the consumer
 * half of `grist mcp skills`, and the same handshake any external
 * client performs. Streamable HTTP, stateless: initialize,
 * notifications/initialized, then resources/list or resources/read.
 * It speaks to any endpoint implementing that surface, not only
 * Grist's own.
 */

export type McpEndpointSkill = {
  uri: string
  name: string
  description: string
  version?: string
  container?: string
  branch?: string
}

export type McpEndpointSkillRead = McpEndpointSkill & {
  body: string
  files: { path: string; sha256: string; bytes: number }[]
}

type JsonRpcResponse = {
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}

export class McpClientError extends Error {}

async function post(
  url: string,
  message: Record<string, unknown>,
  fetchFn: typeof fetch,
): Promise<JsonRpcResponse | undefined> {
  const response = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(message),
  })
  if (response.status === 202) return undefined
  if (!response.ok) throw new McpClientError(`endpoint answered HTTP ${response.status}`)
  const payload = (await response.json().catch(() => undefined)) as JsonRpcResponse | undefined
  if (!payload) throw new McpClientError("endpoint returned an unreadable response")
  if (payload.error) throw new McpClientError(`endpoint error ${payload.error.code}: ${payload.error.message}`)
  return payload
}

async function connect(url: string, fetchFn: typeof fetch): Promise<(method: string, params?: Record<string, unknown>) => Promise<JsonRpcResponse>> {
  let nextId = 0
  const call = async (method: string, params?: Record<string, unknown>) => {
    const response = await post(url, { jsonrpc: "2.0", id: ++nextId, method, params }, fetchFn)
    if (!response) throw new McpClientError(`no response to ${method}`)
    return response
  }
  const initialized = await call("initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "grist-cli", version: "0" },
  })
  if (!initialized.result) throw new McpClientError("endpoint did not complete initialize")
  await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, fetchFn)
  return call
}

function summaryFrom(resource: Record<string, unknown>): McpEndpointSkill {
  const meta = (resource._meta ?? {}) as Record<string, unknown>
  return {
    uri: String(resource.uri ?? ""),
    name: String(resource.name ?? ""),
    description: String(resource.description ?? ""),
    ...(typeof meta["grist/version"] === "string" ? { version: meta["grist/version"] } : {}),
    ...(typeof meta["grist/container"] === "string" ? { container: meta["grist/container"] } : {}),
    ...(typeof meta["grist/branch"] === "string" ? { branch: meta["grist/branch"] } : {}),
  }
}

export async function listSkillsFromEndpoint(
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<McpEndpointSkill[]> {
  const call = await connect(url, fetchFn)
  const response = await call("resources/list")
  const resources = (response.result?.resources ?? []) as Record<string, unknown>[]
  return resources.map(summaryFrom)
}

export async function readSkillFromEndpoint(
  url: string,
  ref: string,
  fetchFn: typeof fetch = fetch,
): Promise<McpEndpointSkillRead> {
  const call = await connect(url, fetchFn)
  const listResponse = await call("resources/list")
  const resources = ((listResponse.result?.resources ?? []) as Record<string, unknown>[]).map(summaryFrom)
  const matches = ref.startsWith("grist://")
    ? resources.filter((skill) => skill.uri === ref)
    : resources.filter((skill) => skill.name === ref)
  if (matches.length === 0) throw new McpClientError(`no skill named ${ref} at this endpoint`)
  if (matches.length > 1) {
    throw new McpClientError(
      `more than one skill named ${ref}; read one by URI: ${matches.map((skill) => skill.uri).join(", ")}`,
    )
  }
  const target = matches[0]!
  const response = await call("resources/read", { uri: target.uri })
  const contents = (response.result?.contents ?? []) as Record<string, unknown>[]
  const content = contents[0]
  if (!content || typeof content.text !== "string") throw new McpClientError(`endpoint returned no body for ${target.uri}`)
  const meta = (content._meta ?? {}) as Record<string, unknown>
  const files = Array.isArray(meta["grist/files"]) ? (meta["grist/files"] as McpEndpointSkillRead["files"]) : []
  return { ...target, body: content.text, files }
}
