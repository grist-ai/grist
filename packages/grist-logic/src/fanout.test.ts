import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ActorSessionTransfer } from "./actor-run"
import { executeFanoutRun, parseFanoutProposal, type FanoutHost } from "./fanout"

/**
 * S-FAN2 — Split fan-out against real git repositories with stub
 * ACP actors: parallel worktree execution, per-subtask grading by
 * re-running the repo's check, ordered merge-back of the verified,
 * and branch retention for the held.
 *
 * The fixture's check passes when every part-*.txt file present
 * contains "right". The good stub writes the part file its prompt
 * names with the right content; the bad stub writes a wrong one, so
 * its check fails and Grist's re-run grades it failed.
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

function gitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-fanout-"))
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" })
  git(["init", "-q"])
  git(["config", "user.email", "test@example.com"])
  git(["config", "user.name", "Test"])
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fixture", scripts: { test: "node verify.js" } }, null, 2),
  )
  fs.writeFileSync(
    path.join(dir, "verify.js"),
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
      expect(result.summaryTransfer.info.metadata).toMatchObject({ fanout_status: "succeeded", fanout_landed: "2/2" })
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
})
