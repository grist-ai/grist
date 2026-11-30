import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { listMcpAudit } from "./mcp-audit.js"
import { callerForToken, endRunToken, mintRunToken, type McpCaller } from "./mcp-tokens.js"
import { createMcpToolProvider, type McpToolProvider, type McpToolsDeps } from "./mcp-tools.js"
import { listAttested } from "./memory/attested.js"
import { createFileStore } from "./memory/file-store.js"
import { containerForDirectory } from "./memory/team-objects.js"
import { defaultTeamObjectJournal, type TeamSyncState } from "./memory/team-sync.js"
import type { MemoryStore } from "./memory/types.js"

/**
 * The S-MCPG2 killer test at the logic layer (spec §8): an external
 * agent with no adapter, connected only over MCP (here: the tool
 * provider the server core dispatches to, called exactly as
 * tools/call calls it), holding only a run-scoped token, recalls a
 * verified lesson from a native run, reads the failed approaches,
 * and its outcome proposals are graded by Grist's own re-check:
 * unverifiable lands attested, re-checked-and-passing lands
 * verified, and no proposal can plant a verified lesson.
 */

function git(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" })
}

/** A small real repo whose check (`bun run test`) passes on its base tree and judges src.mjs. */
function gitRepo(): { dir: string; container: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-mcpg2-"))
  git(dir, ["init", "-q"])
  git(dir, ["config", "user.email", "test@example.com"])
  git(dir, ["config", "user.name", "Test"])
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fixture", packageManager: "bun@1.4.4", scripts: { test: "node check.mjs" } }, null, 2),
  )
  fs.writeFileSync(
    path.join(dir, "check.mjs"),
    [
      'import fs from "node:fs"',
      'const src = fs.readFileSync("src.mjs", "utf8")',
      'if (!src.includes("export function answer")) process.exit(1)',
      'const mod = await import("./src.mjs")',
      "if (mod.answer() !== 42) process.exit(1)",
      "",
    ].join("\n"),
  )
  fs.writeFileSync(path.join(dir, "src.mjs"), "export function answer() { return 42 }\n")
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-qm", "base"])
  return { dir, container: containerForDirectory(dir) }
}

function emptyState(): TeamSyncState {
  return {
    version: 1,
    enabled: true,
    revoked: false,
    cursor: 0,
    mirror: [],
    pending: [],
    pushed: {},
    rejected: {},
    objects: defaultTeamObjectJournal(),
  }
}

function provider(dir: string, state: TeamSyncState = emptyState(), extra?: Partial<McpToolsDeps>): McpToolProvider {
  return createMcpToolProvider({
    cwd: dir,
    createStore: (cwd) => createFileStore({ cwd }),
    loadState: async () => state,
    ...extra,
  })
}

function payload(result: { content: { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

/** Seed the memory a native run would have left: one verified lesson, one proven failure. */
async function seedNativeMemory(store: MemoryStore, container: string) {
  await store.remember({
    content: "Verified lesson: the widget cache must be invalidated before a re-render, proven by the render check.",
    container,
    outcome: "tests_passed",
    sessionID: "ses_native",
  })
  await store.remember({
    content:
      'Failed approach: actor native attempted "patch the renderer in place" and the run did not succeed. Evidence: the render check failed on a stale widget cache. Do not retry this approach without new evidence.',
    container,
    outcome: "check_failed",
    sessionID: "ses_native",
    metadata: { kind: "actor_failed_approach", actor: "native", grade: "failed", request: "patch the renderer in place" },
  })
}

describe("Grist tools over MCP (S-MCPG2)", () => {
  test("the killer test: recall, failed approaches, attested then verified grading, all on a run token", async () => {
    const { dir, container } = gitRepo()
    const store = createFileStore({ cwd: dir })
    await seedNativeMemory(store, container)
    const tools = provider(dir)

    // The external agent holds only this token, minted for its run.
    const { token } = mintRunToken(dir, {
      scope: { container, conversationID: "conv_1", sessionID: "ses_ext", actor: "external-agent" },
    })
    const caller = callerForToken(dir, token)
    expect(caller.kind).toBe("token")

    // 1. It recalls the verified lesson from the native run.
    const recall = payload(await tools.callTool(caller, "memory_recall", { query: "widget cache invalidated re-render" }))
    const hits = recall.hits as { content: string; outcome?: string }[]
    expect(hits.some((hit) => hit.content.includes("widget cache must be invalidated"))).toBe(true)
    expect(hits.every((hit) => hit.outcome !== "check_failed")).toBe(true)

    // 2. It reads the failed approaches for its repo, with evidence.
    const failures = payload(await tools.callTool(caller, "failed_approaches", {}))
    const approaches = failures.failed_approaches as { approach: string; evidence: string; run?: string }[]
    expect(approaches).toHaveLength(1)
    expect(approaches[0]!.approach).toBe("patch the renderer in place")
    expect(approaches[0]!.evidence).toContain("stale widget cache")
    expect(approaches[0]!.run).toBe("ses_native")

    // 3. A proposal Grist cannot re-check (no changes since the run
    // began) lands attested, and never enters verified memory.
    const first = payload(
      await tools.callTool(caller, "outcome_propose", {
        summary: "Wrote the release notes draft in my own workspace; no repository files changed.",
        status: "succeeded",
      }),
    )
    expect(first.grade).toBe("attested")
    const attested = listAttested({ cwd: dir, container })
    expect(attested.some((record) => record.content.includes("release notes draft"))).toBe(true)
    const afterFirst = (store.list ? await store.list() : [])
    expect(afterFirst.some((record) => record.content.includes("release notes draft"))).toBe(false)

    // 4. The agent does real work; Grist re-runs the check itself
    // over the changes and the outcome lands verified.
    fs.appendFileSync(path.join(dir, "src.mjs"), 'export function helper() { return "ok" }\n')
    const second = payload(
      await tools.callTool(caller, "outcome_propose", {
        summary: "Added the helper export to src.mjs; the check passes.",
        status: "succeeded",
      }),
    )
    expect(second.grade).toBe("verified")
    expect(second.changed_files).toEqual(["src.mjs"])
    const records = (store.list ? await store.list() : [])
    const verified = records.find((record) => record.metadata?.kind === "verified_change")
    expect(verified?.outcome).toBe("tests_passed")
    expect(verified?.metadata?.actor).toBe("external-agent")
  })

  test("a proposal whose claimed success fails Grist's re-check grades failed, never verified", async () => {
    const { dir, container } = gitRepo()
    const store = createFileStore({ cwd: dir })
    const tools = provider(dir)
    const { token } = mintRunToken(dir, { scope: { container, sessionID: "ses_ext", actor: "external-agent" } })
    const caller = callerForToken(dir, token)

    fs.writeFileSync(path.join(dir, "src.mjs"), "export function answer() { return 43 }\n")
    const result = payload(
      await tools.callTool(caller, "outcome_propose", { summary: "Changed the answer; all tests pass.", status: "succeeded" }),
    )
    expect(result.grade).toBe("failed")
    const records = (store.list ? await store.list() : [])
    expect(records.some((record) => record.outcome === "tests_passed")).toBe(false)
    const failure = records.find((record) => record.outcome === "check_failed")
    expect(failure?.content).toContain("the verification failed")
  })

  test("a failed proposal is recorded at full strength into the failed approaches", async () => {
    const { dir, container } = gitRepo()
    const tools = provider(dir)
    const caller: McpCaller = { kind: "local" }
    const result = payload(
      await tools.callTool(caller, "outcome_propose", {
        summary: "Tried the streaming renderer; it deadlocked on the second frame.",
        status: "failed",
        request: "stream the renderer",
      }),
    )
    expect(result.grade).toBe("failed")
    const failures = payload(await tools.callTool(caller, "failed_approaches", {}))
    const approaches = failures.failed_approaches as { approach: string }[]
    expect(approaches.some((entry) => entry.approach.includes("stream the renderer"))).toBe(true)
    expect(container).toBe(containerForDirectory(dir))
  })

  test("an expired or ended token is refused, and a refused caller sees no tools", async () => {
    const { dir, container } = gitRepo()
    const tools = provider(dir)
    const dead = mintRunToken(dir, { scope: { container }, ttlMs: -1000 })
    const expired = callerForToken(dir, dead.token)
    expect(expired.kind).toBe("refused")
    expect(await tools.listTools(expired)).toEqual([])
    const call = await tools.callTool(expired, "memory_recall", { query: "widget" })
    expect(call.isError).toBe(true)

    const live = mintRunToken(dir, { scope: { container } })
    endRunToken(dir, live.record.id)
    const ended = callerForToken(dir, live.token)
    expect(ended).toEqual({ kind: "refused", reason: "run token ended with its run" })
    const afterEnd = await tools.callTool(ended, "memory_recall", { query: "widget" })
    expect(afterEnd.isError).toBe(true)
  })

  test("a token scoped to another container reads nothing from this one", async () => {
    const { dir, container } = gitRepo()
    const store = createFileStore({ cwd: dir })
    await seedNativeMemory(store, container)
    const tools = provider(dir)
    const { token } = mintRunToken(dir, { scope: { container: "someone-elses-repo", sessionID: "ses_x" } })
    const caller = callerForToken(dir, token)

    const recall = payload(await tools.callTool(caller, "memory_recall", { query: "widget cache" }))
    expect(recall.hits).toEqual([])
    const named = await tools.callTool(caller, "memory_recall", { query: "widget cache", container })
    expect(named.isError).toBe(true)
    expect(JSON.parse(named.content[0]!.text).error).toContain("outside this token's scope")
    const failures = payload(await tools.callTool(caller, "failed_approaches", {}))
    expect(failures.failed_approaches).toEqual([])
  })

  test("a token's tool subset is enforced in listing and in calls", async () => {
    const { dir, container } = gitRepo()
    const tools = provider(dir)
    const { token } = mintRunToken(dir, { scope: { container, tools: ["memory_recall"] } })
    const caller = callerForToken(dir, token)
    expect((await tools.listTools(caller)).map((tool) => tool.name)).toEqual(["memory_recall"])
    const call = await tools.callTool(caller, "outcome_propose", { summary: "planted" })
    expect(call.isError).toBe(true)
    expect(JSON.parse(call.content[0]!.text).error).toContain("outside this token's scope")
  })

  test("inbox_park parks a D6 boundary as a question and refuses anything outside the list", async () => {
    const { dir } = gitRepo()
    const parked: unknown[] = []
    const tools = provider(dir, emptyState(), {
      loadInviteConfig: () => ({ code: "grist_sk_test", gatewayUrl: "https://gateway.example", kind: "api_key" as const }),
      postInboxItem: async (_config, input) => {
        parked.push(input)
        return {
          id: "inbox_1",
          team_id: "team_1",
          source: "question" as const,
          boundary: input.boundary,
          state: "pending" as const,
          question: input.question,
          detail: {},
          creator_user_id: "gu_1",
          request_id: null,
          session_id: null,
          answer: null,
          decided_by_user_id: null,
          created_at: 1,
          expires_at: 999,
          decided_at: null,
        }
      },
    })
    const caller: McpCaller = { kind: "local" }
    const result = payload(await tools.callTool(caller, "inbox_park", { boundary: "send", question: "Send the launch email?" }))
    expect(result.parked).toBe(true)
    expect(result.item_id).toBe("inbox_1")
    expect(parked).toHaveLength(1)

    const outside = await tools.callTool(caller, "inbox_park", { boundary: "delete-production", question: "Delete it?" })
    expect(outside.isError).toBe(true)
    expect(JSON.parse(outside.content[0]!.text).error).toContain("out of scope for parking")
    expect(parked).toHaveLength(1)

    // The park's audit row carries the boundary's cross-boundary class.
    const rows = listMcpAudit(dir)
    const parkRow = rows.find((row) => row.tool === "inbox_park" && row.status === "ok")
    expect(parkRow?.effects_class).toBe("send")
  })

  test("inbox_park fails closed when there is no signed-in inbox to hold the question", async () => {
    const { dir } = gitRepo()
    const tools = provider(dir, emptyState(), { loadInviteConfig: () => undefined })
    const result = await tools.callTool({ kind: "local" }, "inbox_park", { boundary: "deploy", question: "Ship it?" })
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0]!.text).error).toContain("has not been taken")
  })

  test("code_map_get serves the snapshot with its commit and staleness", async () => {
    const { dir, container } = gitRepo()
    const head = git(dir, ["rev-parse", "HEAD"]).trim()
    const state = emptyState()
    state.objects.pending.push({
      id: "obj_map1",
      kind: "code_map",
      container,
      name: "code-map",
      body: JSON.stringify({ nodes: [{ id: "a" }], edges: [] }),
      metadata: { commit_sha: head, generator_version: "graphify-1" },
    })
    const tools = provider(dir, state)
    const fresh = payload(await tools.callTool({ kind: "local" }, "code_map_get", {}))
    const snapshots = fresh.snapshots as { commit_sha: string; stale: boolean; graph: unknown }[]
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]!.commit_sha).toBe(head)
    expect(snapshots[0]!.stale).toBe(false)
    expect(snapshots[0]!.graph).toEqual({ nodes: [{ id: "a" }], edges: [] })

    fs.writeFileSync(path.join(dir, "notes.txt"), "moved on")
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-qm", "next"])
    const stale = payload(await tools.callTool({ kind: "local" }, "code_map_get", {}))
    expect((stale.snapshots as { stale: boolean }[])[0]!.stale).toBe(true)
  })

  test("filesystem_read serves manifest and pending objects, and nothing outside a token's container", async () => {
    const { dir, container } = gitRepo()
    const skillPath = ".grist/team/skill/deploy-check/SKILL.md"
    fs.mkdirSync(path.join(dir, ".grist/team/skill/deploy-check"), { recursive: true })
    fs.writeFileSync(path.join(dir, skillPath), "---\nname: deploy-check\n---\nRun the smoke suite.")
    const state = emptyState()
    state.objects.manifest["skill:repo:deploy-check"] = {
      kind: "skill",
      container,
      name: "deploy-check",
      id: "obj_s1",
      seq: 1,
      hash: "abc",
      path: skillPath,
      authorUserId: "gu_1",
    }
    state.objects.pending.push({
      id: "obj_b1",
      kind: "bot",
      container,
      name: "nightly",
      body: JSON.stringify({ version: 1 }),
      metadata: {},
    })
    const tools = provider(dir, state)
    const skill = payload(await tools.callTool({ kind: "local" }, "filesystem_read", { kind: "skill", name: "deploy-check" }))
    expect(skill.version).toBe("obj_s1")
    expect(skill.body).toContain("Run the smoke suite.")
    const bot = payload(await tools.callTool({ kind: "local" }, "filesystem_read", { kind: "bot", name: "nightly" }))
    expect(bot.pending).toBe(true)

    const missing = await tools.callTool({ kind: "local" }, "filesystem_read", { kind: "skill", name: "nope" })
    expect(missing.isError).toBe(true)

    const { token } = mintRunToken(dir, { scope: { container: "other-container" } })
    const outsider = callerForToken(dir, token)
    const leaked = await tools.callTool(outsider, "filesystem_read", { kind: "skill", name: "deploy-check" })
    expect(leaked.isError).toBe(true)
    expect(JSON.parse(leaked.content[0]!.text).error).toContain("not found")
  })

  test("every call writes one audit row: hash and redacted summary, never argument bodies", async () => {
    const { dir, container } = gitRepo()
    const tools = provider(dir)
    const caller: McpCaller = { kind: "local" }
    await tools.callTool(caller, "memory_recall", { query: "a very secret search phrase" })
    await tools.callTool(caller, "outcome_propose", { summary: "contains a secret plan", status: "failed" })
    const rows = listMcpAudit(dir).filter((row) => row.tool === "memory_recall" || row.tool === "outcome_propose")
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.args_hash).toMatch(/^[0-9a-f]{64}$/)
      expect(row.duration_ms).toBeGreaterThanOrEqual(0)
      expect(row.status).toBe("ok")
    }
    const recallRow = rows.find((row) => row.tool === "memory_recall")
    expect(recallRow?.effects_class).toBe("read")
    expect(recallRow?.args_summary).toContain("query:string(27)")
    const raw = fs.readFileSync(path.join(dir, ".grist", "mcp-audit.jsonl"), "utf8")
    expect(raw).not.toContain("a very secret search phrase")
    expect(raw).not.toContain("contains a secret plan")
    expect(container).toBeTruthy()
  })
})
