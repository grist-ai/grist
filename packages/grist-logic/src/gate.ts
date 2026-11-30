import fs from "node:fs"
import path from "node:path"
import type { AdapterCostClass, AdapterDriver } from "./actors.js"
import type { AttestedRecord } from "./memory/attested.js"
import { estimateMemoryTokens } from "./memory/team-sync.js"
import type { MemoryRecord } from "./memory/types.js"

/**
 * S-UNI3 — Gate v2, the actor decision (UNI spec §7).
 *
 * The gate makes two decisions in sequence for a run: which actor
 * takes the task (this module), and, only when the native actor is
 * chosen, the existing Jev model decision, which is unchanged and
 * lives elsewhere. The actor decision is scored once per task and
 * pinned for the run; it never escalates silently past a cost
 * boundary, a manual pin is never overridden by it, and every
 * decision is recorded with its reasons so a bad routing habit is
 * visible after the fact.
 *
 * Scoring is a deterministic lexicographic ranking over hard
 * eligibility filters, in this order:
 *
 * 1. Team policy (hard, S-UNI5): the container's actor policy can
 *    deny a registration outright, and a container at or over its
 *    metered spend cap makes its metered actors ineligible. Policy
 *    is judged before availability: a denied actor is ineligible
 *    no matter what this machine could run, and the decision
 *    record carries the policy's own reason. The native actor is
 *    not a registration and is never policy-excluded: it is the
 *    fallback that keeps a fully restricted container working.
 * 2. Eligibility (hard): the actor can actually run here (a runner
 *    exists for its driver and its CLI is detected on this machine),
 *    it declares every capability tag the task requires, and the
 *    task fits inside a context limit the registration declares.
 * 3. Usage-limit demotion: an actor whose latest verified outcome
 *    is a usage-limit failure ranks below every undemoted actor.
 *    Quota is otherwise UNKNOWN for every actor: no provider
 *    exposes one to this gate, so no number is ever invented.
 * 4. Verified track record in this repo, from S-UNI2 graded
 *    outcomes: verified successes minus verified failures.
 *    Attested reports are weak evidence and appear only as a later
 *    tiebreak, so they can never outweigh a verified difference.
 * 5. Cost class at the margin: local_free, then subscription_sunk,
 *    then metered_api.
 * 6. Attested count (weak tiebreak), then the native actor on an
 *    exact tie (it is the default), then name, so the same inputs
 *    always produce the same pick and the same reasons.
 */

/** The reserved name of the native actor in gate decisions and pins. */
export const NATIVE_ACTOR = "native"

export type GateCandidate = {
  /** Registration name, or NATIVE_ACTOR for the native actor. */
  name: string
  native?: boolean
  /** The external actor's driver; absent for the native actor. */
  driver?: AdapterDriver
  /**
   * Cost class used for ranking. The native actor ranks as
   * metered_api: a native run spends through the user's own
   * provider setup, per use, like any metered actor.
   */
  costClass: AdapterCostClass
  /**
   * Declared capability tags. The native actor is the generalist
   * harness and is treated as capable of any tag set, so its list
   * is not consulted.
   */
  capabilities: readonly string[]
  /** Whether the actor can run on this machine right now. */
  available: boolean
  /** Why not, when unavailable: recorded on the decision either way. */
  unavailableReason?: string
  /**
   * A context limit the registration declares, in tokens. No
   * registration surface declares one today (the adapter block has
   * no such field), so callers pass undefined and the context-fit
   * filter is inert; the rule is implemented here so a declared
   * limit is honored the moment one exists.
   */
  contextLimitTokens?: number
}

export type ActorTrackRecord = {
  /** Graded `tests_passed` records for this actor in this repo. */
  verifiedSuccesses: number
  /** Graded `check_failed` records for this actor in this repo. */
  verifiedFailures: number
  /** Reported-but-unverified outcomes. Weak evidence, tiebreak only. */
  attested: number
  /**
   * When the actor is demoted: the time of its latest usage-limit
   * failure that no later verified success has cleared.
   */
  usageLimitAt?: number
}

export const EMPTY_TRACK_RECORD: ActorTrackRecord = { verifiedSuccesses: 0, verifiedFailures: 0, attested: 0 }

const USAGE_LIMIT = /usage limit/i

/**
 * One actor's track record from the graded outcome stores (S-UNI2):
 * the memory store's `tests_passed` / `check_failed` records for
 * this container, plus the attested store's reports. External
 * actors are named in record metadata (`metadata.actor`, written by
 * grading); records with no actor metadata are the native loop's
 * own distillation, so they are the native actor's record. This is
 * repo-scoped by construction: the stores hold this repo's records,
 * and "similar work" is honestly this repo's graded history, all
 * tasks, because the store records no finer task similarity.
 */
export function trackRecordFromOutcomes(input: {
  records: readonly Pick<MemoryRecord, "outcome" | "metadata" | "content" | "createdAt">[]
  attested: readonly Pick<AttestedRecord, "actor">[]
  actor: string
}): ActorTrackRecord {
  const mine = input.records.filter((record) =>
    input.actor === NATIVE_ACTOR ? record.metadata?.actor === undefined : record.metadata?.actor === input.actor,
  )
  const successes = mine.filter((record) => record.outcome === "tests_passed")
  const failures = mine.filter((record) => record.outcome === "check_failed")
  const latestSuccess = successes.reduce((max, record) => Math.max(max, record.createdAt), 0)
  const usageLimitAt = failures
    .filter((record) => USAGE_LIMIT.test(record.content))
    .reduce((max, record) => Math.max(max, record.createdAt), 0)
  return {
    verifiedSuccesses: successes.length,
    verifiedFailures: failures.length,
    attested: input.attested.filter((record) => record.actor === input.actor).length,
    ...(usageLimitAt > 0 && usageLimitAt > latestSuccess ? { usageLimitAt } : {}),
  }
}

/** The task-size estimate the context-fit filter compares against declared limits. */
export function estimateTaskTokens(text: string): number {
  return estimateMemoryTokens(text)
}

/**
 * Team policy as the gate consumes it (S-UNI5): the container
 * policy's per-name refusals, precomputed by the caller from the
 * policy object, plus the metered cap state. The gate itself holds
 * no policy document — it judges the facts it is handed, like
 * availability and track records.
 */
export type ActorPolicyGateInput = {
  /** Registration name → the policy's refusal sentence for it. */
  denied: ReadonlyMap<string, string>
  /** The container's metered cap and the spend recorded against it
   * from graded outcomes, when the policy sets a cap. */
  meteredCap?: { capUsd: number; recordedUsd: number }
}

export type CandidateScore = {
  name: string
  eligible: boolean
  /** Why the candidate cannot be picked, when ineligible. */
  excludedReason?: string
  /** Excluded by team policy denial (S-UNI5). */
  policyDenied?: boolean
  /** Excluded because the container is at its metered cap (S-UNI5). */
  capExcluded?: boolean
  /** Usage-limit demotion is active for this candidate. */
  demoted: boolean
  verifiedNet: number
  attested: number
  costClass: AdapterCostClass
  /** Structured detail behind the decision, one fact per line. */
  detail: string[]
}

export type ActorGateDecision = {
  /** The chosen candidate's name (NATIVE_ACTOR for the native actor). */
  chosen: string
  /** The one line shown to the user before the run starts. */
  reason: string
  /** Quota is best-effort and labelled: this gate exposes no quota numbers. */
  quota: "unknown"
  candidates: CandidateScore[]
}

const COST_RANK: Record<AdapterCostClass, number> = { local_free: 0, subscription_sunk: 1, metered_api: 2 }

const COST_PHRASE: Record<AdapterCostClass, string> = {
  local_free: "runs locally at no marginal cost",
  subscription_sunk: "a subscription already paid for",
  metered_api: "metered API, billed per use",
}

function scoreCandidate(input: {
  candidate: GateCandidate
  record: ActorTrackRecord
  required: readonly string[]
  taskTokens?: number
  policy?: ActorPolicyGateInput
}): CandidateScore {
  const { candidate, record } = input
  const detail: string[] = []
  let excludedReason: string | undefined
  let policyDenied = false
  let capExcluded = false
  // Team policy first (S-UNI5): a denied registration is ineligible
  // regardless of this machine, and a container at its metered cap
  // closes its metered actors. The native actor is not a
  // registration: policy never excludes the fallback.
  const denial = !candidate.native ? input.policy?.denied.get(candidate.name) : undefined
  if (denial) {
    excludedReason = denial
    policyDenied = true
  }
  const cap = input.policy?.meteredCap
  if (
    !excludedReason &&
    !candidate.native &&
    candidate.costClass === "metered_api" &&
    cap &&
    cap.recordedUsd >= cap.capUsd
  ) {
    excludedReason =
      `team policy caps metered spend for this container at $${cap.capUsd} ` +
      `and $${cap.recordedUsd} is already recorded from graded outcomes`
    capExcluded = true
  }
  if (!excludedReason && !candidate.available) {
    excludedReason = candidate.unavailableReason ?? "not available on this machine"
  }
  if (!excludedReason && !candidate.native) {
    const missing = input.required.filter((tag) => !candidate.capabilities.includes(tag))
    if (missing.length > 0) excludedReason = `lacks capability ${missing.join(", ")}`
  }
  if (
    !excludedReason &&
    candidate.contextLimitTokens !== undefined &&
    input.taskTokens !== undefined &&
    input.taskTokens > candidate.contextLimitTokens
  ) {
    excludedReason = `task (~${input.taskTokens} tokens) exceeds its declared context limit (${candidate.contextLimitTokens})`
  }
  detail.push(
    candidate.native
      ? "native actor: always available, capable of any task"
      : `${candidate.driver} actor, ${COST_PHRASE[candidate.costClass]}`,
  )
  if (cap && !candidate.native) {
    detail.push(
      `team policy: metered cap $${cap.capUsd} for this container, $${cap.recordedUsd} recorded from graded outcomes`,
    )
  }
  if (excludedReason) detail.push(`excluded: ${excludedReason}`)
  detail.push(
    `verified record in this repo: ${record.verifiedSuccesses} passed, ${record.verifiedFailures} failed` +
      (record.attested > 0 ? `; ${record.attested} attested (unverified) reports` : ""),
  )
  if (record.usageLimitAt !== undefined) {
    detail.push(`demoted: hit a usage limit at ${new Date(record.usageLimitAt).toISOString()} and has no verified success since`)
  }
  detail.push("quota: unknown (no provider exposes one to the gate)")
  return {
    name: candidate.name,
    eligible: excludedReason === undefined,
    ...(excludedReason ? { excludedReason } : {}),
    ...(policyDenied ? { policyDenied } : {}),
    ...(capExcluded ? { capExcluded } : {}),
    demoted: record.usageLimitAt !== undefined,
    verifiedNet: record.verifiedSuccesses - record.verifiedFailures,
    attested: record.attested,
    costClass: candidate.costClass,
    detail,
  }
}

/** Lexicographic rank over eligible candidates; negative means `a` wins. */
function compareScores(a: CandidateScore, b: CandidateScore): number {
  if (a.demoted !== b.demoted) return a.demoted ? 1 : -1
  if (a.verifiedNet !== b.verifiedNet) return b.verifiedNet - a.verifiedNet
  if (COST_RANK[a.costClass] !== COST_RANK[b.costClass]) return COST_RANK[a.costClass] - COST_RANK[b.costClass]
  if (a.attested !== b.attested) return b.attested - a.attested
  const aNative = a.name === NATIVE_ACTOR ? 0 : 1
  const bNative = b.name === NATIVE_ACTOR ? 0 : 1
  if (aNative !== bNative) return aNative - bNative
  return a.name.localeCompare(b.name)
}

function displayName(score: CandidateScore): string {
  return score.name === NATIVE_ACTOR ? "the native actor" : `actor ${score.name}`
}

function reasonLine(input: {
  winner: CandidateScore
  runnerUp?: CandidateScore
  eligible: CandidateScore[]
  excluded: CandidateScore[]
  required: readonly string[]
}): string {
  const { winner, runnerUp, eligible, excluded, required } = input
  const parts: string[] = []
  if (!runnerUp) {
    parts.push(`${displayName(winner)} is the only capable actor available`)
  } else if (winner.demoted !== runnerUp.demoted) {
    parts.push(`${displayName(runnerUp)} hit a usage limit on its last graded run, so ${displayName(winner)} takes this one`)
  } else if (winner.verifiedNet !== runnerUp.verifiedNet) {
    parts.push(
      `${displayName(winner)} has the better verified record in this repo (${winner.verifiedNet >= 0 ? "+" : ""}${winner.verifiedNet} vs ${runnerUp.verifiedNet >= 0 ? "+" : ""}${runnerUp.verifiedNet})`,
    )
  } else if (COST_RANK[winner.costClass] !== COST_RANK[runnerUp.costClass]) {
    parts.push(`${displayName(winner)} is the cheapest capable actor: ${COST_PHRASE[winner.costClass]}`)
  } else if (winner.attested !== runnerUp.attested) {
    parts.push(`${displayName(winner)} has more reported (unverified) successes in this repo`)
  } else if (winner.name === NATIVE_ACTOR) {
    parts.push(`tied on record and cost, so the default stands: ${displayName(winner)}`)
  } else {
    parts.push(`${displayName(winner)} wins a tie on record and cost`)
  }
  const demotedOthers = eligible.filter((score) => score.demoted && score.name !== winner.name)
  if (demotedOthers.length > 0 && !(runnerUp?.demoted && !winner.demoted)) {
    parts.push(
      `${demotedOthers.map(displayName).join(", ")} hit a usage limit on ${demotedOthers.length === 1 ? "its" : "their"} last graded run and ${demotedOthers.length === 1 ? "is" : "are"} demoted`,
    )
  }
  if (required.length > 0) {
    const incapable = excluded.filter((score) => score.excludedReason?.startsWith("lacks capability"))
    if (incapable.length > 0) {
      parts.push(
        `${incapable.map(displayName).join(", ")} ${incapable.length === 1 ? "lacks" : "lack"} capability ${required.join(", ")}`,
      )
    }
  }
  const denied = excluded.filter((score) => score.policyDenied)
  if (denied.length > 0) {
    parts.push(
      `${denied.map(displayName).join(", ")} ${denied.length === 1 ? "is" : "are"} denied by team policy for this container`,
    )
  }
  const capped = excluded.filter((score) => score.capExcluded)
  if (capped.length > 0) {
    parts.push(
      `${capped.map(displayName).join(", ")} ${capped.length === 1 ? "is" : "are"} closed by the container's metered spend cap`,
    )
  }
  // Never cross a cost boundary silently: when the winner bills per
  // use and no cheaper-class actor was capable, the line says so.
  if (winner.costClass === "metered_api" && winner.name !== NATIVE_ACTOR) {
    parts.push("it bills per use (metered API); no cheaper capable actor is available")
  }
  return parts.join("; ")
}

/**
 * The one-line display of a decision for attended use: the reason
 * already names the winner when it is a full sentence, so the
 * `actor <name>:` prefix is added only when the reason does not
 * name the chosen actor itself (a pin's short reason, for example).
 */
export function gateDisplayLine(chosen: string, reason: string): string {
  const named = chosen === NATIVE_ACTOR ? reason.startsWith("the native actor") : reason.startsWith(`actor ${chosen}`)
  return named ? reason : `actor ${chosen}: ${reason}`
}

/**
 * Score every candidate for one task and pick the actor (spec §7).
 * Pure and deterministic: the same candidates, records, and request
 * always produce the same decision and the same reasons. The native
 * actor is expected among the candidates; if no candidate is
 * eligible at all, the decision falls back to the native actor with
 * the reasons showing why, because a run must never be left without
 * an actor.
 */
export function decideActor(input: {
  candidates: readonly GateCandidate[]
  trackRecords: Readonly<Record<string, ActorTrackRecord>>
  requiredCapabilities?: readonly string[]
  taskTokens?: number
  /** Team policy for the container (S-UNI5), when one is in force. */
  policy?: ActorPolicyGateInput
}): ActorGateDecision {
  const required = input.requiredCapabilities ?? []
  const scores = input.candidates.map((candidate) =>
    scoreCandidate({
      candidate,
      record: input.trackRecords[candidate.name] ?? EMPTY_TRACK_RECORD,
      required,
      taskTokens: input.taskTokens,
      ...(input.policy ? { policy: input.policy } : {}),
    }),
  )
  const eligible = scores.filter((score) => score.eligible).toSorted(compareScores)
  const winner = eligible[0]
  if (!winner) {
    return {
      chosen: NATIVE_ACTOR,
      reason: "no actor is eligible for this task, so the native actor takes it by default",
      quota: "unknown",
      candidates: scores,
    }
  }
  return {
    chosen: winner.name,
    reason: reasonLine({
      winner,
      runnerUp: eligible[1],
      eligible,
      excluded: scores.filter((score) => !score.eligible),
      required,
    }),
    quota: "unknown",
    candidates: scores,
  }
}

// ---------------------------------------------------------------------------
// Decision records: every actor decision, kept with the project.
// ---------------------------------------------------------------------------

export type GateDecisionSource = "auto" | "pin" | "explicit"

export type GateDecisionRecord = {
  id: string
  at: number
  source: GateDecisionSource
  container: string
  conversationID?: string
  /** The run's session, when the recording path knows it (external runs). */
  sessionID?: string
  /** The task text, truncated: the decision is about this request. */
  request: string
  requiredCapabilities: string[]
  chosen: string
  reason: string
  quota: "unknown"
  candidates: CandidateScore[]
}

export function gateDecisionsPath(cwd: string): string {
  return process.env.GRIST_GATE_DECISIONS_PATH ?? path.join(cwd, ".grist", "gate-decisions.jsonl")
}

/** Append one decision record to the project's gate log. Returns the stored record. */
export function recordGateDecision(
  cwd: string,
  input: Omit<GateDecisionRecord, "id" | "at" | "quota"> & { at?: number },
): GateDecisionRecord {
  const record: GateDecisionRecord = {
    ...input,
    id: crypto.randomUUID(),
    at: input.at ?? Date.now(),
    quota: "unknown",
  }
  const file = gateDecisionsPath(cwd)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(record) + "\n")
  return record
}

/** Recorded decisions for one project, newest first. Malformed lines are skipped, never thrown. */
export function listGateDecisions(cwd: string, limit = 20): GateDecisionRecord[] {
  let text: string
  try {
    text = fs.readFileSync(gateDecisionsPath(cwd), "utf8")
  } catch {
    return []
  }
  const records: GateDecisionRecord[] = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as GateDecisionRecord
      if (parsed && typeof parsed.chosen === "string" && typeof parsed.at === "number") records.push(parsed)
    } catch {
      continue
    }
  }
  return records.toSorted((a, b) => b.at - a.at).slice(0, limit)
}

// ---------------------------------------------------------------------------
// Conversation pins: one actor pinned for one conversation.
// ---------------------------------------------------------------------------

/**
 * Pins live with the project (`<cwd>/.grist/conversation-pins.json`),
 * beside the handoff packets and the attested store: conversations
 * are local-only objects (D12), so their pins are local state too
 * and never sync. The pin names a registered actor, or NATIVE_ACTOR
 * to pin the conversation to the native loop. Auto respects a pin
 * absolutely; only an explicit `--actor` overrides it, for that one
 * run.
 */
export function conversationPinsPath(cwd: string): string {
  return process.env.GRIST_CONVERSATION_PINS_PATH ?? path.join(cwd, ".grist", "conversation-pins.json")
}

function loadPins(cwd: string): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(conversationPinsPath(cwd), "utf8")) as { pins?: Record<string, string> }
    return parsed && typeof parsed.pins === "object" && parsed.pins !== null ? parsed.pins : {}
  } catch {
    return {}
  }
}

function savePins(cwd: string, pins: Record<string, string>): void {
  const file = conversationPinsPath(cwd)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ pins }, null, 2) + "\n")
}

export function getConversationPin(cwd: string, conversationID: string): string | undefined {
  return loadPins(cwd)[conversationID]
}

export function setConversationPin(cwd: string, conversationID: string, actor: string): void {
  const pins = loadPins(cwd)
  pins[conversationID] = actor
  savePins(cwd, pins)
}

/** Clear a conversation's pin; returns the actor it was pinned to, when one was set. */
export function clearConversationPin(cwd: string, conversationID: string): string | undefined {
  const pins = loadPins(cwd)
  const previous = pins[conversationID]
  if (previous === undefined) return undefined
  delete pins[conversationID]
  savePins(cwd, pins)
  return previous
}
