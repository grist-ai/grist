/**
 * Actors (universal interface spec v1, slice S-UNI1): the gateway-side
 * domain module for the `adapter` block on an `agent_definition`
 * filesystem object — the external-agent registration (§4.2).
 *
 * An external agent is not a new store or a new kind. Its registration
 * extends the existing `agent_definition` object: the definition's body
 * stays its system prompt, and the adapter block rides in metadata
 * alongside the rest of the definition's config — naming the
 * integration tier, the driver that satisfies the adapter contract
 * (§5), the executable to invoke where there is one, its capability
 * tags, and its cost class. Registrations live in the same filesystem,
 * so they inherit versioning, branching, RBAC, and audit, exactly as
 * the spec intends (D-UNI2).
 *
 * A registration is not a credential. It records how to invoke an
 * agent on a given machine, never the credential itself: credentials
 * stay where the provider put them. Admission (in http.ts) validates
 * the block through `parseAgentAdapter` when it is present; a
 * definition without one is an ordinary native definition, unchanged.
 */

export type AdapterTier = "local_cli" | "remote_api" | "mcp"

export type AdapterDriver =
  | "grist_native"
  | "claude_code"
  | "codex"
  | "opencode"
  | "hermes"
  | "openclaw"
  | "cursor"
  | "grok_build"
  | "antigravity"
  | "acp"
  | "custom"

export type AdapterCostClass = "subscription_sunk" | "metered_api" | "local_free"

export type AgentAdapter = {
  tier: AdapterTier
  driver: AdapterDriver
  command?: string
  cost_class: AdapterCostClass
  capabilities: string[]
}

const ADAPTER_TIERS: AdapterTier[] = ["local_cli", "remote_api", "mcp"]

const ADAPTER_DRIVERS: AdapterDriver[] = [
  "grist_native",
  "claude_code",
  "codex",
  "opencode",
  "hermes",
  "openclaw",
  "cursor",
  "grok_build",
  "antigravity",
  "acp",
  "custom",
]

const ADAPTER_COST_CLASSES: AdapterCostClass[] = ["subscription_sunk", "metered_api", "local_free"]

/** Command cap: an executable name or short invocation, not a script. */
const MAX_COMMAND = 256
const MAX_CAPABILITIES = 32
const MAX_CAPABILITY = 64
/** Capability tags (§5.1): dotted lowercase names like `code.edit`. */
const CAPABILITY_TAG = /^[a-z][a-z0-9_.]*$/
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/**
 * Parse and validate an `adapter` block from an agent definition's
 * metadata. Returns undefined for any shape failure — admission
 * reports them all as one `invalid_adapter` reason. Unknown extra
 * keys are ignored, matching the bot parser's posture: the block is
 * the definition's own config surface, and fields a later slice
 * names should not make a stored registration inadmissible today.
 */
export function parseAgentAdapter(value: unknown): AgentAdapter | undefined {
  const adapter = record(value)
  if (!adapter) return undefined
  if (!ADAPTER_TIERS.includes(adapter.tier as AdapterTier)) return undefined
  if (!ADAPTER_DRIVERS.includes(adapter.driver as AdapterDriver)) return undefined
  if (!ADAPTER_COST_CLASSES.includes(adapter.cost_class as AdapterCostClass)) return undefined

  const command = parseCommand(adapter.command)
  if (adapter.command !== undefined && !command) return undefined

  const capabilities = parseCapabilities(adapter.capabilities)
  if (!capabilities) return undefined

  return {
    tier: adapter.tier as AdapterTier,
    driver: adapter.driver as AdapterDriver,
    ...(command ? { command } : {}),
    cost_class: adapter.cost_class as AdapterCostClass,
    capabilities,
  }
}

function parseCommand(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_COMMAND) return undefined
  if (CONTROL_CHARACTER.test(trimmed)) return undefined
  return trimmed
}

function parseCapabilities(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CAPABILITIES) {
    return undefined
  }
  const seen = new Set<string>()
  for (const tag of value) {
    if (typeof tag !== "string" || tag.length > MAX_CAPABILITY || !CAPABILITY_TAG.test(tag)) {
      return undefined
    }
    if (seen.has(tag)) return undefined
    seen.add(tag)
  }
  return value as string[]
}
