import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ActorSessionTransfer } from "./actor-run"
import { draftFanoutProposal, executeFanoutRun, parseFanoutProposal, type FanoutHost } from "./fanout"

/**
 * S-FAN2 — Split fan-out against real git repositories with stub
 * ACP actors: parallel worktree execution, then landing decided by
 * the COMBINED result — candidates merge in order onto a scratch
 * integration branch, the repo's check grades the combined tree,
 * failing merges roll back from the tail, and held subtasks keep
 * their branches for review.
 *
 * The fixture's check passes when every part-*.txt file present
 * contains "right". The good stub writes the part file its prompt
 * names with the right content; the bad stubs write wrong ones.
 * Per-worktree spine grades still land on the outcomes, but under
 * the combined model they no longer decide what lands.
 */

const GOOD_STUB = [
  "#!/usr/bin/env bun",
  'import fs from "node:fs"',
  'import path from "node:path"',
  'import readline from "node:readline"',
  "const rl = readline.createInterface({ input: process.stdin })",
  'const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")',
  'rl.on("line", (line) => {',
  "  let message",
  "  try { message = JSON.parse(line) } catch { return }",
  '  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })',
  '  if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "stub_cli" } })',
  '  if (message.method === "session/prompt") {',
  '    const text = (message.params.prompt ?? []).map((block) => block.text ?? "").join("\\n")',
  '    const file = /part-[a-z]+\\.txt/.exec(text)?.[0] ?? "part-a.txt"',
  '    fs.writeFileSync(path.join(process.cwd(), file), "the right answer\\n")',
  '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done from stub" } } } })',
  '    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 7 } } })',
  "  }",
  "})",
].join("\n")

const BAD_STUB = [
  "#!/usr/bin/env bun",
  'import fs from "node:fs"',
  'import path from "node:path"',
  'import readline from "node:readline"',
  "const rl = readline.createInterface({ input: process.stdin })",
  'const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")',
  'rl.on("line", (line) => {',
  "  let message",
  "  try { message = JSON.parse(line) } catch { return }",
  '  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })',
  '  if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "stub_cli" } })',
  '  if (message.method === "session/prompt") {',
  '    fs.writeFileSync(path.join(process.cwd(), "part-bad.txt"), "a wrong answer\\n")',
  '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done from stub" } } } })',
  '    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 7 } } })',
  "  }",
  "})",
].join("\n")

const NAMED_BAD_STUB = GOOD_STUB.replace('"the right answer\\n"', '"a wrong answer\\n"')

const SLOW_STUB = [
  "#!/usr/bin/env bun",
  'import fs from "node:fs"',
  'import path from "node:path"',
  'import readline from "node:readline"',
  "const rl = readline.createInterface({ input: process.stdin })",
  'const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")',
  'rl.on("line", (line) => {',
  "  let message",
  "  try { message = JSON.parse(line) } catch { return }",
  '  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })',
  '  if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "stub_cli" } })',
  '  if (message.method === "session/prompt") {',
  "    // Answers eventually — a stop test aborts long before this fires.",
  "    setTimeout(() => {",
  '      fs.writeFileSync(path.join(process.cwd(), "part-slow.txt"), "the right answer\\n")',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done from stub" } } } })',
  '      send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 7 } } })',
  "    }, 30_000)",
  "  }",
  "})",
].join("\n")

const README_STUB = [
  "#!/usr/bin/env bun",
  'import fs from "node:fs"',
  'import path from "node:path"',
  'import readline from "node:readline"',
  "const rl = readline.createInterface({ input: process.stdin })",
  'const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")',
  'rl.on("line", (line) => {',
  "  let message",
  "  try { message = JSON.parse(line) } catch { return }",
  '  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })',
  '  if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "stub_cli" } })',
  '  if (message.method === "session/prompt") {',
  '    const text = (message.params.prompt ?? []).map((block) => block.text ?? "").join("\\n")',
  '    const marker = /content-([a-z]+)/.exec(text)?.[1] ?? "none"',
  '    fs.writeFileSync(path.join(process.cwd(), "README.md"), "content: " + marker + "\\n")',
  '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done from stub" } } } })',
  '    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 7 } } })',
  "  }",
  "})",
].join("\n")

function gitRepo(options?: { verify?: string; testScript?: boolean }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-fanout-"))
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" })
  git(["init", "-q"])
  git(["config", "user.email", "test@example.com"])
  git(["config", "user.name", "Test"])
  const testScript = options?.testScript !== false
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(testScript ? { name: "fixture", scripts: { test: "node verify.js" } } : { name: "fixture" }, null, 2),
  )
  if (testScript)
    fs.writeFileSync(
      path.join(dir, "verify.js"),
      options?.verify ??
        [
          'const fs = require("fs")',
          'const parts = fs.readdirSync(".").filter((name) => /^part-.*\\.txt$/.test(name))',
          'process.exit(parts.every((name) => fs.readFileSync(name, "utf8").includes("right")) ? 0 : 1)',
          "",
        ].join("\n"),
    )
  fs.writeFileSync(path.join(dir, "README.md"), "fixture\n")
  for (const [name, script] of [
    ["stub-good", GOOD_STUB],
    ["stub-bad", BAD_STUB],
    ["stub-named-bad", NAMED_BAD_STUB],
    ["stub-readme", README_STUB],
    ["stub-slow", SLOW_STUB],
  ] as const) {
    const stub = path.join(dir, name)
    fs.writeFileSync(stub, script)
    fs.chmodSync(stub, 0o755)
    const definition = [
      "---",
      `description: Stub ACP agent ${name}`,
      "mode: subagent",
      "adapter_tier: local_cli",
      "adapter_driver: acp",
      `adapter_command: ${process.execPath} ${stub}`,
      "adapter_cost_class: subscription_sunk",
      "adapter_capabilities: [code.edit]",
      "---",
      "You are a stub agent.",
    ].join("\n")
    const root = path.join(dir, ".grist", "team", "agent_definition")
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, `${name}.md`), definition)
  }
  git(["add", "-A"])
  git(["commit", "-qm", "fixture"])
  return dir
}

function host(directory: string, recorded: ActorSessionTransfer[]): FanoutHost {
  return {
    projectID: "proj_fixture",
    recordDirectory: directory,
    resolveConversation: async ({ conversationID, title }) => {
      if (conversationID !== undefined) return { id: conversationID, title: "Known conversation" }
      return { id: "conv_fanout", title }
    },
    conversationView: async () => undefined,
    recordTransfer: async (transfer) => {
      recorded.push(transfer)
    },
  }
}

async function withMemoryLocal<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.GRIST_MEMORY
  process.env.GRIST_MEMORY = "local"
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.GRIST_MEMORY
    else process.env.GRIST_MEMORY = previous
  }
}

function branches(dir: string): string[] {
  return execFileSync("git", ["branch", "--list", "grist/fanout-*"], { cwd: dir, encoding: "utf8" })
    .split("\n")
    .map((line) => line.replace(/^[* ]+/, "").trim())
    .filter(Boolean)
}

describe("executeFanoutRun", () => {
  test(
    "two verified subtasks land in order and the fan-out succeeds",
    async () => {
      const dir = gitRepo()
      const recorded: ActorSessionTransfer[] = []
      let sessions = 0
      let messages = 0
      const result = await withMemoryLocal(() =>
        executeFanoutRun({
          directory: dir,
          message: "Write both parts",
          subtasks: [
            { title: "Part A", message: "Create part-a.txt with the right answer", actor: "stub-good" },
            { title: "Part B", message: "Create part-b.txt with the right answer", actor: "stub-good" },
          ],
          host: host(dir, recorded),
          newFanoutID: () => "fan_test_000001",
          newSessionID: () => `ses_fan_${++sessions}`,
          newMessageID: () => `msg_fan_${++messages}`,
        }),
      )
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") return
      expect(result.status).toBe("succeeded")
      expect(result.conversationID).toBe("conv_fanout")
      expect(result.subtasks.map((subtask) => subtask.grade)).toEqual(["verified", "verified"])
      expect(result.subtasks.every((subtask) => subtask.landed)).toBe(true)
      // Both subtask files are in the project checkout, merged.
      expect(fs.readFileSync(path.join(dir, "part-a.txt"), "utf8")).toContain("right")
      expect(fs.readFileSync(path.join(dir, "part-b.txt"), "utf8")).toContain("right")
      // Landed branches are deleted and the worktrees are gone.
      expect(branches(dir)).toEqual([])
      expect(fs.existsSync(path.join(dir, ".grist", "fanout"))).toBe(false)
      // Both subtask sessions were handed to the host for recording,
      // and the summary transfer carries the fan-out's verdict.
      expect(recorded).toHaveLength(2)
      expect(result.summaryTransfer.info.metadata).toMatchObject({
        fanout_status: "succeeded",
        fanout_landed: "2/2",
        outcome_grade: "verified",
      })
      expect(result.summaryTransfer.info.outcome).toBe("succeeded")
      // Only landed work distills: both records are in the project store.
      const memory = JSON.parse(fs.readFileSync(path.join(dir, ".grist", "memory.json"), "utf8")) as {
        records?: Array<{ outcome: string; sessionID?: string }>
      }
      const records = Array.isArray(memory) ? memory : (memory.records ?? [])
      expect(records.map((record) => record.outcome)).toEqual(["tests_passed", "tests_passed"])
    },
    60000,
  )

  test(
    "a subtask whose check fails holds on its branch while the verified one lands",
    async () => {
      const dir = gitRepo()
      const recorded: ActorSessionTransfer[] = []
      let sessions = 0
      let messages = 0
      const result = await withMemoryLocal(() =>
        executeFanoutRun({
          directory: dir,
          message: "Write both parts",
          subtasks: [
            { title: "Part A", message: "Create part-a.txt with the right answer", actor: "stub-good" },
            { title: "Part Bad", message: "Create the bad part", actor: "stub-bad" },
          ],
          host: host(dir, recorded),
          newFanoutID: () => "fan_test_000002",
          newSessionID: () => `ses_fan_${++sessions}`,
          newMessageID: () => `msg_fan_${++messages}`,
        }),
      )
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") return
      expect(result.status).toBe("partial")
      const [good, bad] = result.subtasks
      expect(good?.landed).toBe(true)
      expect(bad?.grade).toBe("failed")
      expect(bad?.landed).toBe(false)
      expect(bad?.heldReason).toContain("check")
      // The held work is not in the checkout; its branch is kept.
      expect(fs.existsSync(path.join(dir, "part-a.txt"))).toBe(true)
      expect(fs.existsSync(path.join(dir, "part-bad.txt"))).toBe(false)
      expect(branches(dir)).toEqual([bad?.branch])
      expect(result.summaryTransfer.info.outcome).toBe("failed")
      // The summary's grade is the landed work's grade, not the held
      // subtask's: the verified landing is the fan-out's outcome.
      expect(result.summaryTransfer.info.metadata).toMatchObject({ fanout_status: "partial", outcome_grade: "verified" })
      // The landed subtask's session records the settled grade; the
      // held subtask's session keeps its own failed run grade.
      expect(recorded.map((transfer) => transfer.info.metadata.outcome_grade)).toEqual(["verified", "failed"])
    },
    60000,
  )

  test(
    "a partitioned task lands combined: each worktree fails the check alone, together they pass",
    async () => {
      // The Mac click-test regression (2026-12-02): the check needs
      // BOTH parts, so per-worktree grading graded every subtask
      // failed and nothing could ever land. The combined result is
      // what decides now.
      const dir = gitRepo({
        verify: [
          'const fs = require("fs")',
          'const need = ["part-a.txt", "part-b.txt"]',
          'process.exit(need.every((name) => fs.existsSync(name) && fs.readFileSync(name, "utf8").includes("right")) ? 0 : 1)',
          "",
        ].join("\n"),
      })
      const recorded: ActorSessionTransfer[] = []
      let sessions = 0
      let messages = 0
      const result = await withMemoryLocal(() =>
        executeFanoutRun({
          directory: dir,
          message: "Write both parts",
          subtasks: [
            { title: "Part A", message: "Create part-a.txt with the right answer", actor: "stub-good" },
            { title: "Part B", message: "Create part-b.txt with the right answer", actor: "stub-good" },
          ],
          host: host(dir, recorded),
          newFanoutID: () => "fan_test_000005",
          newSessionID: () => `ses_fan_${++sessions}`,
          newMessageID: () => `msg_fan_${++messages}`,
        }),
      )
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") return
      expect(result.status).toBe("succeeded")
      // The combined grade replaces the per-worktree failures.
      expect(result.subtasks.map((subtask) => subtask.grade)).toEqual(["verified", "verified"])
      // And the recorded sessions carry the settled grade too: each
      // worktree graded failed alone, so a session recorded at run
      // time would read "failed" forever on work that landed
      // verified (the app showed exactly that, 2026-12-03).
      expect(recorded.map((transfer) => transfer.info.metadata.outcome_grade)).toEqual(["verified", "verified"])
      expect(result.subtasks.every((subtask) => subtask.landed)).toBe(true)
      expect(fs.readFileSync(path.join(dir, "part-a.txt"), "utf8")).toContain("right")
      expect(fs.readFileSync(path.join(dir, "part-b.txt"), "utf8")).toContain("right")
      expect(branches(dir)).toEqual([])
      expect(result.summaryTransfer.info.metadata).toMatchObject({ fanout_status: "succeeded", fanout_landed: "2/2" })
      // The per-worktree check_failed records the spine captured
      // must NOT distill into the project store: the combined
      // verdict superseded them, and the work landed. (The store
      // file may not exist at all — nothing else was remembered.)
      const memoryPath = path.join(dir, ".grist", "memory.json")
      const memory = fs.existsSync(memoryPath)
        ? (JSON.parse(fs.readFileSync(memoryPath, "utf8")) as { records?: Array<{ outcome: string }> })
        : undefined
      const records = memory === undefined ? [] : Array.isArray(memory) ? memory : (memory.records ?? [])
      expect(records.map((record) => record.outcome)).not.toContain("check_failed")
    },
    60000,
  )

  test(
    "a poisoned tail rolls back: the passing prefix lands, the subtask that breaks the combined check holds",
    async () => {
      // Each part alone satisfies the check (right content, within
      // the size budget); both together blow the budget, so the
      // combination fails even though each subtask verified alone.
      const dir = gitRepo({
        verify: [
          'const fs = require("fs")',
          'const parts = fs.readdirSync(".").filter((name) => /^part-.*\\.txt$/.test(name))',
          'const total = parts.reduce((sum, name) => sum + fs.readFileSync(name, "utf8").length, 0)',
          'process.exit(parts.every((name) => fs.readFileSync(name, "utf8").includes("right")) && total <= 20 ? 0 : 1)',
          "",
        ].join("\n"),
      })
      const recorded: ActorSessionTransfer[] = []
      let sessions = 0
      let messages = 0
      const result = await withMemoryLocal(() =>
        executeFanoutRun({
          directory: dir,
          message: "Write both parts",
          subtasks: [
            { title: "Part A", message: "Create part-a.txt with the right answer", actor: "stub-good" },
            { title: "Part B", message: "Create part-b.txt with the right answer", actor: "stub-good" },
          ],
          host: host(dir, recorded),
          newFanoutID: () => "fan_test_000006",
          newSessionID: () => `ses_fan_${++sessions}`,
          newMessageID: () => `msg_fan_${++messages}`,
        }),
      )
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") return
      expect(result.status).toBe("partial")
      const [first, second] = result.subtasks
      expect(first?.landed).toBe(true)
      expect(first?.grade).toBe("verified")
      expect(second?.landed).toBe(false)
      // The per-run grade stays on the outcome; the rollback reason
      // is what kept it out of the checkout.
      expect(second?.grade).toBe("verified")
      expect(second?.heldReason).toContain("rolled back")
      // Both sessions record "verified": the landed one by the
      // settle, the held one because its own run genuinely verified
      // alone — holding is a landing decision, not a run failure.
      expect(recorded.map((transfer) => transfer.info.metadata.outcome_grade)).toEqual(["verified", "verified"])
      expect(fs.existsSync(path.join(dir, "part-a.txt"))).toBe(true)
      expect(fs.existsSync(path.join(dir, "part-b.txt"))).toBe(false)
      expect(branches(dir)).toEqual([second?.branch])
    },
    60000,
  )

  test(
    "when no prefix passes the combined check, nothing lands and every subtask holds",
    async () => {
      const dir = gitRepo()
      const recorded: ActorSessionTransfer[] = []
      let sessions = 0
      let messages = 0
      const result = await withMemoryLocal(() =>
        executeFanoutRun({
          directory: dir,
          message: "Write both parts",
          subtasks: [
            { title: "Part A", message: "Create part-a.txt with an answer", actor: "stub-named-bad" },
            { title: "Part B", message: "Create part-b.txt with an answer", actor: "stub-named-bad" },
          ],
          host: host(dir, recorded),
          newFanoutID: () => "fan_test_000007",
          newSessionID: () => `ses_fan_${++sessions}`,
          newMessageID: () => `msg_fan_${++messages}`,
        }),
      )
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") return
      expect(result.status).toBe("failed")
      expect(result.subtasks.every((subtask) => !subtask.landed)).toBe(true)
      expect(result.subtasks.every((subtask) => subtask.heldReason?.includes("rolled back"))).toBe(true)
      expect(fs.existsSync(path.join(dir, "part-a.txt"))).toBe(false)
      expect(fs.existsSync(path.join(dir, "part-b.txt"))).toBe(false)
      expect(branches(dir)).toEqual(result.subtasks.map((subtask) => subtask.branch))
      expect(result.summaryTransfer.info.outcome).toBe("failed")
      expect(result.summaryTransfer.info.metadata).toMatchObject({ fanout_status: "failed", outcome_grade: "failed" })
    },
    60000,
  )

  test(
    "with no detectable check, merged subtasks land attested",
    async () => {
      const dir = gitRepo({ testScript: false })
      const recorded: ActorSessionTransfer[] = []
      let sessions = 0
      let messages = 0
      const result = await withMemoryLocal(() =>
        executeFanoutRun({
          directory: dir,
          message: "Write both parts",
          subtasks: [
            { title: "Part A", message: "Create part-a.txt with the right answer", actor: "stub-good" },
            { title: "Part B", message: "Create part-b.txt with the right answer", actor: "stub-good" },
          ],
          host: host(dir, recorded),
          newFanoutID: () => "fan_test_000008",
          newSessionID: () => `ses_fan_${++sessions}`,
          newMessageID: () => `msg_fan_${++messages}`,
        }),
      )
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") return
      expect(result.status).toBe("succeeded")
      expect(result.subtasks.map((subtask) => subtask.grade)).toEqual(["attested", "attested"])
      expect(result.subtasks.every((subtask) => subtask.landed)).toBe(true)
      expect(fs.existsSync(path.join(dir, "part-a.txt"))).toBe(true)
      expect(fs.existsSync(path.join(dir, "part-b.txt"))).toBe(true)
      expect(branches(dir)).toEqual([])
      expect(result.summaryTransfer.info.metadata).toMatchObject({ fanout_status: "succeeded", outcome_grade: "attested" })
    },
    60000,
  )

  test(
    "a subtask whose branch conflicts with an earlier merge holds while the first lands",
    async () => {
      const dir = gitRepo()
      const recorded: ActorSessionTransfer[] = []
      let sessions = 0
      let messages = 0
      const result = await withMemoryLocal(() =>
        executeFanoutRun({
          directory: dir,
          message: "Rewrite the readme twice",
          subtasks: [
            { title: "Readme alpha", message: "Set the README to content-alpha", actor: "stub-readme" },
            { title: "Readme beta", message: "Set the README to content-beta", actor: "stub-readme" },
          ],
          host: host(dir, recorded),
          newFanoutID: () => "fan_test_000009",
          newSessionID: () => `ses_fan_${++sessions}`,
          newMessageID: () => `msg_fan_${++messages}`,
        }),
      )
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") return
      expect(result.status).toBe("partial")
      const [alpha, beta] = result.subtasks
      expect(alpha?.landed).toBe(true)
      expect(beta?.landed).toBe(false)
      expect(beta?.heldReason).toContain("conflicts")
      expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toContain("content: alpha")
      expect(branches(dir)).toEqual([beta?.branch])
    },
    60000,
  )

  test("a dirty working tree and a single subtask refuse before anything runs", async () => {
    const dir = gitRepo()
    fs.writeFileSync(path.join(dir, "README.md"), "fixture\nuncommitted work\n")
    const dirty = await executeFanoutRun({
      directory: dir,
      message: "Write both parts",
      subtasks: [
        { title: "Part A", message: "Create part-a.txt", actor: "stub-good" },
        { title: "Part B", message: "Create part-b.txt", actor: "stub-good" },
      ],
      host: host(dir, []),
      newFanoutID: () => "fan_test_000003",
      newSessionID: () => "ses_unused",
      newMessageID: () => "msg_unused",
    })
    expect(dirty.kind).toBe("error")
    if (dirty.kind === "error") expect(dirty.message).toContain("working tree must be clean")

    const clean = gitRepo()
    const single = await executeFanoutRun({
      directory: clean,
      message: "One part only",
      subtasks: [{ title: "Part A", message: "Create part-a.txt", actor: "stub-good" }],
      host: host(clean, []),
      newFanoutID: () => "fan_test_000004",
      newSessionID: () => "ses_unused",
      newMessageID: () => "msg_unused",
    })
    expect(single.kind).toBe("error")
    if (single.kind === "error") expect(single.message).toContain("at least two subtasks")
  })
})

describe("parseFanoutProposal", () => {
  test("reads a fenced split and refuses malformed ones", () => {
    const reply = [
      "Here is the split:",
      "```json",
      JSON.stringify({
        subtasks: [
          { title: "API", message: "Build the API", actor: "codex" },
          { title: "UI", message: "Build the UI", actor: "cursor" },
        ],
      }),
      "```",
    ].join("\n")
    expect(parseFanoutProposal(reply)).toEqual([
      { title: "API", message: "Build the API", actor: "codex" },
      { title: "UI", message: "Build the UI", actor: "cursor" },
    ])
    expect(parseFanoutProposal("no json here")).toBeUndefined()
    expect(parseFanoutProposal(JSON.stringify({ subtasks: [{ title: "A", message: "B", actor: "codex" }] }))).toBeUndefined()
  })

  test("reads a split wrapped in prose or sitting behind another fenced block", () => {
    const split = {
      subtasks: [
        { title: "API", message: "Build the API", actor: "codex" },
        { title: "UI", message: "Build the UI", actor: "cursor" },
      ],
    }
    // Bare JSON between prose paragraphs (the live 2026-12-02 failure shape).
    const prose = ["Sure, here is how I would split it:", JSON.stringify(split), "Let me know if that works."].join("\n\n")
    expect(parseFanoutProposal(prose)).toEqual(split.subtasks)
    // A fenced code block first, the split's fenced block second.
    const twoBlocks = ["```ts", "const x = 1", "```", "```json", JSON.stringify(split), "```"].join("\n")
    expect(parseFanoutProposal(twoBlocks)).toEqual(split.subtasks)
    // Wrong keys stay refused even when the JSON itself is clean.
    expect(
      parseFanoutProposal(JSON.stringify({ tasks: [{ name: "A", prompt: "B", agent: "codex" }, { name: "C", prompt: "D", agent: "codex" }] })),
    ).toBeUndefined()
  })

  test(
    "a stop interrupts in-flight subtasks and lands nothing",
    async () => {
      const dir = gitRepo()
      const recorded: ActorSessionTransfer[] = []
      let sessions = 0
      let messages = 0
      const controller = new AbortController()
      const pending = withMemoryLocal(() =>
        executeFanoutRun({
          directory: dir,
          message: "Write both parts",
          subtasks: [
            { title: "Part A", message: "Create part-a.txt with the right answer", actor: "stub-good" },
            { title: "Part Slow", message: "Create part-slow.txt with the right answer", actor: "stub-slow" },
          ],
          host: host(dir, recorded),
          newFanoutID: () => "fan_test_stop01",
          newSessionID: () => `ses_fan_${++sessions}`,
          newMessageID: () => `msg_fan_${++messages}`,
          signal: controller.signal,
        }),
      )
      // The good stub settles in well under a second; the slow one is
      // still waiting out its 30s delay when the stop lands.
      setTimeout(() => controller.abort(), 1500)
      const result = await pending
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") return
      expect(result.status).toBe("interrupted")
      expect(result.subtasks.every((subtask) => !subtask.landed)).toBe(true)
      const slow = result.subtasks[1]!
      expect(slow.status).toBe("interrupted")
      const fast = result.subtasks[0]!
      expect(fast.heldReason).toContain("stopped")
      // Nothing reached the project checkout, and both branches are
      // kept for review — stopping is a pause, not a rollback.
      expect(fs.existsSync(path.join(dir, "part-a.txt"))).toBe(false)
      expect(fs.existsSync(path.join(dir, "part-slow.txt"))).toBe(false)
      expect(branches(dir)).toHaveLength(2)
      expect(result.summaryTransfer.info.metadata?.fanout_status).toBe("interrupted")
      const summaryText = result.summaryTransfer.messages.find((message) => message.type === "assistant")?.content[0]
      expect(summaryText?.type === "text" ? summaryText.text : "").toContain("Fan-out stopped")
    },
    30_000,
  )
})

describe("draftFanoutProposal", () => {
  const split = {
    subtasks: [
      { title: "API", message: "Build the API", actor: "codex" },
      { title: "UI", message: "Build the UI", actor: "cursor" },
    ],
  }
  const reply = ["```json", JSON.stringify(split), "```"].join("\n")
  const actors = ["codex", "cursor"]

  // A drafting session scripted by reply: each call records the
  // prompt it was asked with and answers with the next reply.
  const scripted = (replies: string[]) => {
    const prompts: string[] = []
    const draft = async (prompt: string) => {
      prompts.push(prompt)
      return replies[prompts.length - 1] ?? ""
    }
    return { draft, prompts }
  }

  test("returns the first reply's split without a repair ask", async () => {
    const { draft, prompts } = scripted([reply])
    const drafted = await draftFanoutProposal(draft, "Split the work", actors)
    expect(drafted.subtasks).toEqual(split.subtasks)
    expect(prompts).toHaveLength(1)
  })

  test("repairs once when the first reply cannot be read", async () => {
    const { draft, prompts } = scripted(["no json here", reply])
    const drafted = await draftFanoutProposal(draft, "Split the work", actors)
    expect(drafted.subtasks).toEqual(split.subtasks)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain("could not be read as a task split")
  })

  test("retries the whole step once when both replies come back empty", async () => {
    const { draft, prompts } = scripted(["", "", reply])
    const drafted = await draftFanoutProposal(draft, "Split the work", actors)
    expect(drafted.subtasks).toEqual(split.subtasks)
    expect(prompts).toHaveLength(3)
    // The retry asks the same first question again, word for word.
    expect(prompts[2]).toBe(prompts[0])
  })

  test("stops after the one retry and hands back the final attempt's replies", async () => {
    const { draft, prompts } = scripted(["", "first garbage", "", "final garbage"])
    const drafted = await draftFanoutProposal(draft, "Split the work", actors)
    expect(drafted.subtasks).toBeUndefined()
    expect(prompts).toHaveLength(4)
    expect(drafted.firstText).toBe("")
    expect(drafted.repairText).toBe("final garbage")
  })
})
