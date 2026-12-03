import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  actorPolicyDenial,
  loadActorPolicy,
  meteredSpendFromOutcomes,
  parseActorPolicy,
  saveActorPolicy,
} from "./actor-policy.js"
import type { AttestedRecord } from "./memory/attested.js"
import { setTeamMemoryEnabled } from "./memory/team-sync.js"
import type { MemoryRecord } from "./memory/types.js"

/**
 * S-UNI5 — the client side of actor policy: the mirror parser, the
 * local resolution from the team mirror (own container before
 * team-global), and the metered-spend accounting the cap is judged
 * from. The accounting rules under test are the spec's honesty
 * rules: only real recorded costs count as dollars; a metered run
 * with no reported cost counts as unpriced usage, never as zero
 * spend; subscription and local-free runs never move the cap.
 */

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grist-policy-"))
}

function writePolicy(root: string, containerDir: "team" | "team-global", body: unknown) {
  const dir = path.join(root, ".grist", containerDir, "actor_policy")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "actor-policy.json"), JSON.stringify(body))
}

describe("parseActorPolicy (mirror of the gateway parser)", () => {
  test("parses the canonical shapes and refuses the broken ones", () => {
    expect(parseActorPolicy(JSON.stringify({ deny: ["fixer"], metered_cap_usd: 3 }))).toEqual({
      version: 1,
      deny: ["fixer"],
      metered_cap_usd: 3,
    })
    expect(parseActorPolicy(JSON.stringify({ allow: [] }))).toEqual({ version: 1, deny: [] })
    expect(parseActorPolicy("{")).toBeUndefined()
    expect(parseActorPolicy(JSON.stringify({ deny: "fixer" }))).toBeUndefined()
    expect(parseActorPolicy(JSON.stringify({ metered_cap_usd: 2_000_000 }))).toBeUndefined()
  })

  test("actorPolicyDenial speaks plainly", () => {
    const policy = parseActorPolicy(JSON.stringify({ deny: ["fixer"] }))
    if (!policy) throw new Error("policy should parse")
    expect(actorPolicyDenial(policy, "fixer")).toBe(
      "actor fixer is denied by team policy for this container",
    )
    expect(actorPolicyDenial(policy, "other")).toBeUndefined()
  })
})

describe("loadActorPolicy", () => {
  test("reads the materialized policy for the repo's own container", async () => {
    const dir = tempDir()
    writePolicy(dir, "team", { version: 1, deny: ["fixer"] })
    const loaded = await loadActorPolicy(dir)
    expect(loaded?.policy.deny).toEqual(["fixer"])
    expect(loaded?.container).toBe(path.basename(dir))
  })

  test("the team-global policy applies when the container has none; the container's own wins", async () => {
    const dir = tempDir()
    writePolicy(dir, "team-global", { version: 1, deny: ["global-denied"] })
    const globalOnly = await loadActorPolicy(dir)
    expect(globalOnly?.container).toBe("team:global")
    expect(globalOnly?.policy.deny).toEqual(["global-denied"])
    writePolicy(dir, "team", { version: 1, deny: ["own-denied"] })
    const own = await loadActorPolicy(dir)
    expect(own?.policy.deny).toEqual(["own-denied"])
  })

  test("no policy anywhere, or an unparseable one, means no policy", async () => {
    const dir = tempDir()
    expect(await loadActorPolicy(dir)).toBeUndefined()
    const dir2 = tempDir()
    const policyDir = path.join(dir2, ".grist", "team", "actor_policy")
    fs.mkdirSync(policyDir, { recursive: true })
    fs.writeFileSync(path.join(policyDir, "actor-policy.json"), "not json")
    expect(await loadActorPolicy(dir2)).toBeUndefined()
  })
})

function gradedRecord(overrides: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: "rec",
    content: "outcome",
    container: "repo-x",
    outcome: "tests_passed",
    createdAt: 1,
    ...overrides,
  } as MemoryRecord
}

function attested(overrides: Partial<AttestedRecord>): AttestedRecord {
  return {
    id: "att",
    content: "report",
    container: "repo-x",
    actor: "fixer",
    createdAt: 1,
    ...overrides,
  }
}

describe("meteredSpendFromOutcomes", () => {
  test("sums only real metered costs, across the memory and attested stores", () => {
    const spend = meteredSpendFromOutcomes({
      container: "repo-x",
      records: [
        gradedRecord({
          metadata: { actor: "fixer", cost_class: "metered_api", cost_usd: "1.25", input_tokens: "100", output_tokens: "40" },
        }),
        gradedRecord({
          id: "rec2",
          metadata: { actor: "fixer", cost_class: "metered_api", cost_usd: "0.75" },
        }),
        // Another container's spend is not this container's.
        gradedRecord({ id: "rec3", container: "repo-y", metadata: { actor: "fixer", cost_class: "metered_api", cost_usd: "99" } }),
        // A native record carries no actor and never counts.
        gradedRecord({ id: "rec4", metadata: { signature: "src/a.ts|bun test" } }),
      ],
      attested: [attested({ costClass: "metered_api", costUSD: 2, inputTokens: 10, outputTokens: 5 })],
    })
    expect(spend.spendUsd).toBe(4)
    expect(spend.meteredRuns).toBe(3)
    expect(spend.unpricedRuns).toBe(0)
    expect(spend.inputTokens).toBe(110)
    expect(spend.outputTokens).toBe(45)
  })

  test("unpriced metered runs count as usage, never as dollars; subscription runs never count", () => {
    const spend = meteredSpendFromOutcomes({
      container: "repo-x",
      records: [
        // Tokens but no dollars (a tokens-only driver): usage, not spend.
        gradedRecord({ metadata: { actor: "codex-ish", cost_class: "metered_api", input_tokens: "500", output_tokens: "50" } }),
        // Subscription spend is the user's plan, not Grist-visible dollars.
        gradedRecord({ id: "rec2", metadata: { actor: "sub", cost_class: "subscription_sunk", cost_usd: "7" } }),
        // A pre-cost-recording record: no class, no count.
        gradedRecord({ id: "rec3", metadata: { actor: "old", grade: "verified" } }),
      ],
      attested: [attested({ costClass: "local_free" })],
    })
    expect(spend.spendUsd).toBe(0)
    expect(spend.meteredRuns).toBe(1)
    expect(spend.unpricedRuns).toBe(1)
    expect(spend.inputTokens).toBe(500)
  })
})

describe("saveActorPolicy (the settings write path)", () => {
  // No invite config: the gateway is unreachable, so a save queues
  // locally — the designed offline behavior, and the journal is
  // what loadActorPolicy reads first.
  const noGateway = { loadConfig: () => undefined }

  test("sync off refuses with the opt-in reason, nothing written", async () => {
    const dir = tempDir()
    const result = await saveActorPolicy(dir, { version: 1, deny: ["opencode"] }, noGateway)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain("team-memory enable")
    expect(await loadActorPolicy(dir)).toBeUndefined()
  })

  test("a saved policy governs at once from the journal; a second save supersedes it", async () => {
    const dir = tempDir()
    await setTeamMemoryEnabled(dir, true)
    const result = await saveActorPolicy(dir, { version: 1, deny: ["opencode"], metered_cap_usd: 10 }, noGateway)
    expect(result).toEqual({ ok: true, stored: false, container: path.basename(dir) })
    expect((await loadActorPolicy(dir))?.policy).toEqual({ version: 1, deny: ["opencode"], metered_cap_usd: 10 })
    const again = await saveActorPolicy(dir, { version: 1, deny: [] }, noGateway)
    expect(again.ok).toBe(true)
    expect((await loadActorPolicy(dir))?.policy).toEqual({ version: 1, deny: [] })
  })

  test("an invalid policy is refused before anything is written", async () => {
    const dir = tempDir()
    await setTeamMemoryEnabled(dir, true)
    const result = await saveActorPolicy(dir, { version: 1, deny: ["Bad Name"] }, noGateway)
    expect(result.ok).toBe(false)
    expect(await loadActorPolicy(dir)).toBeUndefined()
  })
})
