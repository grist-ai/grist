/**
 * Actor policy (universal interface spec v1 §9, slice S-UNI5): the
 * per-container governance object for external actors.
 *
 * A container's policy is a team filesystem object like everything
 * else the team shares: kind `actor_policy`, one canonical chain per
 * container under the fixed name `actor-policy`, body a JSON
 * document. It rides the object machinery on purpose — versioning,
 * the supersede chain, per-container RBAC on push and pull, and the
 * unified audit trail all come with the kind, and the pull stream is
 * what carries the policy to the machines that enforce it (the gate
 * and the run spine read their local mirror, never a live call).
 *
 * What the object governs, and only that:
 *
 * - `deny`: registration names that may not run on this container.
 * - `allow`: when present and non-empty, an allowlist — only the
 *   named registrations may run. `deny` always wins over `allow`.
 * - `metered_cap_usd`: one cap on recorded metered spend across all
 *   actors on this container. Subscription actors carry no
 *   Grist-visible spend (spec §9) and local-free actors spend
 *   nothing, so the cap binds metered actors only, and it is
 *   accounted from real recorded costs in graded outcomes — never
 *   from estimates. A metered run whose driver reported no cost
 *   contributes usage counts, not invented dollars.
 * - `deny_mcp_servers` / `deny_mcp_tools` / `deny_mcp_effects`
 *   (S-MCPG3, MCP spec §5 rule 3): the container's deny rules for
 *   brokered upstream MCP tools — a whole server, a single tool, or
 *   a whole effects class. The same object carries them because the
 *   policy chain is the container's one governance document; the
 *   local MCP endpoint enforces them, the gateway admits them.
 *
 * Enforcement boundary, stated plainly: policy is enforced by Grist
 * clients and surfaces (the gate's hard filter, the `grist run
 * --actor` refusal, the gateway's claim refusal for unattended
 * runs). It is governance plus audit, not a sandbox: the owner of a
 * machine can always run a CLI directly, outside Grist, and no
 * policy here pretends otherwise.
 */

export type ActorPolicy = {
  version: 1
  /** Allowlist, when the team wants one: only these registrations run. */
  allow?: string[]
  /** Denied registration names. Wins over `allow`. */
  deny: string[]
  /** Cap on total recorded metered spend (USD) across all actors on
   * the container. Absent means no cap. */
  metered_cap_usd?: number
  /** Brokered upstream MCP servers (S-MCPG3, MCP spec §5 rule 3)
   * denied to this container's callers, by registration name. A
   * denied server's tools are not listed to the container at all. */
  deny_mcp_servers?: string[]
  /** Single brokered tools denied to this container's callers, as
   * `<server>/<tool>`: the registration name, a slash, the tool's
   * own upstream name. */
  deny_mcp_tools?: string[]
  /** Whole effects classes of brokered tools denied to this
   * container's callers (MCP spec §5 rule 3). */
  deny_mcp_effects?: string[]
}

/** The one canonical chain name for a container's policy object. */
export const ACTOR_POLICY_OBJECT_NAME = "actor-policy"

const MAX_NAMES = 64
/** Registration names are filesystem object names (TEAM_OBJECT_NAME). */
const OBJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MAX_CAP_USD = 1_000_000
/** A denied brokered tool, `<server>/<tool>` (S-MCPG3). */
const MCP_TOOL_REF = /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** The brokered effects classes (MCP spec §5), mirrored here so the
 * policy document validates without importing the broker's module. */
const MCP_EFFECTS_CLASSES = ["read", "write_local", "write_external", "send", "deploy", "spend"]

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function nameList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_NAMES) return undefined
  const seen = new Set<string>()
  for (const name of value) {
    if (typeof name !== "string" || !OBJECT_NAME.test(name)) return undefined
    if (seen.has(name)) return undefined
    seen.add(name)
  }
  return value as string[]
}

/**
 * Parse and validate a policy body. Returns undefined for any shape
 * failure — admission reports them all as one `invalid_schema`
 * reason, matching the other definition kinds. Unknown extra keys
 * are ignored, matching the adapter block's posture: fields a later
 * slice names should not make a stored policy inadmissible today.
 */
export function parseActorPolicy(body: string): ActorPolicy | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  const definition = record(parsed)
  if (!definition) return undefined
  if (definition.version !== undefined && definition.version !== 1) return undefined

  const deny = definition.deny === undefined ? [] : nameList(definition.deny)
  if (!deny) return undefined
  const allow = definition.allow === undefined ? undefined : nameList(definition.allow)
  if (definition.allow !== undefined && !allow) return undefined

  let meteredCapUsd: number | undefined
  if (definition.metered_cap_usd !== undefined) {
    const cap = definition.metered_cap_usd
    if (typeof cap !== "number" || !Number.isFinite(cap) || cap < 0 || cap > MAX_CAP_USD) {
      return undefined
    }
    meteredCapUsd = cap
  }

  const denyMcpServers =
    definition.deny_mcp_servers === undefined ? undefined : nameList(definition.deny_mcp_servers)
  if (definition.deny_mcp_servers !== undefined && !denyMcpServers) return undefined
  let denyMcpTools: string[] | undefined
  if (definition.deny_mcp_tools !== undefined) {
    if (!Array.isArray(definition.deny_mcp_tools) || definition.deny_mcp_tools.length > MAX_NAMES) {
      return undefined
    }
    const seen = new Set<string>()
    for (const ref of definition.deny_mcp_tools) {
      if (typeof ref !== "string" || !MCP_TOOL_REF.test(ref) || seen.has(ref)) return undefined
      seen.add(ref)
    }
    denyMcpTools = definition.deny_mcp_tools as string[]
  }
  let denyMcpEffects: string[] | undefined
  if (definition.deny_mcp_effects !== undefined) {
    if (!Array.isArray(definition.deny_mcp_effects) || definition.deny_mcp_effects.length > MCP_EFFECTS_CLASSES.length) {
      return undefined
    }
    const seen = new Set<string>()
    for (const effects of definition.deny_mcp_effects) {
      if (typeof effects !== "string" || !MCP_EFFECTS_CLASSES.includes(effects) || seen.has(effects)) {
        return undefined
      }
      seen.add(effects)
    }
    denyMcpEffects = definition.deny_mcp_effects as string[]
  }

  return {
    version: 1,
    ...(allow && allow.length > 0 ? { allow } : {}),
    deny,
    ...(meteredCapUsd !== undefined ? { metered_cap_usd: meteredCapUsd } : {}),
    ...(denyMcpServers && denyMcpServers.length > 0 ? { deny_mcp_servers: denyMcpServers } : {}),
    ...(denyMcpTools && denyMcpTools.length > 0 ? { deny_mcp_tools: denyMcpTools } : {}),
    ...(denyMcpEffects && denyMcpEffects.length > 0 ? { deny_mcp_effects: denyMcpEffects } : {}),
  }
}

/**
 * Why this policy refuses the named actor, or undefined when the
 * actor may run. The reason is the sentence the surfaces show and
 * the decision records carry, so it names the rule that fired.
 */
export function actorPolicyDenial(policy: ActorPolicy, actorName: string): string | undefined {
  if (policy.deny.includes(actorName)) {
    return `actor ${actorName} is denied by team policy for this container`
  }
  if (policy.allow && policy.allow.length > 0 && !policy.allow.includes(actorName)) {
    return `actor ${actorName} is not on this container's team policy allowlist`
  }
  return undefined
}
