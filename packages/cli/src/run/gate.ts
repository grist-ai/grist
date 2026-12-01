import fs from "node:fs"
import path from "node:path"
import {
  actorPolicyDenial,
  containerForDirectory,
  createMemoryStore,
  decideActor,
  detectActorClis,
  estimateTaskTokens,
  listAttested,
  loadActorPolicy,
  loadTeamSyncState,
  meteredSpendFromOutcomes,
  NATIVE_ACTOR,
  recordGateDecision,
  trackRecordFromOutcomes,
  type ActorCliDetection,
  type ActorGateDecision,
  type ActorPolicyGateInput,
  type ActorTrackRecord,
  type GateCandidate,
  type GateDecisionRecord,
} from "@grist-ai/logic"
import { actorRunner } from "./actor"
import {
  appendBuiltinActorRegistrations,
  collectActorRegistrations,
  collectMaterializedActorRegistrations,
  mergeActorRegistrations,
  type ActorRegistration,
} from "../commands/handlers/actors/shared"

/**
 * S-UNI3 — Gate v2 at the CLI surface (UNI spec §§7, 8).
 *
 * A plain `grist run` with no `--actor` asks the gate which actor
 * takes the task. The gate engages only when at least one external
 * actor is registered in the local mirror; with none registered it
 * does not exist, and the run is exactly the native run it always
 * was. Candidates are the registered actors plus the native actor
 * (the implicit default/fallback). Availability is honest: an actor
 * whose driver has no runner yet, or whose CLI is not detected on
 * this machine, is a candidate the gate can see but never pick, and
 * the decision record says why. Track records come from the graded
 * outcome stores (S-UNI2): this repo's memory records and attested
 * reports, per actor.
 *
 * Every engaged decision is appended to the project's gate log
 * (`.grist/gate-decisions.jsonl`, see `grist actors decisions`)
 * before the run starts, so the record exists even when the run
 * itself fails.
 */

export type GateEvaluation = {
  decision: ActorGateDecision
  record: GateDecisionRecord
  /** The chosen external registration, when the winner is external. */
  chosen?: ActorRegistration
  registrations: ActorRegistration[]
}

function executableAvailable(command: string): boolean {
  const candidates = command.includes("/")
    ? [command]
    : (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, command))
  return candidates.some((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

/**
 * Whether a registered actor can run on this machine right now, and
 * why not when it cannot. A registration with a command override is
 * judged by that command; otherwise the driver's known CLI must be
 * detected (presence and version probe only, the S-UNI1 posture:
 * login state is never read).
 */
export function actorAvailability(
  registration: ActorRegistration,
  detections?: readonly ActorCliDetection[],
): { available: boolean; reason?: string } {
  if (!actorRunner(registration.adapter)) {
    return { available: false, reason: `driver ${registration.adapter.driver} has no run adapter yet` }
  }
  if (registration.adapter.command) {
    return executableAvailable(registration.adapter.command)
      ? { available: true }
      : { available: false, reason: `${registration.adapter.command} not found on this machine` }
  }
  const detection = (detections ?? detectActorClis()).find((entry) => entry.driver === registration.adapter.driver)
  if (detection?.installed) return { available: true }
  return {
    available: false,
    reason: `${detection?.command ?? registration.adapter.driver} CLI not detected on this machine`,
  }
}

/**
 * All registrations visible to the gate: the local journal's live
 * heads, the materialized mirror, and the built-in Tier 1 CLIs
 * installed on this machine (which need no registration). Built-ins
 * come last and only when installed, so a machine with no actor CLIs
 * still leaves the gate disengaged, exactly as before they existed.
 */
export async function gateRegistrations(directory: string, pathEnv?: string): Promise<ActorRegistration[]> {
  const state = await loadTeamSyncState(directory).catch(() => undefined)
  return appendBuiltinActorRegistrations(
    mergeActorRegistrations(
      state?.enabled ? collectActorRegistrations(state) : [],
      collectMaterializedActorRegistrations(directory),
    ),
    pathEnv,
  )
}

/**
 * Score the candidates for one task and record the decision. Returns
 * undefined when no external actor is registered: the gate is not
 * engaged, no record is written, and the caller runs natively
 * exactly as before Gate v2.
 */
export async function evaluateGate(input: {
  directory: string
  message: string
  requiredCapabilities?: readonly string[]
  conversationID?: string
  pathEnv?: string
}): Promise<GateEvaluation | undefined> {
  const registrations = await gateRegistrations(input.directory, input.pathEnv)
  if (registrations.length === 0) return undefined
  const container = containerForDirectory(input.directory)

  const detections = registrations.some((registration) => !registration.adapter.command)
    ? detectActorClis(input.pathEnv)
    : []
  const candidates: GateCandidate[] = [
    { name: NATIVE_ACTOR, native: true, costClass: "metered_api", capabilities: [], available: true },
    ...registrations.map((registration): GateCandidate => {
      const availability = actorAvailability(registration, detections)
      return {
        name: registration.name,
        driver: registration.adapter.driver,
        costClass: registration.adapter.cost_class,
        capabilities: registration.adapter.capabilities,
        available: availability.available,
        ...(availability.reason ? { unavailableReason: availability.reason } : {}),
      }
    }),
  ]

  const store = createMemoryStore({ cwd: input.directory })
  const records = store?.list ? await store.list().catch(() => []) : []
  const containerRecords = records.filter((entry) => entry.container === container)
  const attested = listAttested({ cwd: input.directory, container })
  const trackRecords: Record<string, ActorTrackRecord> = {}
  for (const candidate of candidates) {
    trackRecords[candidate.name] = trackRecordFromOutcomes({ records: containerRecords, attested, actor: candidate.name })
  }

  // Team policy (S-UNI5): the container's actor policy enters the
  // gate as hard filters — per-name denials for every registration,
  // and the metered cap judged against the spend the graded
  // outcomes have actually recorded. No policy in the mirror means
  // no filter: governance is opt-in per container.
  const loadedPolicy = await loadActorPolicy(input.directory).catch(() => undefined)
  let policy: ActorPolicyGateInput | undefined
  if (loadedPolicy) {
    const denied = new Map<string, string>()
    for (const registration of registrations) {
      const denial = actorPolicyDenial(loadedPolicy.policy, registration.name)
      if (denial) denied.set(registration.name, denial)
    }
    const capUsd = loadedPolicy.policy.metered_cap_usd
    policy = {
      denied,
      ...(capUsd !== undefined
        ? {
            meteredCap: {
              capUsd,
              recordedUsd: meteredSpendFromOutcomes({ records, attested, container }).spendUsd,
            },
          }
        : {}),
    }
  }
  const decision = decideActor({
    candidates,
    trackRecords,
    requiredCapabilities: input.requiredCapabilities ?? [],
    taskTokens: estimateTaskTokens(input.message),
    ...(policy ? { policy } : {}),
  })
  const record = recordGateDecision(input.directory, {
    source: "auto",
    container,
    ...(input.conversationID ? { conversationID: input.conversationID } : {}),
    request: input.message.slice(0, 300),
    requiredCapabilities: [...(input.requiredCapabilities ?? [])],
    chosen: decision.chosen,
    reason: decision.reason,
    candidates: decision.candidates,
  })
  return {
    decision,
    record,
    ...(decision.chosen !== NATIVE_ACTOR
      ? { chosen: registrations.find((registration) => registration.name === decision.chosen) }
      : {}),
    registrations,
  }
}
