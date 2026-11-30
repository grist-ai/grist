import fs from "node:fs"
import path from "node:path"
import {
  containerForDirectory,
  TEAM_GLOBAL_CONTAINER,
  teamGlobalObjectsRoot,
  teamObjectsRoot,
} from "./memory/team-objects.js"
import { loadTeamSyncState, type TeamSyncState } from "./memory/team-sync.js"

/**
 * Upstream MCP server registrations, the client mirror (MCP/skills
 * gateway spec §4.5, S-MCPG3). The gateway's `mcp-servers.ts` is the
 * authority at push time; this module is kept in step with it: the
 * same parser, so a registration the local publish path accepts is
 * the registration the gateway admits, plus the pieces only the
 * local side needs — the conservative effects classifier for
 * undeclared tools (spec §5 rule 4), the endpoint's tool
 * namespacing, and loading registrations from the local team mirror.
 *
 * A registration never carries a credential value (D-MCPG2): it
 * declares environment variable NAMES, and values are resolved on
 * the machine that runs the server at spawn or dial time (see
 * mcp-upstream.ts). The parser refuses the fields a value would
 * ride in on, exactly as the gateway's does.
 */

export const MCP_EFFECTS_CLASSES = [
  "read",
  "write_local",
  "write_external",
  "send",
  "deploy",
  "spend",
] as const
export type McpEffectsClass = (typeof MCP_EFFECTS_CLASSES)[number]

/** The cross-boundary classes (spec §5, aligned with the D6 list): calls in these classes park before executing. */
export const MCP_CROSS_BOUNDARY_CLASSES: readonly McpEffectsClass[] = [
  "write_external",
  "send",
  "deploy",
  "spend",
]

export function isCrossBoundaryEffects(effects: McpEffectsClass): boolean {
  return MCP_CROSS_BOUNDARY_CLASSES.includes(effects)
}

export type McpServerTransport =
  | { type: "stdio"; command: string[] }
  | { type: "remote"; url: string }

export type McpServerRegistration = {
  version: 1
  transport: McpServerTransport
  capabilities: string[]
  /** Environment variable NAMES only. Values never travel. */
  env: string[]
  tools?: Record<string, { effects: McpEffectsClass }>
  version_pin?: string
}

const MAX_CAPABILITIES = 32
const CAPABILITY_TAG = /^[a-z][a-z0-9_.]*$/
const MAX_ENV_NAMES = 32
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_TOOL_DECLARATIONS = 128
const MAX_COMMAND_PARTS = 16
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

const VALUE_CARRYING_KEYS = new Set([
  "env_values",
  "envvalues",
  "values",
  "credentials",
  "credential",
  "headers",
  "header",
  "api_key",
  "apikey",
  "api-key",
  "token",
  "access_token",
  "refresh_token",
  "password",
  "secret",
  "client_secret",
  "private_key",
  "auth",
  "authorization",
  "bearer",
  "cookie",
  "cookies",
])

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function hasValueCarryingKey(object: Record<string, unknown>): boolean {
  return Object.keys(object).some((key) => VALUE_CARRYING_KEYS.has(key.toLowerCase()))
}

function stringList(
  value: unknown,
  max: number,
  pattern: RegExp,
  maxLength: number,
): string[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > maxLength) return undefined
    if (!pattern.test(entry) || CONTROL_CHARS.test(entry)) return undefined
    if (seen.has(entry)) return undefined
    seen.add(entry)
  }
  return value as string[]
}

/** Parse and validate a registration body; undefined for any shape failure. Mirror of the gateway parser. */
export function parseMcpServerRegistration(body: string): McpServerRegistration | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  const definition = record(parsed)
  if (!definition) return undefined
  if (definition.version !== undefined && definition.version !== 1) return undefined
  if (hasValueCarryingKey(definition)) return undefined

  const transportRaw = record(definition.transport)
  if (!transportRaw || hasValueCarryingKey(transportRaw)) return undefined
  let transport: McpServerTransport
  if (transportRaw.type === "stdio") {
    const command = stringList(transportRaw.command, MAX_COMMAND_PARTS, /.*/, 512)
    if (!command || command.length === 0) return undefined
    transport = { type: "stdio", command }
  } else if (transportRaw.type === "remote") {
    const url = transportRaw.url
    if (typeof url !== "string" || url.length === 0 || url.length > 2048 || CONTROL_CHARS.test(url)) {
      return undefined
    }
    if (!URL.canParse(url)) return undefined
    const parsedUrl = new URL(url)
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return undefined
    if (parsedUrl.username || parsedUrl.password) return undefined
    transport = { type: "remote", url }
  } else {
    return undefined
  }

  const capabilities = stringList(definition.capabilities, MAX_CAPABILITIES, CAPABILITY_TAG, 64)
  if (!capabilities || capabilities.length === 0) return undefined

  const env = definition.env === undefined ? [] : stringList(definition.env, MAX_ENV_NAMES, ENV_NAME, 128)
  if (!env) return undefined

  let tools: Record<string, { effects: McpEffectsClass }> | undefined
  if (definition.tools !== undefined) {
    const toolsRaw = record(definition.tools)
    if (!toolsRaw) return undefined
    const entries = Object.entries(toolsRaw)
    if (entries.length > MAX_TOOL_DECLARATIONS) return undefined
    tools = {}
    for (const [name, declarationRaw] of entries) {
      if (name.length === 0 || name.length > 128 || CONTROL_CHARS.test(name)) return undefined
      const declaration = record(declarationRaw)
      if (!declaration) return undefined
      const effects = declaration.effects
      if (typeof effects !== "string" || !(MCP_EFFECTS_CLASSES as readonly string[]).includes(effects)) {
        return undefined
      }
      tools[name] = { effects: effects as McpEffectsClass }
    }
  }

  let versionPin: string | undefined
  if (definition.version_pin !== undefined) {
    const pin = definition.version_pin
    if (typeof pin !== "string" || pin.length === 0 || pin.length > 128 || CONTROL_CHARS.test(pin)) {
      return undefined
    }
    versionPin = pin
  }

  return {
    version: 1,
    transport,
    capabilities,
    env,
    ...(tools && Object.keys(tools).length > 0 ? { tools } : {}),
    ...(versionPin !== undefined ? { version_pin: versionPin } : {}),
  }
}

/** Whether a registration body parses — validateTeamObject's shape check for the kind. */
export function mcpServerDefinitionValid(body: string): boolean {
  return parseMcpServerRegistration(body) !== undefined
}

/**
 * The conservative classifier for undeclared upstream tools (spec
 * §5 rule 4). It reads the tool's name and description as word
 * tokens and applies the first matching rule, most dangerous first:
 *
 * 1. Money words (pay, purchase, checkout, charge, refund, billing,
 *    subscribe) classify as `spend`.
 * 2. Release words (deploy, deployment, rollout, release, publish
 *    to a named environment reads the same way) classify `deploy`.
 * 3. Outbound communication words (send, email, mail, notify, sms,
 *    dm, tweet, reply, forward) classify `send`.
 * 4. Any other mutation verb (create, update, delete, write, edit,
 *    add, upload, set, move, close, merge, approve, ...) classifies
 *    `write_external`: an upstream server's writes land on some
 *    external system by construction, never inside the run's own
 *    environment, so an undeclared write is never `write_local`.
 * 5. Pure read verbs (get, list, read, search, find, fetch, lookup,
 *    query, describe, show, view, check, status, count) with no
 *    signal above classify `read`.
 * 6. No signal at all classifies `write_external`. An unknown tool
 *    is treated as a cross-boundary write until the team declares
 *    otherwise in the registration: optimistic defaults are how
 *    gateways get people hurt.
 *
 * Any cross-boundary signal beats a read signal in the same text:
 * `get_payment_methods` is about money before it is about reading.
 * The classifier is deliberately crude; the registration's
 * declaration is the precise instrument, and undeclared tools are
 * marked undeclared wherever they are listed.
 */
const SPEND_TOKENS = new Set([
  "pay",
  "payment",
  "payments",
  "purchase",
  "buy",
  "checkout",
  "charge",
  "refund",
  "billing",
  "bill",
  "subscribe",
  "subscription",
  "donate",
  "tip",
])
const DEPLOY_TOKENS = new Set(["deploy", "deployment", "rollout", "release", "ship", "promote"])
const SEND_TOKENS = new Set([
  "send",
  "email",
  "mail",
  "notify",
  "notification",
  "notifications",
  "sms",
  "dm",
  "tweet",
  "reply",
  "forward",
  "announce",
  "broadcast",
])
const WRITE_TOKENS = new Set([
  "create",
  "update",
  "delete",
  "remove",
  "write",
  "edit",
  "add",
  "insert",
  "upload",
  "set",
  "put",
  "patch",
  "modify",
  "move",
  "rename",
  "archive",
  "close",
  "open",
  "merge",
  "approve",
  "assign",
  "invite",
  "post",
  "comment",
  "react",
  "like",
  "follow",
  "join",
  "leave",
  "start",
  "stop",
  "cancel",
  "run",
  "execute",
  "trigger",
  "schedule",
  "book",
  "order",
])
const READ_TOKENS = new Set([
  "get",
  "list",
  "read",
  "search",
  "find",
  "fetch",
  "lookup",
  "query",
  "describe",
  "show",
  "view",
  "check",
  "status",
  "count",
  "load",
  "download",
  "export",
  "inspect",
  "browse",
  "history",
  "info",
  "details",
  "profile",
])

function wordTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 0),
  )
}

export function classifyUpstreamToolEffects(tool: { name: string; description?: string }): McpEffectsClass {
  const tokens = wordTokens(`${tool.name} ${tool.description ?? ""}`)
  const any = (set: Set<string>) => [...set].some((token) => tokens.has(token))
  if (any(SPEND_TOKENS)) return "spend"
  if (any(DEPLOY_TOKENS)) return "deploy"
  if (any(SEND_TOKENS)) return "send"
  if (any(WRITE_TOKENS)) return "write_external"
  if (any(READ_TOKENS)) return "read"
  return "write_external"
}

/** A tool's effective class and where it came from: the registration's declaration wins; the classifier is the fallback. */
export function upstreamToolEffects(
  registration: McpServerRegistration,
  tool: { name: string; description?: string },
): { effects: McpEffectsClass; declared: boolean } {
  const declared = registration.tools?.[tool.name]?.effects
  if (declared) return { effects: declared, declared: true }
  return { effects: classifyUpstreamToolEffects(tool), declared: false }
}

/**
 * The endpoint namespace for one brokered tool (spec §4.5): the
 * server's name, sanitized to the characters MCP clients accept in
 * tool names, two underscores, then the tool's own name. Because the
 * prefix is the registration's name, two servers offering a `search`
 * tool never collide, and a different server can never answer under
 * this server's prefix.
 */
/** The sanitized server prefix brokered tool names carry. */
export function mcpServerToolPrefix(server: string): string {
  return server.replace(/[^a-zA-Z0-9_-]/g, "-")
}

export function brokeredToolName(server: string, tool: string): string {
  return `${mcpServerToolPrefix(server)}__${tool}`
}

/** The server prefix a brokered tool name carries, if it is one. */
export function brokeredToolServerPrefix(name: string): string | undefined {
  const index = name.indexOf("__")
  if (index <= 0) return undefined
  return name.slice(0, index)
}

export type LoadedMcpServer = {
  container: string
  name: string
  /** The team object id of the registration version in force; a body hash when only a file is known. */
  registrationId: string
  registration: McpServerRegistration
}

/**
 * Every registration the local mirror holds, from the local team
 * mirror: the sync journal's queued wires first (authored here, not
 * yet pushed), then the materialized files under `.grist/team/` and
 * `.grist/team-global/`. Registrations are per (container, name): a
 * container's own registration and a team-global one of the same
 * name are different registrations, and both load. Which of them a
 * given caller is served is the broker's call (a token sees only
 * its container's; the owner sees their own container's winning
 * over team-global on a name conflict). A body that does not parse
 * is skipped, never fatal.
 */
export function mcpServerRegistrationsFromState(state: TeamSyncState, cwd: string): LoadedMcpServer[] {
  const own = containerForDirectory(cwd)
  const byKey = new Map<string, LoadedMcpServer>()
  const add = (entry: LoadedMcpServer) => {
    const key = `${entry.container}:${entry.name}`
    if (!byKey.has(key)) byKey.set(key, entry)
  }
  if (state.enabled) {
    const superseded = new Set(
      state.objects.pending.map((wire) => wire.supersedes).filter((id): id is string => typeof id === "string"),
    )
    const latest = new Map<string, (typeof state.objects.pending)[number]>()
    for (const wire of state.objects.pending) {
      if (wire.kind !== "mcp_server" || superseded.has(wire.id)) continue
      latest.set(`${wire.container}:${wire.name}`, wire)
    }
    for (const wire of latest.values()) {
      const registration = parseMcpServerRegistration(wire.body)
      if (registration) add({ container: wire.container, name: wire.name, registrationId: wire.id, registration })
    }
  }
  const files: { root: string; container: string }[] = [
    { root: teamGlobalObjectsRoot(cwd), container: TEAM_GLOBAL_CONTAINER },
    { root: teamObjectsRoot(cwd), container: own },
  ]
  for (const { root, container } of files) {
    const dir = path.join(root, "mcp_server")
    let names: string[] = []
    try {
      names = fs.readdirSync(dir).filter((file) => file.endsWith(".json"))
    } catch {
      names = []
    }
    for (const file of names) {
      const name = file.replace(/\.json$/, "")
      let body: string
      try {
        body = fs.readFileSync(path.join(dir, file), "utf-8")
      } catch {
        continue
      }
      const registration = parseMcpServerRegistration(body)
      if (!registration) continue
      const manifest = Object.values(state.objects.manifest).find(
        (entry) => entry.kind === "mcp_server" && entry.container === container && entry.name === name,
      )
      add({ container, name, registrationId: manifest?.id ?? `file:${name}`, registration })
    }
  }
  return [...byKey.values()].toSorted((a, b) =>
    a.name === b.name ? (a.container < b.container ? -1 : 1) : a.name < b.name ? -1 : 1,
  )
}

/** Load the registrations for this directory from the local team sync state. */
export async function loadMcpServerRegistrations(cwd: string): Promise<LoadedMcpServer[]> {
  const state = await loadTeamSyncState(cwd).catch(() => undefined)
  if (!state) return []
  return mcpServerRegistrationsFromState(state, cwd)
}
