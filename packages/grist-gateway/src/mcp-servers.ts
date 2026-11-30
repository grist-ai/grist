/**
 * Upstream MCP server registrations (MCP/skills gateway spec §4.5,
 * slice S-MCPG3): a team filesystem kind, `mcp_server`, declaring an
 * MCP server the local endpoint may broker to the team's agents.
 *
 * A registration is data, never a credential (decision D-MCPG2): it
 * names a transport (a stdio command, or a remote URL), capability
 * tags, a per-tool effects declaration where the team knows one
 * (spec §5), a version pin where the transport allows one, and the
 * NAMES of the environment variables the server needs. Values are
 * resolved on the machine that runs the server, from that machine's
 * environment; they are never in the object, never in the store,
 * never in the audit trail. Two guards hold that line here: the
 * gateway-wide secrets scan runs over every pushed body (a value
 * shaped like a known credential is rejected as `secret_detected`),
 * and this parser refuses the fields a value would ride in on
 * (headers, env value maps, token or password fields) outright,
 * because a registration has no legitimate field that holds one.
 *
 * Branching: registrations are governing configuration, like
 * listeners, workflows and bots, so the kind stays single-line (it
 * is not in the branchable allowlist): the current head is the
 * registration every broker enforces.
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

export type McpServerTransport =
  | { type: "stdio"; command: string[] }
  | { type: "remote"; url: string }

export type McpServerRegistration = {
  version: 1
  transport: McpServerTransport
  /** Capability tags, same rule as an agent adapter's (S-UNI1). */
  capabilities: string[]
  /** Environment variable NAMES only. Values never travel. */
  env: string[]
  /** Per-tool effects declarations, where the team knows them. */
  tools?: Record<string, { effects: McpEffectsClass }>
  /** A package version or digest pin, where the transport allows one. */
  version_pin?: string
}

const MAX_CAPABILITIES = 32
const CAPABILITY_TAG = /^[a-z][a-z0-9_.]*$/
const MAX_ENV_NAMES = 32
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_TOOL_DECLARATIONS = 128
const MAX_COMMAND_PARTS = 16
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/**
 * Fields a credential value would ride in on. A registration never
 * legitimately holds any of these: headers and env values are how
 * an author would smuggle a live secret past the names-only rule,
 * so their presence is a shape failure, not an ignored extra key.
 */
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

/**
 * Parse and validate a registration body. Returns undefined for any
 * shape failure; admission reports them all as one `invalid_schema`
 * reason, matching the other definition kinds. Unknown extra keys
 * are ignored (later fields should not make a stored registration
 * inadmissible today), except the value-carrying keys above, whose
 * presence is itself the failure.
 */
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
