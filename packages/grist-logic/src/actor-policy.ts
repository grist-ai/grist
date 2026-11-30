import fs from "node:fs"
import path from "node:path"
import type { AttestedRecord } from "./memory/attested.js"
import {
  containerForDirectory,
  TEAM_GLOBAL_CONTAINER,
  teamGlobalObjectsRoot,
  teamObjectsRoot,
} from "./memory/team-objects.js"
import { loadTeamSyncState } from "./memory/team-sync.js"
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
}

/** The one canonical chain name for a container's policy object. */
export const ACTOR_POLICY_OBJECT_NAME = "actor-policy"

const MAX_NAMES = 64
const OBJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MAX_CAP_USD = 1_000_000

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
  return {
    version: 1,
    ...(allow && allow.length > 0 ? { allow } : {}),
    deny,
    ...(meteredCapUsd !== undefined ? { metered_cap_usd: meteredCapUsd } : {}),
  }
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
