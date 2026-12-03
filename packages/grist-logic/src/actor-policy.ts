import fs from "node:fs"
import path from "node:path"
import type { AttestedRecord } from "./memory/attested.js"
import {
  buildActorPolicyObject,
  containerForDirectory,
  newTeamObjectId,
  publishTeamObject,
  TEAM_GLOBAL_CONTAINER,
  teamGlobalObjectsRoot,
  teamObjectsRoot,
  validateTeamObject,
  wireTeamObjectSupersedes,
  type TeamObjectDeps,
} from "./memory/team-objects.js"
import { loadTeamSyncState, type TeamSyncState } from "./memory/team-sync.js"
import type { MemoryRecord } from "./memory/types.js"

/**
 * S-UNI5 — actor policy, the client side (UNI spec §9).
 *
 * A container's actor policy is a team filesystem object (kind
 * `actor_policy`, canonical name `actor-policy`, JSON body): the
 * allow/deny governance and the one metered spend cap for the
 * container's actors. The gateway admits and stores it; this module
 * is the mirror every enforcing client reads — the parser (kept in
 * step with the gateway's `actor-policy.ts`; the gateway remains
 * the authority at push time), the local resolution from the team
 * mirror, and the metered-spend accounting the cap is judged from.
 *
 * Enforcement boundary, stated as the gateway states it: policy is
 * enforced by Grist clients and surfaces — the gate's hard filter,
 * the `grist run --actor` refusal, the claim refusal for unattended
 * runs. It is governance plus audit, not a sandbox against the
 * machine's owner, who can always run a CLI directly.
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
  /** Brokered upstream MCP servers denied to this container's
   * callers, by registration name (S-MCPG3, MCP spec §5 rule 3). */
  deny_mcp_servers?: string[]
  /** Single brokered tools denied to this container's callers, as
   * `<server>/<tool>`. */
  deny_mcp_tools?: string[]
  /** Whole effects classes of brokered tools denied to this
   * container's callers. */
  deny_mcp_effects?: string[]
}

/** The one canonical chain name for a container's policy object. */
export const ACTOR_POLICY_OBJECT_NAME = "actor-policy"

const MAX_NAMES = 64
const OBJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MAX_CAP_USD = 1_000_000
/** A denied brokered tool, `<server>/<tool>` (S-MCPG3). */
const MCP_TOOL_REF = /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** The brokered effects classes (MCP spec §5), mirrored so the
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

/** Parse and validate a policy body; undefined for any shape failure. Mirror of the gateway parser. */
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
    if (
      !Array.isArray(definition.deny_mcp_effects) ||
      definition.deny_mcp_effects.length > MCP_EFFECTS_CLASSES.length
    ) {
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
 * Why this policy denies one brokered upstream tool to the
 * container's callers (S-MCPG3, MCP spec §5 rule 3), or undefined
 * when the tool may be listed and called. Server denies are judged
 * by the caller too (a denied server's tools are not listed at
 * all); this covers the server, the single tool, and the class.
 */
export function mcpToolDenial(
  policy: ActorPolicy,
  input: { server: string; tool: string; effects: string },
): string | undefined {
  if (policy.deny_mcp_servers?.includes(input.server)) {
    return `MCP server ${input.server} is denied by team policy for this container`
  }
  if (policy.deny_mcp_tools?.includes(`${input.server}/${input.tool}`)) {
    return `tool ${input.tool} on MCP server ${input.server} is denied by team policy for this container`
  }
  if (policy.deny_mcp_effects?.includes(input.effects)) {
    return `tools of effects class ${input.effects} are denied by team policy for this container`
  }
  return undefined
}

/** Why this policy refuses the named actor, or undefined when the actor may run. */
export function actorPolicyDenial(policy: ActorPolicy, actorName: string): string | undefined {
  if (policy.deny.includes(actorName)) {
    return `actor ${actorName} is denied by team policy for this container`
  }
  if (policy.allow && policy.allow.length > 0 && !policy.allow.includes(actorName)) {
    return `actor ${actorName} is not on this container's team policy allowlist`
  }
  return undefined
}

export type LoadedActorPolicy = {
  policy: ActorPolicy
  /** The container the policy governs: this repo's own, or the team-global container. */
  container: string
}

/**
 * One container's actor policy from a sync state's queued wires
 * (S-MCPG3): the broker judges callers by the container they are
 * scoped to, which is not always this repo's own container, and the
 * materialized-file resolution in loadActorPolicy only knows this
 * repo's. The wire scan covers any container the journal holds: the
 * container's own latest live policy wire wins, then the
 * team-global one. Unparsable bodies are skipped, as everywhere.
 */
export function actorPolicyFromState(state: TeamSyncState, container: string): ActorPolicy | undefined {
  if (!state.enabled) return undefined
  const superseded = new Set(
    state.objects.pending.map((wire) => wire.supersedes).filter((id): id is string => typeof id === "string"),
  )
  for (const candidate of [container, TEAM_GLOBAL_CONTAINER]) {
    const wires = state.objects.pending.filter(
      (wire) =>
        wire.kind === "actor_policy" &&
        wire.name === ACTOR_POLICY_OBJECT_NAME &&
        wire.container === candidate &&
        !superseded.has(wire.id),
    )
    const policy = wires.at(-1) ? parseActorPolicy(wires.at(-1)!.body) : undefined
    if (policy) return policy
  }
  return undefined
}

/**
 * Resolve the actor policy governing this directory's container
 * from the local team mirror, in the same precedence the actor
 * spine resolves registrations: the sync journal's queued wires
 * first (authored here, not yet pushed), then the materialized
 * files under `.grist/team/` and `.grist/team-global/`. The repo's
 * own container's policy wins over the team-global one. A source
 * whose body does not parse is skipped, never fatal: a policy that
 * cannot be read does not silently deny.
 */
export async function loadActorPolicy(directory: string): Promise<LoadedActorPolicy | undefined> {
  const own = containerForDirectory(directory)
  const state = await loadTeamSyncState(directory).catch(() => undefined)
  if (state?.enabled) {
    const superseded = new Set(
      state.objects.pending.map((wire) => wire.supersedes).filter((id): id is string => typeof id === "string"),
    )
    for (const container of [own, TEAM_GLOBAL_CONTAINER]) {
      const wires = state.objects.pending.filter(
        (wire) =>
          wire.kind === "actor_policy" &&
          wire.name === ACTOR_POLICY_OBJECT_NAME &&
          wire.container === container &&
          !superseded.has(wire.id),
      )
      const latest = wires.at(-1)
      const policy = latest ? parseActorPolicy(latest.body) : undefined
      if (policy) return { policy, container }
    }
  }
  const files: { root: string; container: string }[] = [
    { root: teamObjectsRoot(directory), container: own },
    { root: teamGlobalObjectsRoot(directory), container: TEAM_GLOBAL_CONTAINER },
  ]
  for (const { root, container } of files) {
    const file = path.join(root, "actor_policy", `${ACTOR_POLICY_OBJECT_NAME}.json`)
    if (!fs.existsSync(file)) continue
    const policy = parseActorPolicy(fs.readFileSync(file, "utf-8"))
    if (policy) return { policy, container }
  }
  return undefined
}

/** The canonical JSON body for a policy: the parser's own field
 * order and omission rules, so a saved policy reads back identical. */
export function serializeActorPolicy(policy: ActorPolicy): string {
  return JSON.stringify({
    version: 1,
    ...(policy.allow && policy.allow.length > 0 ? { allow: policy.allow } : {}),
    deny: policy.deny,
    ...(policy.metered_cap_usd !== undefined ? { metered_cap_usd: policy.metered_cap_usd } : {}),
    ...(policy.deny_mcp_servers && policy.deny_mcp_servers.length > 0
      ? { deny_mcp_servers: policy.deny_mcp_servers }
      : {}),
    ...(policy.deny_mcp_tools && policy.deny_mcp_tools.length > 0 ? { deny_mcp_tools: policy.deny_mcp_tools } : {}),
    ...(policy.deny_mcp_effects && policy.deny_mcp_effects.length > 0
      ? { deny_mcp_effects: policy.deny_mcp_effects }
      : {}),
  })
}

export type ActorPolicySaveResult =
  | { ok: true; stored: boolean; container: string }
  | { ok: false; error: string }

/**
 * Save this directory's own-container actor policy through the same
 * publish path the CLI uses (S-UNI5): build the canonical team
 * object, wire its supersedes, validate it the way the gateway
 * will, then queue it and flush. The gateway remains the authority
 * (the account-holder check happens there at push time); a save
 * that cannot reach the gateway stays queued and governs locally
 * at once, because loadActorPolicy reads the journal first. Team
 * sync must be on for the project: the policy is a team object,
 * and with sync off there is no governed store to write to.
 */
export async function saveActorPolicy(
  directory: string,
  policy: ActorPolicy,
  deps?: TeamObjectDeps,
): Promise<ActorPolicySaveResult> {
  const body = serializeActorPolicy(policy)
  if (!parseActorPolicy(body))
    return { ok: false, error: "The policy document is not valid — check the actor names and the cap" }
  const state = await loadTeamSyncState(directory, deps).catch(() => undefined)
  if (!state) return { ok: false, error: "The team store could not be read for this project" }
  if (!state.enabled)
    return {
      ok: false,
      error: "Team sync is off for this project — the actor policy is a team object. Turn it on with: grist team-memory enable",
    }
  const container = containerForDirectory(directory)
  const built = buildActorPolicyObject({ content: body, container, id: newTeamObjectId() })
  const object = wireTeamObjectSupersedes(state.objects, built)
  const invalid = validateTeamObject(object)
  if (invalid) return { ok: false, error: `The gateway would reject this policy (${invalid})` }
  const { queue, push } = await publishTeamObject(directory, object, deps)
  if (queue === "rejected") {
    const reason =
      (await loadTeamSyncState(directory, deps).catch(() => undefined))?.objects.rejected[object.id]?.reason ??
      "rejected"
    return { ok: false, error: `The policy was held locally (${reason})` }
  }
  const gatewayRejection = (await loadTeamSyncState(directory, deps).catch(() => undefined))?.objects.rejected[
    object.id
  ]?.reason
  if (gatewayRejection) return { ok: false, error: `The gateway rejected this policy (${gatewayRejection})` }
  return { ok: true, stored: push.stored > 0, container }
}

export type MeteredSpend = {
  /** Total recorded metered spend in USD: real reported costs only. */
  spendUsd: number
  /** Graded metered runs, priced or not. */
  meteredRuns: number
  /** Metered runs whose driver reported no cost: they count as
   * usage, never as dollars — the cap cannot see their spend, and
   * this count is how that blind spot stays visible. */
  unpricedRuns: number
  inputTokens: number
  outputTokens: number
}

/**
 * Metered spend for one container from the graded outcome stores
 * (S-UNI2): the memory store's records and the attested store's
 * reports, both of which record an external run's cost class and —
 * when the driver reported one — its real cost and token counts at
 * capture time. Only `metered_api` runs count: subscription actors
 * carry no Grist-visible spend (spec §9) and local-free actors
 * spend nothing, so neither moves the cap. Records from before
 * cost recording existed carry no cost fields and count as
 * unpriced usage, honestly, rather than as zero spend.
 */
export function meteredSpendFromOutcomes(input: {
  records: readonly Pick<MemoryRecord, "container" | "metadata">[]
  attested: readonly Pick<AttestedRecord, "container" | "costClass" | "costUSD" | "inputTokens" | "outputTokens">[]
  container: string
}): MeteredSpend {
  let spendUsd = 0
  let meteredRuns = 0
  let unpricedRuns = 0
  let inputTokens = 0
  let outputTokens = 0
  const count = (costClass: string | undefined, cost: number | undefined, input: number | undefined, output: number | undefined) => {
    if (costClass !== "metered_api") return
    meteredRuns++
    if (cost !== undefined && Number.isFinite(cost)) spendUsd += cost
    else unpricedRuns++
    inputTokens += input ?? 0
    outputTokens += output ?? 0
  }
  for (const entry of input.records) {
    if (entry.container !== input.container) continue
    const metadata = entry.metadata ?? {}
    if (metadata.actor === undefined) continue
    count(
      metadata.cost_class,
      metadata.cost_usd !== undefined ? Number(metadata.cost_usd) : undefined,
      metadata.input_tokens !== undefined ? Number(metadata.input_tokens) : undefined,
      metadata.output_tokens !== undefined ? Number(metadata.output_tokens) : undefined,
    )
  }
  for (const entry of input.attested) {
    if (entry.container !== input.container) continue
    count(entry.costClass, entry.costUSD, entry.inputTokens, entry.outputTokens)
  }
  return {
    spendUsd: Math.round(spendUsd * 1_000_000) / 1_000_000,
    meteredRuns,
    unpricedRuns,
    inputTokens,
    outputTokens,
  }
}
