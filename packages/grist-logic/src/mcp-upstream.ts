import { spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { gatewayAuthHeaders, loadInviteConfig, type InviteConfig } from "./invite-config.js"
import { MCP_PROTOCOL_VERSION } from "./mcp-server.js"
import type { McpServerRegistration } from "./mcp-servers.js"
import type { McpToolCallResult } from "./mcp-tools.js"

/**
 * The local side of upstream MCP brokering (MCP/skills gateway spec
 * §4.5, S-MCPG3): everything about an upstream server that lives on
 * this machine and nowhere else.
 *
 * - Credential resolution (D-MCPG2): a registration declares
 *   environment variable NAMES; the values are read from this
 *   machine's environment at spawn or dial time and handed to the
 *   child process or the one remote header. They are never written
 *   to the object store, the state file below, the audit trail, or
 *   a listing: this module's persisted state holds description
 *   HASHES, and its gateway reports hold hashes and statuses.
 *
 * - Seen-description state: tool descriptions are prompt surface,
 *   so a silent change is a prompt-injection vector. The first
 *   description seen for a tool under a registration version is
 *   baselined (its sha256); a later sighting that differs marks the
 *   tool `changed`, and the broker pauses its calls until a human
 *   acknowledges the change (the CLI's `grist mcp upstream ack`, or
 *   the state functions here). A registration version bump (a new
 *   object id for the chain) re-baselines from scratch. The state
 *   lives in `.grist/mcp-upstream.json` beside the audit trail, and
 *   transitions are reported to the gateway (best effort, when this
 *   machine is signed in) so the change shows in the team's
 *   dashboard: the endpoint and the gateway are different
 *   processes, and the report is the bridge.
 *
 * - The upstream client: the smallest MCP client the broker needs
 *   (initialize, tools/list, tools/call) over the two v1 transports
 *   (D-MCPG6): stdio child processes owned by the endpoint, and
 *   stateless streamable HTTP. It is hand-rolled for the same
 *   reason the endpoint core is (see mcp-server.ts): this package
 *   carries no runtime dependencies, and the repo's SDK client
 *   stack is a dependency of @opencode/core, not of Grist's
 *   packages. Its semantics follow that client where they matter:
 *   a stdio server is spawned with the host environment extended
 *   by the declared variables, its process group is killed on
 *   close, and a remote session id, once issued, rides subsequent
 *   requests. The broker takes the connection as an injected
 *   dependency, so a fuller client can replace this one without
 *   touching policy.
 */

export type McpUpstreamToolInfo = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type McpUpstreamConnection = {
  listTools(): Promise<McpUpstreamToolInfo[]>
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult>
  close(): Promise<void>
}

/** Resolve the values of declared env NAMES from this machine's environment. Absent names stay absent. */
export function resolveDeclaredEnv(
  names: string[],
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const resolved: Record<string, string> = {}
  for (const name of names) {
    const value = source[name]
    if (value !== undefined) resolved[name] = value
  }
  return resolved
}

// ---------------------------------------------------------------------------
// Seen-description state

export type McpToolDescriptionState = {
  /** sha256 of the acknowledged (baselined) description. */
  hash: string
  /** sha256 of the most recently seen description. */
  seen_hash: string
  status: "current" | "changed"
  first_seen_at: number
  changed_at?: number
  acknowledged_at?: number
}

export type McpServerDescriptionState = {
  container: string
  name: string
  registration_id: string
  updated_at: number
  tools: Record<string, McpToolDescriptionState>
}

export type McpUpstreamState = {
  servers: Record<string, McpServerDescriptionState>
}

export function mcpUpstreamStatePath(cwd: string): string {
  return process.env.GRIST_MCP_UPSTREAM_PATH ?? path.join(cwd, ".grist", "mcp-upstream.json")
}

export function loadMcpUpstreamState(cwd: string): McpUpstreamState {
  try {
    const parsed = JSON.parse(fs.readFileSync(mcpUpstreamStatePath(cwd), "utf8")) as Partial<McpUpstreamState>
    return { servers: parsed && typeof parsed.servers === "object" && parsed.servers ? parsed.servers : {} }
  } catch {
    return { servers: {} }
  }
}

function saveMcpUpstreamState(cwd: string, state: McpUpstreamState): void {
  const file = mcpUpstreamStatePath(cwd)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + "\n")
}

export function hashToolDescription(description: string): string {
  return createHash("sha256").update(description).digest("hex")
}

function stateKey(container: string, name: string): string {
  return `${container}/${name}`
}

export type ToolDescriptionCheck = {
  tool: string
  status: "current" | "changed"
  /** Why the tool is changed, when it newly changed at this sighting. */
  change?: "description" | "new"
  /** True when this sighting is the one that detected the change. */
  detected: boolean
  baselineHash: string
  seenHash: string
}

/**
 * Judge one sighting of a server's tool descriptions against the
 * recorded state, persisting the outcome. First sight under a
 * registration version baselines every tool as current. A tool
 * whose description differs from its baseline is `changed` (and
 * stays changed, baseline untouched, until acknowledged); a tool
 * never seen under this registration version is changed-as-new.
 * Tools the server no longer offers are pruned from the record.
 */
export function checkToolDescriptions(
  cwd: string,
  input: {
    container: string
    name: string
    registrationId: string
    tools: { name: string; description: string }[]
    now?: number
  },
): { entry: McpServerDescriptionState; checks: ToolDescriptionCheck[]; baselined: boolean } {
  const now = input.now ?? Date.now()
  const state = loadMcpUpstreamState(cwd)
  const key = stateKey(input.container, input.name)
  const existing = state.servers[key]
  const baselined = !existing || existing.registration_id !== input.registrationId
  const entry: McpServerDescriptionState =
    existing && !baselined
      ? existing
      : {
          container: input.container,
          name: input.name,
          registration_id: input.registrationId,
          updated_at: now,
          tools: {},
        }
  const checks: ToolDescriptionCheck[] = []
  const seen = new Set<string>()
  for (const tool of input.tools) {
    seen.add(tool.name)
    const seenHash = hashToolDescription(tool.description)
    const prior = entry.tools[tool.name]
    if (!prior) {
      entry.tools[tool.name] = {
        hash: seenHash,
        seen_hash: seenHash,
        status: baselined ? "current" : "changed",
        first_seen_at: now,
        ...(baselined ? {} : { changed_at: now }),
      }
      checks.push({
        tool: tool.name,
        status: baselined ? "current" : "changed",
        ...(baselined ? {} : { change: "new" as const }),
        detected: !baselined,
        baselineHash: seenHash,
        seenHash,
      })
      continue
    }
    prior.seen_hash = seenHash
    if (seenHash !== prior.hash && prior.status !== "changed") {
      prior.status = "changed"
      prior.changed_at = now
      checks.push({
        tool: tool.name,
        status: "changed",
        change: "description",
        detected: true,
        baselineHash: prior.hash,
        seenHash,
      })
    } else {
      checks.push({
        tool: tool.name,
        status: prior.status,
        detected: false,
        baselineHash: prior.hash,
        seenHash,
      })
    }
  }
  for (const name of Object.keys(entry.tools)) {
    if (!seen.has(name)) delete entry.tools[name]
  }
  entry.updated_at = now
  state.servers[key] = entry
  saveMcpUpstreamState(cwd, state)
  return { entry, checks, baselined }
}

/**
 * Acknowledge one tool's changed description: the seen description
 * becomes the baseline and calls resume. Returns the updated entry,
 * or undefined when there is no changed tool by that name (nothing
 * to acknowledge is not an error, but it is not an ack either).
 */
export function acknowledgeToolDescription(
  cwd: string,
  input: { container: string; name: string; tool: string; now?: number },
): McpServerDescriptionState | undefined {
  const now = input.now ?? Date.now()
  const state = loadMcpUpstreamState(cwd)
  const entry = state.servers[stateKey(input.container, input.name)]
  const tool = entry?.tools[input.tool]
  if (!entry || !tool || tool.status !== "changed") return undefined
  tool.hash = tool.seen_hash
  tool.status = "current"
  tool.acknowledged_at = now
  delete tool.changed_at
  entry.updated_at = now
  saveMcpUpstreamState(cwd, state)
  return entry
}

/** The recorded description state for one server, if the endpoint has seen it. */
export function mcpServerDescriptionState(
  cwd: string,
  container: string,
  name: string,
): McpServerDescriptionState | undefined {
  return loadMcpUpstreamState(cwd).servers[stateKey(container, name)]
}

// ---------------------------------------------------------------------------
// Gateway status reporting (the dashboard bridge)

/**
 * Report one server's description state to the gateway, best
 * effort: the dashboard reads the gateway's copy, and a machine
 * that is offline or signed out simply does not report (its local
 * state remains the authority for pausing). Hashes and statuses
 * only, the same shape the gateway validates.
 */
export async function reportMcpUpstreamStatus(
  cwd: string,
  entry: McpServerDescriptionState,
  deps: { loadInviteConfig?: () => InviteConfig | undefined; fetch?: typeof fetch } = {},
): Promise<boolean> {
  const config = (deps.loadInviteConfig ?? loadInviteConfig)()
  if (!config) return false
  const doFetch = deps.fetch ?? fetch
  try {
    const response = await doFetch(`${config.gatewayUrl.replace(/\/+$/, "")}/v1/team-objects/mcp-status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...gatewayAuthHeaders(config) },
      body: JSON.stringify({
        container: entry.container,
        name: entry.name,
        registration_id: entry.registration_id,
        tools: Object.entries(entry.tools).map(([tool, toolState]) => ({
          tool,
          description_hash: toolState.hash,
          seen_hash: toolState.seen_hash,
          status: toolState.status,
        })),
      }),
    })
    return response.ok
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// The upstream client

const STARTUP_TIMEOUT_MS = 30_000
const CALL_TIMEOUT_MS = 10 * 60_000

type JsonRpcPending = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function mapCallToolResult(result: unknown): McpToolCallResult {
  if (!isRecord(result) || !Array.isArray(result.content)) {
    return { content: [{ type: "text", text: JSON.stringify(result ?? null) }], isError: true }
  }
  const content = result.content.flatMap((part): { type: "text"; text: string }[] => {
    if (!isRecord(part)) return []
    if (part.type === "text" && typeof part.text === "string") return [{ type: "text", text: part.text }]
    if (part.type === "resource" && isRecord(part.resource) && typeof part.resource.text === "string") {
      return [{ type: "text", text: part.resource.text }]
    }
    if (part.type === "resource_link" && typeof part.uri === "string") {
      return [{ type: "text", text: part.uri }]
    }
    // Media and other part kinds are not forwarded as bytes through
    // the broker's text result shape in v1; the part is named, not
    // dropped silently.
    return [
      {
        type: "text" as const,
        text: `[${typeof part.type === "string" ? part.type : "unknown"} content from the upstream server is not forwarded by the broker in v1]`,
      },
    ]
  })
  return { content, ...(result.isError === true ? { isError: true } : {}) }
}

function mapToolList(result: unknown): McpUpstreamToolInfo[] {
  if (!isRecord(result) || !Array.isArray(result.tools)) return []
  return result.tools.flatMap((tool): McpUpstreamToolInfo[] => {
    if (!isRecord(tool) || typeof tool.name !== "string") return []
    return [
      {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : { type: "object" },
      },
    ]
  })
}

class StdioUpstreamConnection implements McpUpstreamConnection {
  private child: ChildProcess
  private pending = new Map<number, JsonRpcPending>()
  private nextId = 1
  private buffer = ""
  private stderrTail = ""
  private closed = false

  private constructor(child: ChildProcess) {
    this.child = child
    child.stdout?.setEncoding("utf-8")
    child.stdout?.on("data", (chunk: string) => this.onData(chunk))
    child.stderr?.setEncoding("utf-8")
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-1000)
    })
    child.on("error", (error) => this.failAll(new Error(`upstream server process error: ${error.message}`)))
    child.on("exit", (code) => {
      if (!this.closed) {
        this.failAll(
          new Error(
            `upstream server exited (code ${code ?? "unknown"})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`,
          ),
        )
      }
    })
  }

  static async connect(
    command: string[],
    env: Record<string, string>,
    cwd: string,
  ): Promise<StdioUpstreamConnection> {
    const child = spawn(command[0]!, command.slice(1), {
      cwd,
      env: { ...process.env, ...env },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    })
    const connection = new StdioUpstreamConnection(child)
    try {
      await connection.request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "grist", version: "0.0.0" },
      })
      connection.notify("notifications/initialized", {})
      return connection
    } catch (error) {
      await connection.close()
      throw error
    }
  }

  private onData(chunk: string) {
    this.buffer += chunk
    const lines = this.buffer.split("\n")
    this.buffer = lines.pop() ?? ""
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (!isRecord(parsed) || typeof parsed.id !== "number") continue
      const pending = this.pending.get(parsed.id)
      if (!pending) continue
      this.pending.delete(parsed.id)
      clearTimeout(pending.timer)
      if (isRecord(parsed.error)) {
        pending.reject(new Error(`upstream error ${String(parsed.error.code)}: ${String(parsed.error.message)}`))
      } else {
        pending.resolve(parsed.result)
      }
    }
  }

  private failAll(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = STARTUP_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("upstream connection is closed"))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`upstream request timed out: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    })
  }

  private notify(method: string, params: Record<string, unknown>) {
    if (this.closed) return
    this.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")
  }

  async listTools(): Promise<McpUpstreamToolInfo[]> {
    return mapToolList(await this.request("tools/list", {}))
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    return mapCallToolResult(await this.request("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS))
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.failAll(new Error("upstream connection closed"))
    const child = this.child
    try {
      child.stdin?.end()
    } catch {
      // already gone
    }
    const exited = new Promise<boolean>((resolve) => {
      if (child.exitCode !== null) return resolve(true)
      child.once("exit", () => resolve(true))
      setTimeout(() => resolve(false), 1000)
    })
    if (await exited) return
    try {
      process.kill(-child.pid!, "SIGTERM")
    } catch {
      child.kill("SIGTERM")
    }
    const terminated = new Promise<boolean>((resolve) => {
      if (child.exitCode !== null) return resolve(true)
      child.once("exit", () => resolve(true))
      setTimeout(() => resolve(false), 1000)
    })
    if (await terminated) return
    try {
      process.kill(-child.pid!, "SIGKILL")
    } catch {
      child.kill("SIGKILL")
    }
  }
}

class HttpUpstreamConnection implements McpUpstreamConnection {
  private sessionId: string | undefined
  private nextId = 1
  private closed = false

  private constructor(
    private url: string,
    private headers: Record<string, string>,
  ) {}

  static async connect(
    url: string,
    headers: Record<string, string>,
  ): Promise<HttpUpstreamConnection> {
    const connection = new HttpUpstreamConnection(url, headers)
    try {
      await connection.request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "grist", version: "0.0.0" },
      })
      await connection.notify("notifications/initialized", {})
      return connection
    } catch (error) {
      await connection.close()
      throw error
    }
  }

  private async post(message: Record<string, unknown>): Promise<unknown> {
    const response = await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...this.headers,
        ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
      },
      body: JSON.stringify(message),
    })
    const session = response.headers.get("mcp-session-id")
    if (session) this.sessionId = session
    if (!response.ok) throw new Error(`upstream HTTP ${response.status}`)
    const contentType = response.headers.get("content-type") ?? ""
    if (contentType.includes("text/event-stream")) {
      const text = await response.text()
      let found: unknown
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue
        try {
          const parsed = JSON.parse(line.slice(5).trim()) as unknown
          if (isRecord(parsed) && parsed.id === message.id) found = parsed
        } catch {
          // not a data line we can use
        }
      }
      return found
    }
    if (response.status === 202 || response.status === 204) return undefined
    return (await response.json()) as unknown
  }

  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) throw new Error("upstream connection is closed")
    const id = this.nextId++
    const response = await this.post({ jsonrpc: "2.0", id, method, params })
    if (!isRecord(response)) throw new Error(`upstream ${method}: no response`)
    if (isRecord(response.error)) {
      throw new Error(`upstream error ${String(response.error.code)}: ${String(response.error.message)}`)
    }
    return response.result
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    try {
      await this.post({ jsonrpc: "2.0", method, params })
    } catch {
      // A notification the server refuses does not undo the handshake.
    }
  }

  async listTools(): Promise<McpUpstreamToolInfo[]> {
    return mapToolList(await this.request("tools/list", {}))
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    return mapCallToolResult(await this.request("tools/call", { name, arguments: args }))
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (!this.sessionId) return
    try {
      await fetch(this.url, {
        method: "DELETE",
        headers: { ...this.headers, "Mcp-Session-Id": this.sessionId },
      })
    } catch {
      // Session termination is best effort; servers expire sessions.
    }
  }
}

/**
 * Connect to one registered upstream server. Credential values come
 * from `env` (already resolved from this machine's environment by
 * the caller): a stdio server receives them in its process
 * environment; a remote server receives the single declared value,
 * when exactly one name is declared and it resolved, as a Bearer
 * credential. A remote registration declaring several names sends
 * none of them in v1: multi-header auth belongs to the gateway's
 * provider key flows (S-MCPG4), and guessing header names would be
 * inventing a credential format.
 */
export async function connectMcpUpstream(
  registration: McpServerRegistration,
  input: { env: Record<string, string>; cwd: string },
): Promise<McpUpstreamConnection> {
  if (registration.transport.type === "stdio") {
    return StdioUpstreamConnection.connect(registration.transport.command, input.env, input.cwd)
  }
  const names = Object.keys(input.env)
  const headers: Record<string, string> =
    names.length === 1 ? { Authorization: `Bearer ${input.env[names[0]!]}` } : {}
  return HttpUpstreamConnection.connect(registration.transport.url, headers)
}
