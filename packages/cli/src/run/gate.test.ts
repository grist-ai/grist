import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { containerForDirectory, createFileStore, listGateDecisions, NATIVE_ACTOR } from "@grist-ai/logic"
import { actorAvailability, evaluateGate, gateRegistrations } from "./gate"
import type { ActorRegistration } from "../commands/handlers/actors/shared"

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grist-gate-test-"))
}

/**
 * A PATH with no actor CLIs on it. Built-in actors resolve from the
 * real machine's PATH, so gate tests pin an empty one to stay
 * hermetic: registrations here come only from definition files.
 */
const NO_CLIS = fs.mkdtempSync(path.join(os.tmpdir(), "grist-gate-no-clis-"))

function writeStub(dir: string, name: string): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, "#!/bin/sh\nexit 0\n")
  fs.chmodSync(file, 0o755)
  return file
}

function writeDefinition(dir: string, name: string, lines: string[]) {
  const root = path.join(dir, ".grist", "team", "agent_definition")
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, `${name}.md`), ["---", "description: test actor", "mode: subagent", ...lines, "---", "Prompt."].join("\n"))
}

function actorFile(driver: string, costClass: string, command: string, capabilities = "[code.edit]"): string[] {
  return [
    "adapter_tier: local_cli",
    `adapter_driver: ${driver}`,
    `adapter_command: ${command}`,
    `adapter_cost_class: ${costClass}`,
    `adapter_capabilities: ${capabilities}`,
  ]
}

let previousMemoryEnv: string | undefined
beforeAll(() => {
  previousMemoryEnv = process.env.GRIST_MEMORY
  process.env.GRIST_MEMORY = "file"
})
afterAll(() => {
  if (previousMemoryEnv === undefined) delete process.env.GRIST_MEMORY
  else process.env.GRIST_MEMORY = previousMemoryEnv
})

describe("gateRegistrations", () => {
  test("collects materialized registrations without team sync", async () => {
    const dir = tempDir()
    const stub = writeStub(dir, "fake-codex")
    writeDefinition(dir, "codex-actor", actorFile("codex", "subscription_sunk", stub))
    const registrations = await gateRegistrations(dir, NO_CLIS)
    expect(registrations.map((registration) => registration.name)).toEqual(["codex-actor"])
  })
})

describe("actorAvailability", () => {
  const base: ActorRegistration = {
    name: "x",
    container: "repo",
    adapter: { tier: "local_cli", driver: "codex", cost_class: "subscription_sunk", capabilities: ["code.edit"] },
  }

  test("a driver with no runner is unavailable by name", () => {
    const availability = actorAvailability({ ...base, adapter: { ...base.adapter, driver: "custom" } })
    expect(availability.available).toBe(false)
    expect(availability.reason).toContain("no run adapter yet")
  })

  test("a command override is judged by the override itself", () => {
    const dir = tempDir()
    const stub = writeStub(dir, "fake-codex")
    expect(actorAvailability({ ...base, adapter: { ...base.adapter, command: stub } }).available).toBe(true)
    const missing = actorAvailability({ ...base, adapter: { ...base.adapter, command: path.join(dir, "nope") } })
    expect(missing.available).toBe(false)
    expect(missing.reason).toContain("not found on this machine")
  })
})

describe("evaluateGate", () => {
  test("no registrations: the gate does not engage and records nothing", async () => {
    const dir = tempDir()
    expect(await evaluateGate({ directory: dir, pathEnv: NO_CLIS, message: "do a thing" })).toBeUndefined()
    expect(listGateDecisions(dir)).toEqual([])
  })

  test("a built-in actor engages the gate with no registrations at all", async () => {
    const dir = tempDir()
    const bin = tempDir()
    writeStub(bin, "codex")
    const evaluation = await evaluateGate({ directory: dir, pathEnv: bin, message: "do a thing" })
    expect(evaluation?.decision.chosen).toBe("codex")
  })

  test("one available subscription actor beats the native actor, and the decision is recorded", async () => {
    const dir = tempDir()
    const stub = writeStub(dir, "fake-codex")
    writeDefinition(dir, "codex-actor", actorFile("codex", "subscription_sunk", stub))
    const evaluation = await evaluateGate({ directory: dir, pathEnv: NO_CLIS, message: "do a thing" })
    expect(evaluation?.decision.chosen).toBe("codex-actor")
    expect(evaluation?.chosen?.name).toBe("codex-actor")
    const decisions = listGateDecisions(dir)
    expect(decisions.length).toBe(1)
    expect(decisions[0]?.source).toBe("auto")
    expect(decisions[0]?.chosen).toBe("codex-actor")
    expect(decisions[0]?.reason).toContain("cheapest capable actor")
    expect(decisions[0]?.candidates.length).toBe(2)
  })

  test("a cursor actor is Auto-eligible now that its driver runs", async () => {
    const dir = tempDir()
    const stub = writeStub(dir, "fake-cursor-agent")
    writeDefinition(dir, "cursor-actor", actorFile("cursor", "subscription_sunk", stub))
    const evaluation = await evaluateGate({ directory: dir, pathEnv: NO_CLIS, message: "do a thing" })
    expect(evaluation?.decision.chosen).toBe("cursor-actor")
    expect(evaluation?.chosen?.name).toBe("cursor-actor")
  })

  test("an acp actor registered by command alone is Auto-eligible", async () => {
    const dir = tempDir()
    const stub = writeStub(dir, "mystery-agent")
    writeDefinition(dir, "mystery-actor", actorFile("acp", "subscription_sunk", stub))
    const evaluation = await evaluateGate({ directory: dir, pathEnv: NO_CLIS, message: "do a thing" })
    expect(evaluation?.decision.chosen).toBe("mystery-actor")
    expect(evaluation?.chosen?.name).toBe("mystery-actor")
  })

  test("an actor whose command is missing is never picked; the native actor wins with the exclusion recorded", async () => {
    const dir = tempDir()
    writeDefinition(dir, "ghost", actorFile("codex", "local_free", path.join(dir, "not-here")))
    const evaluation = await evaluateGate({ directory: dir, pathEnv: NO_CLIS, message: "do a thing" })
    expect(evaluation?.decision.chosen).toBe(NATIVE_ACTOR)
    const ghost = evaluation?.decision.candidates.find((candidate) => candidate.name === "ghost")
    expect(ghost?.eligible).toBe(false)
    expect(ghost?.excludedReason).toContain("not found on this machine")
  })

  function writePolicy(dir: string, body: Record<string, unknown>) {
    const root = path.join(dir, ".grist", "team", "actor_policy")
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, "actor-policy.json"), JSON.stringify(body))
  }

  test("team policy: a denied actor is excluded with the policy reason, and the record carries it", async () => {
    const dir = tempDir()
    const stub = writeStub(dir, "fake-codex")
    writeDefinition(dir, "codex-actor", actorFile("codex", "subscription_sunk", stub))
    writePolicy(dir, { version: 1, deny: ["codex-actor"] })
    const evaluation = await evaluateGate({ directory: dir, pathEnv: NO_CLIS, message: "do a thing" })
    expect(evaluation?.decision.chosen).toBe(NATIVE_ACTOR)
    const denied = evaluation?.decision.candidates.find((candidate) => candidate.name === "codex-actor")
    expect(denied?.eligible).toBe(false)
    expect(denied?.excludedReason).toContain("denied by team policy")
    const decisions = listGateDecisions(dir)
    expect(decisions).toHaveLength(1)
    expect(decisions[0]?.reason).toContain("denied by team policy")
  })

  test("team policy: recorded metered spend at the cap closes metered actors, not subscription actors", async () => {
    const dir = tempDir()
    const stub = writeStub(dir, "fake-cli")
    writeDefinition(dir, "metered-actor", actorFile("claude_code", "metered_api", stub))
    writeDefinition(dir, "codex-actor", actorFile("codex", "subscription_sunk", stub))
    writePolicy(dir, { version: 1, deny: [], metered_cap_usd: 5 })
    const store = createFileStore({ cwd: dir })
    await store.remember({
      content: "Verified change: actor metered-actor edited a.ts. Check passed when Grist re-ran it after the run.",
      container: containerForDirectory(dir),
      outcome: "tests_passed",
      metadata: {
        kind: "verified_change",
        actor: "metered-actor",
        grade: "verified",
        signature: "a.ts|check",
        cost_class: "metered_api",
        cost_usd: "5",
      },
    })
    const evaluation = await evaluateGate({ directory: dir, pathEnv: NO_CLIS, message: "do a thing" })
    const metered = evaluation?.decision.candidates.find((candidate) => candidate.name === "metered-actor")
    expect(metered?.eligible).toBe(false)
    expect(metered?.excludedReason).toContain("caps metered spend")
    expect(evaluation?.decision.chosen).toBe("codex-actor")
  })

  test("required capabilities the cheap actor lacks route to the capable one", async () => {
    const dir = tempDir()
    const stub = writeStub(dir, "fake-cli")
    writeDefinition(dir, "editor", actorFile("codex", "local_free", stub, "[code.edit]"))
    writeDefinition(dir, "reviewer", actorFile("claude_code", "metered_api", stub, "[code.edit, code.review]"))
    const store = createFileStore({ cwd: dir })
    await store.remember({
      content: "Verified change: actor reviewer edited a.ts. Check passed when Grist re-ran it after the run.",
      container: containerForDirectory(dir),
      outcome: "tests_passed",
      metadata: { kind: "verified_change", actor: "reviewer", grade: "verified", signature: "a.ts|check" },
    })
    const evaluation = await evaluateGate({ directory: dir, pathEnv: NO_CLIS, message: "review this", requiredCapabilities: ["code.review"] })
    expect(evaluation?.decision.chosen).toBe("reviewer")
    expect(evaluation?.record.requiredCapabilities).toEqual(["code.review"])
  })

  test("graded failures in the memory store move the pick to the clean actor", async () => {
    const dir = tempDir()
    const stub = writeStub(dir, "fake-cli")
    writeDefinition(dir, "sloppy", actorFile("codex", "subscription_sunk", stub))
    writeDefinition(dir, "steady", actorFile("claude_code", "metered_api", stub))
    const store = createFileStore({ cwd: dir })
    const container = containerForDirectory(dir)
    for (let index = 0; index < 2; index++) {
      await store.remember({
        content: `Failed approach (${container}): actor sloppy attempted something and the run did not succeed. Evidence: exit code 1. Do not retry this approach without new evidence.`,
        container,
        outcome: "check_failed",
        metadata: { kind: "actor_failed_approach", actor: "sloppy", grade: "failed", request: `attempt ${index}` },
      })
    }
    await store.remember({
      content: "Verified change: actor steady edited b.ts. Check passed when Grist re-ran it after the run.",
      container,
      outcome: "tests_passed",
      metadata: { kind: "verified_change", actor: "steady", grade: "verified", signature: "b.ts|check" },
    })
    const evaluation = await evaluateGate({ directory: dir, pathEnv: NO_CLIS, message: "do a thing" })
    expect(evaluation?.decision.chosen).toBe("steady")
    const sloppy = evaluation?.decision.candidates.find((candidate) => candidate.name === "sloppy")
    expect(sloppy?.verifiedNet).toBe(-2)
  })
})
