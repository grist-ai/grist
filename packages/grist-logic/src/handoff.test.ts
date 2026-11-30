import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ActorRun } from "./actors.js"
import {
  assembleHandoffPacket,
  attestedContextFor,
  captureActorOutcome,
  changedFilesBetween,
  decideOutcomeGrade,
  failedApproachesFromRecords,
  handoffRenderingFor,
  loadHandoffPacket,
  renderHandoffPacket,
  renderInvocation,
  snapshotGitState,
  storeHandoffPacket,
  type HandoffPacket,
} from "./handoff.js"
import { listAttested } from "./memory/attested.js"
import { createFileStore } from "./memory/file-store.js"

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function gitRepo(): string {
  const dir = tempDir("grist-handoff-git-")
  execFileSync("git", ["init", "-q"], { cwd: dir })
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n")
  execFileSync("git", ["add", "."], { cwd: dir })
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: dir })
  return dir
}

const emptyPacketSources = {
  posted: [],
  failedApproaches: [],
  verifiedHits: [],
  attested: [],
}

describe("assembleHandoffPacket (UNI spec §4.3)", () => {
  test("a fresh conversation still produces a well-formed packet", () => {
    const packet = assembleHandoffPacket({ request: "Do the thing", ...emptyPacketSources })
    expect(packet.version).toBe(1)
    expect(packet.request).toBe("Do the thing")
    expect(packet.goal).toBeUndefined()
    expect(packet.decisions).toEqual([])
    expect(packet.deliverables).toEqual([])
    expect(packet.failedApproaches).toEqual([])
    expect(packet.verifiedMemory).toEqual([])
    expect(packet.attestedContext).toEqual([])
    expect(packet.artifacts).toEqual([])
    const rendered = renderHandoffPacket(packet)
    expect(rendered).toContain("## Current request")
    expect(rendered).toContain("Do the thing")
    expect(rendered).not.toContain("Failed approaches")
  })

  test("posted history becomes decisions, deliverables, and artifact pointers", () => {
    const packet = assembleHandoffPacket({
      goal: "Ship the greeting fix",
      request: "Now add a test",
      posted: [
        { kind: "user", text: "Fix the greeting" },
        { kind: "message", text: "Fixed the greeting in greet.ts.", actor: "ext-a" },
        { kind: "files", files: ["src/greet.ts"] },
        { kind: "outcome", status: "failed", actor: "ext-a" },
      ],
      failedApproaches: [],
      verifiedHits: [],
      attested: [],
      artifacts: [".grist/team/artifact/spec.md"],
    })
    expect(packet.goal).toBe("Ship the greeting fix")
    expect(packet.decisions).toEqual(["Fixed the greeting in greet.ts."])
    expect(packet.deliverables).toEqual(["A run by actor ext-a ended failed."])
    expect(packet.artifacts).toEqual([".grist/team/artifact/spec.md", "src/greet.ts"])
  })

  test("verified memory is trimmed to the budget, ranked order kept, top hit always survives", () => {
    const big = "x".repeat(2000)
    const packet = assembleHandoffPacket({
      request: "q",
      ...emptyPacketSources,
      verifiedHits: [{ content: big }, { content: big }, { content: "small lesson" }],
      budgetTokens: 600,
    })
    expect(packet.verifiedMemory).toEqual([big, "small lesson"])
  })
})

describe("failedApproachesFromRecords", () => {
  test("only check_failed records, with grading metadata preferred and duplicates dropped", () => {
    const approaches = failedApproachesFromRecords([
      { content: "Verified change: something", outcome: "tests_passed", sessionID: "ses_0", metadata: undefined },
      {
        content: "Failed approach (repo): actor ext-a attempted \"guess the answer\" and the run did not succeed. Evidence: boom.",
        outcome: "check_failed",
        sessionID: "ses_1",
        metadata: { kind: "actor_failed_approach", actor: "ext-a", request: "guess the answer" },
      },
      {
        content: "Negative example (repo): the bash tool failed 2× with \"nope\".",
        outcome: "check_failed",
        sessionID: "ses_2",
        metadata: { kind: "negative_example", tool: "bash" },
      },
      {
        content: "Failed approach (repo): actor ext-a attempted \"guess the answer\" and the run did not succeed. Evidence: boom.",
        outcome: "check_failed",
        sessionID: "ses_3",
        metadata: { actor: "ext-a", request: "guess the answer" },
      },
    ])
    expect(approaches).toHaveLength(2)
    expect(approaches[0]).toMatchObject({ approach: "guess the answer", run: "ses_1", actor: "ext-a" })
    expect(approaches[1]?.approach).toContain("Negative example")
    expect(approaches[1]?.actor).toBeUndefined()
  })
})

describe("renderHandoffPacket", () => {
  test("attested context is rendered after, and never inside, the verified section", () => {
    const packet: HandoffPacket = {
      version: 1,
      request: "Continue",
      decisions: [],
      deliverables: [],
      failedApproaches: [{ approach: "guess randomly", evidence: "the check failed", run: "ses_1", actor: "ext-a" }],
      verifiedMemory: ["VERIFIED FACT X"],
      attestedContext: [{ content: "ATTESTED CLAIM Y", actor: "ext-b" }],
      artifacts: [],
    }
    const rendered = renderHandoffPacket(packet)
    const verifiedAt = rendered.indexOf("## Verified memory")
    const factAt = rendered.indexOf("VERIFIED FACT X")
    const attestedAt = rendered.indexOf("## Attested context")
    const claimAt = rendered.indexOf("ATTESTED CLAIM Y")
    expect(verifiedAt).toBeGreaterThan(-1)
    expect(factAt).toBeGreaterThan(verifiedAt)
    expect(attestedAt).toBeGreaterThan(factAt)
    expect(claimAt).toBeGreaterThan(attestedAt)
    expect(rendered.slice(verifiedAt, attestedAt)).not.toContain("ATTESTED CLAIM Y")
    expect(rendered).toContain("NOT verified")
    expect(rendered).toContain("## Failed approaches: do not retry these")
    expect(rendered).toContain("guess randomly")
  })

  test("a stale code map is flagged as stale in the brief", () => {
    const packet = assembleHandoffPacket({
      request: "q",
      ...emptyPacketSources,
      codeMap: { name: "code-map", commitSha: "abc1234", stale: true },
    })
    expect(renderHandoffPacket(packet)).toContain("STALE")
    expect(renderHandoffPacket(packet)).toContain("abc1234")
  })
})

describe("renderInvocation (UNI spec §5.3)", () => {
  const packet = assembleHandoffPacket({ request: "q", ...emptyPacketSources })

  test("claude_code and codex render through the system prompt channel", () => {
    expect(handoffRenderingFor("claude_code")).toBe("system_prompt")
    expect(handoffRenderingFor("codex")).toBe("system_prompt")
    const invocation = renderInvocation({ driver: "codex", packet, basePrompt: "the ask" })
    expect(invocation.rendering).toBe("system_prompt")
    expect(invocation.prompt).toBe("the ask")
    expect(invocation.instructions).toContain("# Handoff from Grist")
  })

  test("opencode renders through its inline-config agent channel; hermes and openclaw take the prefix", () => {
    expect(handoffRenderingFor("opencode")).toBe("system_prompt")
    const invocation = renderInvocation({ driver: "opencode", packet, basePrompt: "the ask" })
    expect(invocation.rendering).toBe("system_prompt")
    expect(invocation.prompt).toBe("the ask")
    expect(invocation.instructions).toContain("# Handoff from Grist")
    expect(handoffRenderingFor("hermes")).toBe("prompt_prefix")
    expect(handoffRenderingFor("openclaw")).toBe("prompt_prefix")
  })

  test("a driver with no instruction channel falls back to the prompt prefix", () => {
    expect(handoffRenderingFor("custom")).toBe("prompt_prefix")
    const invocation = renderInvocation({ driver: "custom", packet, basePrompt: "the ask" })
    expect(invocation.instructions).toBeUndefined()
    expect(invocation.prompt.startsWith("# Handoff from Grist")).toBe(true)
    expect(invocation.prompt.endsWith("the ask")).toBe(true)
  })

  test("grok_build and antigravity render through their instruction channels; cursor and acp take the prefix", () => {
    expect(handoffRenderingFor("grok_build")).toBe("system_prompt")
    const grok = renderInvocation({ driver: "grok_build", packet, basePrompt: "the ask" })
    expect(grok.rendering).toBe("system_prompt")
    expect(grok.prompt).toBe("the ask")
    expect(grok.instructions).toContain("# Handoff from Grist")
    expect(handoffRenderingFor("antigravity")).toBe("system_prompt")
    const antigravity = renderInvocation({ driver: "antigravity", packet, basePrompt: "the ask" })
    expect(antigravity.rendering).toBe("system_prompt")
    expect(antigravity.instructions).toContain("# Handoff from Grist")
    expect(handoffRenderingFor("cursor")).toBe("prompt_prefix")
    expect(handoffRenderingFor("acp")).toBe("prompt_prefix")
  })
})

describe("packet storage", () => {
  test("the stored packet round-trips and is named by session id", () => {
    const dir = tempDir("grist-handoff-store-")
    const packet = assembleHandoffPacket({ request: "q", ...emptyPacketSources })
    const relative = storeHandoffPacket(dir, {
      version: 1,
      sessionID: "ses_42",
      actor: "ext-a",
      driver: "codex",
      rendering: "system_prompt",
      storedAt: 123,
      packet,
    })
    expect(relative).toBe(".grist/handoff/ses_42.json")
    expect(fs.existsSync(path.join(dir, relative))).toBe(true)
    const loaded = loadHandoffPacket(dir, "ses_42")
    expect(loaded?.actor).toBe("ext-a")
    expect(loaded?.packet.request).toBe("q")
    expect(loadHandoffPacket(dir, "ses_missing")).toBeUndefined()
  })
})

describe("git state snapshots", () => {
  test("changed files are detected: modified, untracked, and re-edited dirty files", () => {
    const dir = gitRepo()
    const clean = snapshotGitState(dir)
    expect(changedFilesBetween(clean, snapshotGitState(dir), dir)).toEqual([])

    fs.writeFileSync(path.join(dir, "a.txt"), "two\n")
    fs.writeFileSync(path.join(dir, "b.txt"), "new\n")
    const dirty = snapshotGitState(dir)
    expect(changedFilesBetween(clean, dirty, dir)).toEqual(["a.txt", "b.txt"])

    fs.writeFileSync(path.join(dir, "a.txt"), "three\n")
    const redirtied = snapshotGitState(dir)
    expect(changedFilesBetween(dirty, redirtied, dir)).toEqual(["a.txt"])
  })

  test("outside a git repo the snapshot is empty and nothing is changed", () => {
    const dir = tempDir("grist-handoff-nogit-")
    const state = snapshotGitState(dir)
    expect(state.files).toEqual({})
    expect(changedFilesBetween(state, snapshotGitState(dir), dir)).toEqual([])
  })
})

describe("decideOutcomeGrade (UNI spec §4.4)", () => {
  const unavailable = { status: "unavailable", reason: "no check" } as const

  test("run failure and interruption grade failed without any check", () => {
    expect(decideOutcomeGrade({ runStatus: "failed", changedFiles: [], verify: unavailable }).grade).toBe("failed")
    expect(decideOutcomeGrade({ runStatus: "interrupted", changedFiles: [], verify: unavailable }).grade).toBe("failed")
  })

  test("a passing re-check over real changes verifies; over no changes it only attests", () => {
    expect(decideOutcomeGrade({ runStatus: "succeeded", changedFiles: ["a.ts"], verify: { status: "passed" } }).grade).toBe("verified")
    expect(decideOutcomeGrade({ runStatus: "succeeded", changedFiles: [], verify: { status: "passed" } }).grade).toBe("attested")
  })

  test("a failing re-check grades failed; an un-runnable or absent check attests", () => {
    expect(decideOutcomeGrade({ runStatus: "succeeded", changedFiles: ["a.ts"], verify: { status: "failed" } }).grade).toBe("failed")
    expect(decideOutcomeGrade({ runStatus: "succeeded", changedFiles: ["a.ts"], verify: { status: "errored", error: "boom" } }).grade).toBe("attested")
    expect(decideOutcomeGrade({ runStatus: "succeeded", changedFiles: ["a.ts"], verify: unavailable }).grade).toBe("attested")
  })
})

describe("captureActorOutcome", () => {
  const passingCheck = async () => ({ status: "passed" as const, outputTail: "3 pass" })
  const failingCheck = async () => ({ status: "failed" as const, outputTail: "1 fail" })
  const verifyCommand = { command: "node verify.js", source: "package.json scripts.test" }

  test("a failed run records a failed approach at full strength, with actor provenance", async () => {
    const dir = tempDir("grist-grade-failed-")
    const store = createFileStore({ cwd: dir })
    const run: ActorRun = { status: "failed", text: "", error: "expected the right answer, got a guess" }
    const result = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "guess-actor",
      request: "Write the right answer into solution.txt",
      run,
      sessionID: "ses_a",
      before: { files: {} },
      after: { files: {} },
      verifyCommand,
      runCheck: passingCheck,
    })
    expect(result.grade).toBe("failed")
    const records = await store.list!()
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      outcome: "check_failed",
      sessionID: "ses_a",
      metadata: { kind: "actor_failed_approach", actor: "guess-actor", request: "Write the right answer into solution.txt" },
    })
    expect(records[0]?.content).toContain("Do not retry this approach without new evidence")
    expect(listAttestedEmpty(dir)).toBe(true)
  })

  test("a succeeded run whose re-check fails grades failed, not attested", async () => {
    const dir = gitRepo()
    const store = createFileStore({ cwd: dir })
    const before = snapshotGitState(dir)
    fs.writeFileSync(path.join(dir, "solution.txt"), "a guess\n")
    const after = snapshotGitState(dir)
    const result = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "guess-actor",
      request: "Write the right answer into solution.txt",
      run: { status: "succeeded", text: "Done, tests pass." },
      sessionID: "ses_a",
      before,
      after,
      verifyCommand,
      runCheck: failingCheck,
    })
    expect(result.grade).toBe("failed")
    expect(result.changedFiles).toEqual(["solution.txt"])
    const records = await store.list!()
    expect(records[0]?.outcome).toBe("check_failed")
    expect(records[0]?.content).toContain("re-ran")
    expect(records[0]?.metadata?.check).toBe("node verify.js")
  })

  test("a succeeded run with changes and a passing re-check verifies, and dedupes by signature", async () => {
    const dir = gitRepo()
    const store = createFileStore({ cwd: dir })
    const before = snapshotGitState(dir)
    fs.writeFileSync(path.join(dir, "solution.txt"), "the right answer\n")
    const after = snapshotGitState(dir)
    const input = {
      store,
      directory: dir,
      container: "repo",
      actor: "fix-actor",
      request: "Write the right answer into solution.txt",
      run: { status: "succeeded", text: "Done." } as ActorRun,
      sessionID: "ses_b",
      before,
      after,
      verifyCommand,
      runCheck: passingCheck,
    }
    const first = await captureActorOutcome(input)
    expect(first.grade).toBe("verified")
    expect(first.record).toMatchObject({ outcome: "tests_passed", metadata: { actor: "fix-actor", grade: "verified" } })

    const second = await captureActorOutcome({ ...input, sessionID: "ses_b2" })
    expect(second.grade).toBe("verified")
    expect(second.record).toBeUndefined()
    expect(await store.list!()).toHaveLength(1)
  })

  test("a succeeded run with no check available lands attested, in the attested store only", async () => {
    const dir = tempDir("grist-grade-attested-")
    const store = createFileStore({ cwd: dir })
    const result = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "report-actor",
      request: "Summarize the repo",
      run: { status: "succeeded", text: "It is a small repo." },
      sessionID: "ses_c",
      before: { files: {} },
      after: { files: {} },
    })
    expect(result.grade).toBe("attested")
    expect(await store.list!()).toEqual([])
    const attested = attestedContextFor(dir, "repo")
    expect(attested).toHaveLength(1)
    expect(attested[0]?.actor).toBe("report-actor")
    expect(attested[0]?.content).toContain("could not independently verify")
  })

  test("the killer demo at the store level: A's failure is in B's packet, B's verified change is recallable", async () => {
    const dir = gitRepo()
    const store = createFileStore({ cwd: dir })

    // Actor A attempts the approach and fails.
    const beforeA = snapshotGitState(dir)
    fs.writeFileSync(path.join(dir, "solution.txt"), "a guess\n")
    const afterA = snapshotGitState(dir)
    const gradeA = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "guess-actor",
      request: "Write the right answer into solution.txt",
      run: { status: "succeeded", text: "Done, the answer is in." },
      sessionID: "ses_a",
      before: beforeA,
      after: afterA,
      verifyCommand,
      runCheck: failingCheck,
    })
    expect(gradeA.grade).toBe("failed")

    // Actor B starts in the same conversation: its packet is assembled
    // from the conversation's own records, exactly the spine's first source.
    const records = await store.list!()
    const conversationRecords = records.filter((record) => record.sessionID === "ses_a")
    const packetB = assembleHandoffPacket({
      goal: "Write the right answer into solution.txt",
      request: "Write the right answer into solution.txt",
      posted: [
        { kind: "message", text: "Done, the answer is in.", actor: "guess-actor" },
        { kind: "outcome", status: "succeeded", actor: "guess-actor" },
      ],
      failedApproaches: failedApproachesFromRecords(conversationRecords),
      verifiedHits: [],
      attested: attestedContextFor(dir, "repo"),
    })
    const renderedB = renderHandoffPacket(packetB)
    expect(renderedB).toContain("## Failed approaches: do not retry these")
    expect(renderedB).toContain("Write the right answer into solution.txt")
    expect(renderedB).toContain("guess-actor")

    // Actor B does the work properly; Grist re-checks and verifies.
    const beforeB = snapshotGitState(dir)
    fs.writeFileSync(path.join(dir, "solution.txt"), "the right answer\n")
    const afterB = snapshotGitState(dir)
    const gradeB = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "fix-actor",
      request: "Write the right answer into solution.txt",
      run: { status: "succeeded", text: "Wrote the verified answer." },
      sessionID: "ses_b",
      before: beforeB,
      after: afterB,
      verifyCommand,
      runCheck: passingCheck,
    })
    expect(gradeB.grade).toBe("verified")

    // A later run recalls B's verified change as verified memory, and
    // A's failure still surfaces as a failed approach, not a lesson.
    const hits = await store.recall({ query: "solution.txt", container: "repo", limit: 12 })
    const verifiedHits = hits.filter((hit) => hit.outcome !== "check_failed")
    expect(verifiedHits.some((hit) => hit.content.includes("fix-actor"))).toBe(true)
    expect(verifiedHits.some((hit) => hit.content.includes("Failed approach"))).toBe(false)
  })
})

function listAttestedEmpty(dir: string): boolean {
  return attestedContextFor(dir, "repo").length === 0
}

describe("captureActorOutcome cost recording (S-UNI5)", () => {
  const passingCheck = async () => ({ status: "passed" as const, outputTail: "3 pass" })
  const verifyCommand = { command: "node verify.js", source: "package.json scripts.test" }

  test("a verified record carries the run's real reported cost, tokens and cost class", async () => {
    const dir = gitRepo()
    const store = createFileStore({ cwd: dir })
    const before = snapshotGitState(dir)
    fs.writeFileSync(path.join(dir, "solution.txt"), "the right answer\n")
    const after = snapshotGitState(dir)
    const result = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "fix-actor",
      costClass: "metered_api",
      request: "Write the right answer into solution.txt",
      run: { status: "succeeded", text: "Done.", costUSD: 1.25, inputTokens: 1200, outputTokens: 300 },
      sessionID: "ses_cost",
      before,
      after,
      verifyCommand,
      runCheck: passingCheck,
    })
    expect(result.grade).toBe("verified")
    expect(result.record?.metadata).toMatchObject({
      cost_class: "metered_api",
      cost_usd: "1.25",
      input_tokens: "1200",
      output_tokens: "300",
    })
  })

  test("a failed record carries the same fields; a run reporting no cost leaves them absent", async () => {
    const dir = tempDir("grist-grade-cost-failed-")
    const store = createFileStore({ cwd: dir })
    const priced = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "guess-actor",
      costClass: "metered_api",
      request: "Write the right answer into solution.txt",
      run: { status: "failed", text: "", error: "boom", costUSD: 0.5, inputTokens: 10, outputTokens: 2 },
      sessionID: "ses_cost_f",
      before: { files: {} },
      after: { files: {} },
      verifyCommand,
      runCheck: passingCheck,
    })
    expect(priced.grade).toBe("failed")
    expect(priced.record?.metadata).toMatchObject({ cost_class: "metered_api", cost_usd: "0.5" })

    const unpriced = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "quiet-actor",
      costClass: "metered_api",
      request: "Try something else",
      run: { status: "failed", text: "", error: "boom" },
      sessionID: "ses_cost_u",
      before: { files: {} },
      after: { files: {} },
      verifyCommand,
      runCheck: passingCheck,
    })
    expect(unpriced.record?.metadata?.cost_class).toBe("metered_api")
    expect(unpriced.record?.metadata?.cost_usd).toBeUndefined()
  })

  test("an attested report carries cost fields in the attested store", async () => {
    const dir = tempDir("grist-grade-cost-attested-")
    const store = createFileStore({ cwd: dir })
    const result = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "report-actor",
      costClass: "metered_api",
      request: "Summarize the repo",
      run: { status: "succeeded", text: "It is a small repo.", costUSD: 0.25, inputTokens: 100, outputTokens: 20 },
      sessionID: "ses_cost_a",
      before: { files: {} },
      after: { files: {} },
    })
    expect(result.grade).toBe("attested")
    const attested = listAttested({ cwd: dir, container: "repo" })
    expect(attested).toHaveLength(1)
    expect(attested[0]).toMatchObject({ costClass: "metered_api", costUSD: 0.25, inputTokens: 100, outputTokens: 20 })
  })
})
