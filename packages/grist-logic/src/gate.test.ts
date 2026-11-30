import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  clearConversationPin,
  decideActor,
  gateDisplayLine,
  getConversationPin,
  listGateDecisions,
  NATIVE_ACTOR,
  recordGateDecision,
  setConversationPin,
  trackRecordFromOutcomes,
  type ActorTrackRecord,
  type GateCandidate,
} from "./gate.js"
import { actorPolicyDenial, parseActorPolicy } from "./actor-policy.js"
import type { MemoryRecord } from "./memory/types.js"

function policyInput(body: Record<string, unknown>, names: string[], cap?: { capUsd: number; recordedUsd: number }) {
  const policy = parseActorPolicy(JSON.stringify(body))
  if (!policy) throw new Error("policy should parse")
  const denied = new Map<string, string>()
  for (const name of names) {
    const denial = actorPolicyDenial(policy, name)
    if (denial) denied.set(name, denial)
  }
  return { denied, ...(cap ? { meteredCap: cap } : {}) }
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grist-gate-"))
}

const native: GateCandidate = {
  name: NATIVE_ACTOR,
  native: true,
  costClass: "metered_api",
  capabilities: [],
  available: true,
}

function external(overrides: Partial<GateCandidate> & { name: string }): GateCandidate {
  return {
    driver: "codex",
    costClass: "subscription_sunk",
    capabilities: ["code.edit"],
    available: true,
    ...overrides,
  }
}

const noRecords: Record<string, ActorTrackRecord> = {}

function record(overrides: Partial<ActorTrackRecord>): ActorTrackRecord {
  return { verifiedSuccesses: 0, verifiedFailures: 0, attested: 0, ...overrides }
}

describe("decideActor", () => {
  test("with no external actors the native actor is chosen", () => {
    const decision = decideActor({ candidates: [native], trackRecords: noRecords })
    expect(decision.chosen).toBe(NATIVE_ACTOR)
    expect(decision.quota).toBe("unknown")
  })

  test("the cheapest capable actor wins at equal track records", () => {
    const decision = decideActor({
      candidates: [native, external({ name: "codex-actor" }), external({ name: "local-actor", driver: "custom", costClass: "local_free" })],
      trackRecords: noRecords,
    })
    expect(decision.chosen).toBe("local-actor")
    expect(decision.reason).toContain("cheapest capable actor")
  })

  test("a subscription actor beats the native actor on cost at equal records", () => {
    const decision = decideActor({ candidates: [native, external({ name: "codex-actor" })], trackRecords: noRecords })
    expect(decision.chosen).toBe("codex-actor")
    expect(decision.reason).toContain("subscription already paid for")
  })

  test("capability mismatch: the cheap actor lacking the tag loses to the capable pricier one", () => {
    const decision = decideActor({
      candidates: [
        native,
        external({ name: "cheap-editor", capabilities: ["code.edit"] }),
        external({ name: "reviewer", driver: "claude_code", costClass: "metered_api", capabilities: ["code.edit", "code.review"] }),
      ],
      trackRecords: { reviewer: record({ verifiedSuccesses: 1 }) },
      requiredCapabilities: ["code.review"],
    })
    expect(decision.chosen).toBe("reviewer")
    expect(decision.reason).toContain("lacks capability")
    expect(decision.reason).toContain("metered API")
    const cheap = decision.candidates.find((candidate) => candidate.name === "cheap-editor")
    expect(cheap?.eligible).toBe(false)
    expect(cheap?.excludedReason).toContain("code.review")
  })

  test("track record: an actor with recorded failures loses to a clean pricier one", () => {
    const decision = decideActor({
      candidates: [native, external({ name: "cheap-but-sloppy" }), external({ name: "steady", costClass: "metered_api" })],
      trackRecords: {
        "cheap-but-sloppy": record({ verifiedSuccesses: 1, verifiedFailures: 3 }),
        steady: record({ verifiedSuccesses: 2, verifiedFailures: 0 }),
      },
    })
    expect(decision.chosen).toBe("steady")
    expect(decision.reason).toContain("better verified record")
  })

  test("availability: an actor whose CLI is not detected is never picked", () => {
    const decision = decideActor({
      candidates: [
        native,
        external({ name: "ghost", costClass: "local_free", available: false, unavailableReason: "codex CLI not detected on this machine" }),
      ],
      trackRecords: noRecords,
    })
    expect(decision.chosen).toBe(NATIVE_ACTOR)
    const ghost = decision.candidates.find((candidate) => candidate.name === "ghost")
    expect(ghost?.eligible).toBe(false)
    expect(ghost?.excludedReason).toContain("not detected")
  })

  test("an actor with no run adapter yet is excluded by its recorded reason", () => {
    const decision = decideActor({
      candidates: [native, external({ name: "future", driver: "opencode", available: false, unavailableReason: "driver opencode has no run adapter yet" })],
      trackRecords: noRecords,
    })
    expect(decision.chosen).toBe(NATIVE_ACTOR)
    expect(decision.candidates.find((candidate) => candidate.name === "future")?.excludedReason).toContain("no run adapter")
  })

  test("metered only: when the only capable external actor bills per use, the reason says so plainly", () => {
    const decision = decideActor({
      candidates: [external({ name: "api-actor", driver: "claude_code", costClass: "metered_api", capabilities: ["research"] })],
      trackRecords: noRecords,
      requiredCapabilities: ["research"],
    })
    expect(decision.chosen).toBe("api-actor")
    expect(decision.reason).toContain("only capable actor available")
    expect(decision.reason).toContain("bills per use (metered API)")
  })

  test("usage-limit demotion: the demoted cheap actor loses, and the reason names the limit", () => {
    const decision = decideActor({
      candidates: [native, external({ name: "limited" }), external({ name: "backup", costClass: "metered_api" })],
      trackRecords: {
        limited: record({ verifiedSuccesses: 5, usageLimitAt: Date.now() }),
        backup: record({ verifiedSuccesses: 1 }),
      },
    })
    expect(decision.chosen).toBe("backup")
    expect(decision.reason).toContain("usage limit")
    expect(decision.candidates.find((candidate) => candidate.name === "limited")?.demoted).toBe(true)
  })

  test("attested reports never outweigh a verified difference", () => {
    const decision = decideActor({
      candidates: [
        native,
        external({ name: "loud", costClass: "local_free" }),
        external({ name: "proven", costClass: "metered_api" }),
      ],
      trackRecords: {
        loud: record({ attested: 9 }),
        proven: record({ verifiedSuccesses: 1 }),
      },
    })
    expect(decision.chosen).toBe("proven")
  })

  test("context fit: a task over a declared limit excludes the actor", () => {
    const decision = decideActor({
      candidates: [native, external({ name: "small", costClass: "local_free", contextLimitTokens: 100 })],
      trackRecords: noRecords,
      taskTokens: 5000,
    })
    expect(decision.chosen).toBe(NATIVE_ACTOR)
    expect(decision.candidates.find((candidate) => candidate.name === "small")?.excludedReason).toContain("context limit")
  })

  test("an exact tie between the native actor and a metered actor goes to the native actor", () => {
    const decision = decideActor({
      candidates: [external({ name: "api-twin", driver: "claude_code", costClass: "metered_api" }), native],
      trackRecords: noRecords,
    })
    expect(decision.chosen).toBe(NATIVE_ACTOR)
    expect(decision.reason).toContain("default stands")
  })

  test("deterministic: identical inputs give an identical decision", () => {
    const input = {
      candidates: [native, external({ name: "b-actor" }), external({ name: "a-actor" })],
      trackRecords: { "a-actor": record({ verifiedSuccesses: 1 }) },
      requiredCapabilities: ["code.edit"],
    }
    expect(decideActor(input)).toEqual(decideActor(input))
  })
})

type OutcomeRecord = Pick<MemoryRecord, "outcome" | "metadata" | "content" | "createdAt">

describe("gateDisplayLine", () => {
  test("a reason that names the winner is shown as-is; a short reason gets the actor prefix", () => {
    expect(gateDisplayLine("codex-actor", "actor codex-actor is the cheapest capable actor")).toBe(
      "actor codex-actor is the cheapest capable actor",
    )
    expect(gateDisplayLine(NATIVE_ACTOR, "the native actor is the only capable actor available")).toBe(
      "the native actor is the only capable actor available",
    )
    expect(gateDisplayLine("steady", "pinned for this conversation")).toBe("actor steady: pinned for this conversation")
  })
})

describe("trackRecordFromOutcomes", () => {
  const records: OutcomeRecord[] = [
    { outcome: "tests_passed" as const, metadata: { actor: "codex-actor", grade: "verified" }, content: "ok", createdAt: 100 },
    { outcome: "check_failed" as const, metadata: { actor: "codex-actor", grade: "failed" }, content: "boom", createdAt: 200 },
    { outcome: "tests_passed" as const, metadata: undefined, content: "native win", createdAt: 300 },
    { outcome: "check_failed" as const, metadata: undefined, content: "native loss", createdAt: 400 },
    { outcome: "tests_passed" as const, metadata: { actor: "other" }, content: "someone else", createdAt: 500 },
  ]

  test("actor-tagged records are the actor's record; untagged records are the native actor's", () => {
    const codex = trackRecordFromOutcomes({ records, attested: [], actor: "codex-actor" })
    expect(codex.verifiedSuccesses).toBe(1)
    expect(codex.verifiedFailures).toBe(1)
    const nativeRecord = trackRecordFromOutcomes({ records, attested: [], actor: NATIVE_ACTOR })
    expect(nativeRecord.verifiedSuccesses).toBe(1)
    expect(nativeRecord.verifiedFailures).toBe(1)
  })

  test("attested reports count only for their own actor, and never for the native actor", () => {
    const attested = [{ actor: "codex-actor" }, { actor: "codex-actor" }, { actor: "other" }]
    expect(trackRecordFromOutcomes({ records: [], attested, actor: "codex-actor" }).attested).toBe(2)
    expect(trackRecordFromOutcomes({ records: [], attested, actor: NATIVE_ACTOR }).attested).toBe(0)
  })

  test("a usage-limit failure demotes until a later verified success clears it", () => {
    const limited: OutcomeRecord[] = [
      { outcome: "check_failed", metadata: { actor: "a" }, content: "Failed approach: hit your usage limit, try again later", createdAt: 100 },
    ]
    expect(trackRecordFromOutcomes({ records: limited, attested: [], actor: "a" }).usageLimitAt).toBe(100)
    const cleared: OutcomeRecord[] = [
      ...limited,
      { outcome: "tests_passed", metadata: { actor: "a" }, content: "recovered", createdAt: 200 },
    ]
    expect(trackRecordFromOutcomes({ records: cleared, attested: [], actor: "a" }).usageLimitAt).toBeUndefined()
    const unrelated: OutcomeRecord[] = [
      { outcome: "check_failed", metadata: { actor: "a" }, content: "a test failed", createdAt: 100 },
    ]
    expect(trackRecordFromOutcomes({ records: unrelated, attested: [], actor: "a" }).usageLimitAt).toBeUndefined()
  })
})

describe("decision records and conversation pins", () => {
  test("decisions append to the project log and read back newest first", () => {
    const dir = tempDir()
    const first = recordGateDecision(dir, {
      source: "auto",
      container: "repo",
      request: "do a thing",
      requiredCapabilities: [],
      chosen: "codex-actor",
      reason: "cheapest capable actor",
      candidates: [],
      at: 1000,
    })
    recordGateDecision(dir, {
      source: "pin",
      container: "repo",
      conversationID: "conv_1",
      request: "do another",
      requiredCapabilities: [],
      chosen: NATIVE_ACTOR,
      reason: "pinned for this conversation",
      candidates: [],
      at: 2000,
    })
    const listed = listGateDecisions(dir)
    expect(listed.length).toBe(2)
    expect(listed[0]?.chosen).toBe(NATIVE_ACTOR)
    expect(listed[1]?.id).toBe(first.id)
    expect(listed[1]?.quota).toBe("unknown")
    fs.appendFileSync(path.join(dir, ".grist", "gate-decisions.jsonl"), "not json\n")
    expect(listGateDecisions(dir).length).toBe(2)
  })

  test("pins set, read, and clear per conversation", () => {
    const dir = tempDir()
    expect(getConversationPin(dir, "conv_1")).toBeUndefined()
    setConversationPin(dir, "conv_1", "codex-actor")
    setConversationPin(dir, "conv_2", NATIVE_ACTOR)
    expect(getConversationPin(dir, "conv_1")).toBe("codex-actor")
    expect(getConversationPin(dir, "conv_2")).toBe(NATIVE_ACTOR)
    expect(clearConversationPin(dir, "conv_1")).toBe("codex-actor")
    expect(getConversationPin(dir, "conv_1")).toBeUndefined()
    expect(clearConversationPin(dir, "conv_1")).toBeUndefined()
    expect(getConversationPin(dir, "conv_2")).toBe(NATIVE_ACTOR)
  })
})

describe("decideActor with team policy (S-UNI5)", () => {
  test("a denied actor is ineligible with the policy reason recorded, however strong its record", () => {
    const decision = decideActor({
      candidates: [native, external({ name: "codex-actor" })],
      trackRecords: { "codex-actor": record({ verifiedSuccesses: 9 }) },
      policy: policyInput({ deny: ["codex-actor"] }, ["codex-actor"]),
    })
    expect(decision.chosen).toBe(NATIVE_ACTOR)
    const denied = decision.candidates.find((candidate) => candidate.name === "codex-actor")
    expect(denied?.eligible).toBe(false)
    expect(denied?.policyDenied).toBe(true)
    expect(denied?.excludedReason).toContain("denied by team policy")
    expect(decision.reason).toContain("denied by team policy")
  })

  test("policy is judged before availability: the denial is the recorded reason", () => {
    const decision = decideActor({
      candidates: [native, external({ name: "codex-actor", available: false, unavailableReason: "codex CLI not detected on this machine" })],
      trackRecords: noRecords,
      policy: policyInput({ deny: ["codex-actor"] }, ["codex-actor"]),
    })
    const denied = decision.candidates.find((candidate) => candidate.name === "codex-actor")
    expect(denied?.excludedReason).toContain("denied by team policy")
  })

  test("at the metered cap, metered actors close; subscription actors and the native fallback stay open", () => {
    const decision = decideActor({
      candidates: [
        native,
        external({ name: "metered-actor", driver: "claude_code", costClass: "metered_api" }),
        external({ name: "codex-actor" }),
      ],
      trackRecords: { "metered-actor": record({ verifiedSuccesses: 9 }) },
      policy: policyInput({ metered_cap_usd: 5 }, ["metered-actor", "codex-actor"], { capUsd: 5, recordedUsd: 5 }),
    })
    const metered = decision.candidates.find((candidate) => candidate.name === "metered-actor")
    expect(metered?.eligible).toBe(false)
    expect(metered?.capExcluded).toBe(true)
    expect(metered?.excludedReason).toContain("caps metered spend")
    expect(decision.chosen).toBe("codex-actor")
    expect(decision.reason).toContain("metered spend cap")
  })

  test("below the cap, a metered actor stays eligible and the decision shows the cap state", () => {
    const decision = decideActor({
      candidates: [native, external({ name: "metered-actor", driver: "claude_code", costClass: "metered_api" })],
      trackRecords: noRecords,
      policy: policyInput({ metered_cap_usd: 5 }, ["metered-actor"], { capUsd: 5, recordedUsd: 1.5 }),
    })
    const metered = decision.candidates.find((candidate) => candidate.name === "metered-actor")
    expect(metered?.eligible).toBe(true)
    expect(metered?.detail.join(" ")).toContain("metered cap $5")
    expect(metered?.detail.join(" ")).toContain("$1.5 recorded")
  })
})
