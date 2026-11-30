import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  ACTOR_CLIS,
  agentAdapterFromFrontmatter,
  agentAdapterValid,
  detectActorClis,
  parseAgentAdapter,
  parseClaudeResult,
  parseCodexEvents,
  runClaudeActor,
  runCodexActor,
  type AgentAdapter,
} from "./actors.js"

const VALID: AgentAdapter = {
  tier: "local_cli",
  driver: "claude_code",
  cost_class: "subscription_sunk",
  capabilities: ["code.edit", "code.review"],
}

function stubDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-actors-"))
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name)
    fs.writeFileSync(file, body)
    fs.chmodSync(file, 0o755)
  }
  return dir
}

describe("parseAgentAdapter (UNI spec §4.2)", () => {
  test("accepts a valid adapter, trims the command, and ignores unknown keys", () => {
    expect(parseAgentAdapter(VALID)).toEqual(VALID)
    expect(parseAgentAdapter({ ...VALID, command: "  claude  ", future_field: true })).toEqual({
      ...VALID,
      command: "claude",
    })
    expect(agentAdapterValid(VALID)).toBe(true)
    expect(agentAdapterValid({ tier: "mcp", driver: "custom", cost_class: "local_free", capabilities: ["chat"] })).toBe(
      true,
    )
  })

  test("rejects non-objects and out-of-list tier, driver, and cost class", () => {
    expect(parseAgentAdapter(undefined)).toBeUndefined()
    expect(parseAgentAdapter(null)).toBeUndefined()
    expect(parseAgentAdapter("claude_code")).toBeUndefined()
    expect(parseAgentAdapter([VALID])).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, tier: "hosted" })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, driver: "devin" })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, cost_class: "free" })).toBeUndefined()
    expect(parseAgentAdapter({ driver: "claude_code", cost_class: "subscription_sunk", capabilities: ["chat"] })).toBeUndefined()
  })

  test("rejects a bad command: empty, over-long, or carrying control characters", () => {
    expect(parseAgentAdapter({ ...VALID, command: "   " })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, command: "x".repeat(257) })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, command: "claude\n--evil" })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, command: 42 })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, command: "x".repeat(256) })).toBeDefined()
  })

  test("rejects bad capabilities: missing, empty, oversized, malformed, or duplicated", () => {
    const { capabilities: _dropped, ...noCaps } = VALID
    expect(parseAgentAdapter(noCaps)).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, capabilities: [] })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, capabilities: Array.from({ length: 33 }, (_, i) => `cap${i}`) })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, capabilities: ["Code.edit"] })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, capabilities: ["1code"] })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, capabilities: ["has space"] })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, capabilities: [`a${"b".repeat(64)}`] })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, capabilities: ["code.edit", "code.edit"] })).toBeUndefined()
    expect(parseAgentAdapter({ ...VALID, capabilities: ["code.edit", 7] })).toBeUndefined()
    expect(agentAdapterValid({ ...VALID, capabilities: "code.edit" })).toBe(false)
  })
})

describe("detectActorClis", () => {
  test("ACTOR_CLIS names the Tier 1 commands", () => {
    expect(ACTOR_CLIS).toEqual([
      { driver: "claude_code", command: "claude" },
      { driver: "codex", command: "codex" },
      { driver: "opencode", command: "opencode" },
      { driver: "hermes", command: "hermes" },
      { driver: "openclaw", command: "openclaw" },
      { driver: "cursor", command: "cursor" },
      { driver: "grok_build", command: "grok" },
    ])
  })

  test("finds a real stub executable, probes its version, and never checks login", () => {
    const dir = stubDir({
      claude: '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.0 (Claude Code)"; fi\n',
    })
    const detections = detectActorClis(dir)
    const claude = detections.find((entry) => entry.driver === "claude_code")
    expect(claude).toEqual({
      driver: "claude_code",
      command: "claude",
      installed: true,
      version: "2.1.0 (Claude Code)",
      login: "not_checked",
    })
    const codex = detections.find((entry) => entry.driver === "codex")
    expect(codex?.installed).toBe(false)
    expect(codex?.version).toBeUndefined()
    expect(detections.every((entry) => entry.login === "not_checked")).toBe(true)
  })

  test("a stub whose version probe fails is still installed, with no version", () => {
    const dir = stubDir({ codex: "#!/bin/sh\nexit 1\n" })
    const codex = detectActorClis(dir).find((entry) => entry.driver === "codex")
    expect(codex?.installed).toBe(true)
    expect(codex?.version).toBeUndefined()
  })
})

describe("parseClaudeResult", () => {
  test("parses the structured result shape", () => {
    const stdout = JSON.stringify({
      type: "result",
      result: "done",
      is_error: false,
      session_id: "sess_1",
      total_cost_usd: 0.42,
      usage: { input_tokens: 100, output_tokens: 25 },
    })
    expect(parseClaudeResult(stdout)).toEqual({
      text: "done",
      externalSessionID: "sess_1",
      isError: false,
      costUSD: 0.42,
      inputTokens: 100,
      outputTokens: 25,
    })
  })

  test("falls back to plain text for anything that is not that shape", () => {
    expect(parseClaudeResult("  plain answer\n")).toEqual({ text: "plain answer", isError: false })
    expect(parseClaudeResult('{"type":"system","result":"x"}')).toEqual({
      text: '{"type":"system","result":"x"}',
      isError: false,
    })
    expect(parseClaudeResult('{"type":"result","result":42}')).toEqual({
      text: '{"type":"result","result":42}',
      isError: false,
    })
  })
})

describe("runClaudeActor", () => {
  const adapterFor = (command: string): AgentAdapter => ({ ...VALID, command })

  test("a stub printing a recorded result succeeds with its parsed fields", async () => {
    const result = JSON.stringify({
      type: "result",
      result: "fixed it",
      is_error: false,
      session_id: "sess_9",
      total_cost_usd: 0.1,
      usage: { input_tokens: 10, output_tokens: 5 },
    })
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${result}\nEOF\n` })
    const run = await runClaudeActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "fixed it",
      externalSessionID: "sess_9",
      costUSD: 0.1,
      inputTokens: 10,
      outputTokens: 5,
    })
  })

  test("a stub exiting non-zero fails", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\necho broke >&2\nexit 3\n" })
    const run = await runClaudeActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.text).toContain("broke")
  })

  test("an error result from the CLI fails even at exit zero", async () => {
    const result = JSON.stringify({ type: "result", result: "could not", is_error: true, session_id: "sess_e" })
    const dir = stubDir({ stub: `#!/bin/sh\necho '${result}'\n` })
    const run = await runClaudeActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.text).toBe("could not")
  })

  test("a nonexistent command is unavailable and names the command", async () => {
    const missing = path.join(os.tmpdir(), "grist-actors-no-such-binary")
    const run = await runClaudeActor({ adapter: adapterFor(missing), prompt: "fix", directory: os.tmpdir() })
    expect(run.status).toBe("unavailable")
    expect(run.error).toContain(missing)
  })

  test("aborting mid-run interrupts the child", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\nexec sleep 5\n" })
    const controller = new AbortController()
    const pending = runClaudeActor({
      adapter: adapterFor(path.join(dir, "stub")),
      prompt: "fix",
      directory: dir,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    const run = await pending
    expect(run.status).toBe("interrupted")
  })
})

const CODEX_SUCCESS_STREAM = [
  JSON.stringify({ type: "thread.started", thread_id: "thr_123" }),
  JSON.stringify({ type: "turn.started" }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text: "Working on it." },
  }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "item_2", type: "command_execution", command: "ls", status: "completed" },
  }),
  JSON.stringify({
    type: "item.completed",
    item: { id: "item_3", type: "agent_message", text: "All fixed." },
  }),
  JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 1200, cached_input_tokens: 900, output_tokens: 80, reasoning_output_tokens: 10 },
  }),
].join("\n")

const CODEX_ERROR_STREAM = [
  JSON.stringify({ type: "thread.started", thread_id: "thr_err" }),
  JSON.stringify({ type: "error", message: "stream disconnected" }),
  JSON.stringify({ type: "turn.failed", error: { message: "stream disconnected" } }),
].join("\n")

describe("handoff instructions (UNI spec §5.3)", () => {
  test("runClaudeActor delivers instructions through --append-system-prompt", async () => {
    const dir = stubDir({
      "claude-args": [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > args.txt',
        `printf '%s' '{"type":"result","result":"ok","is_error":false,"session_id":"s-args"}'`,
      ].join("\n"),
    })
    const run = await runClaudeActor({
      adapter: { tier: "local_cli", driver: "claude_code", cost_class: "subscription_sunk", capabilities: ["code.edit"], command: path.join(dir, "claude-args") },
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
    })
    expect(run.status).toBe("succeeded")
    const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8")
    expect(args).toContain("--append-system-prompt")
    expect(args).toContain("HANDOFF MARKER: do not retry the guess")
    expect(args).toContain("the ask")
  })

  test("runCodexActor delivers instructions through developer_instructions config", async () => {
    const dir = stubDir({
      "codex-args": [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > args.txt',
        `printf '%s\\n' '{"type":"thread.started","thread_id":"t-args"}' '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}' '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'`,
      ].join("\n"),
    })
    const run = await runCodexActor({
      adapter: { tier: "local_cli", driver: "codex", cost_class: "subscription_sunk", capabilities: ["code.edit"], command: path.join(dir, "codex-args") },
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
    })
    expect(run.status).toBe("succeeded")
    const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8")
    expect(args).toContain("developer_instructions=")
    expect(args).toContain("HANDOFF MARKER: do not retry the guess")
    expect(args).toContain("the ask")
  })
})

describe("parseCodexEvents", () => {
  test("folds a recorded success stream: thread id, last agent message, usage", () => {
    expect(parseCodexEvents(CODEX_SUCCESS_STREAM)).toEqual({
      text: "All fixed.",
      externalSessionID: "thr_123",
      isError: false,
      inputTokens: 1200,
      outputTokens: 80,
    })
  })

  test("an error stream reports the CLI's message", () => {
    expect(parseCodexEvents(CODEX_ERROR_STREAM)).toEqual({
      text: "",
      externalSessionID: "thr_err",
      isError: true,
      error: "stream disconnected",
    })
  })

  test("a turn that completes as failed carries its error on the completion", () => {
    const stream = [
      JSON.stringify({ type: "thread.started", thread_id: "thr_lim" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "partial answer" },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 20, reasoning_output_tokens: 0 },
        error: { message: "usage limit reached" },
      }),
    ].join("\n")
    expect(parseCodexEvents(stream)).toEqual({
      text: "partial answer",
      externalSessionID: "thr_lim",
      isError: true,
      error: "usage limit reached",
      inputTokens: 500,
      outputTokens: 20,
    })
  })

  test("unknown events and malformed lines are skipped, never thrown", () => {
    const stream = [
      "not json at all",
      JSON.stringify({ type: "item.started", item: { id: "item_0", type: "agent_message", text: "partial" } }),
      JSON.stringify({ type: "some.future.event", payload: { deep: true } }),
      JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "reasoning", text: "thinking" } }),
      '{"type":"item.completed","item":',
      JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "answer" } }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n")
    expect(parseCodexEvents(stream)).toEqual({ text: "answer", isError: false })
  })

  test("a stream with no thread.started simply has no external session id", () => {
    const stream = JSON.stringify({
      type: "item.completed",
      item: { id: "item_1", type: "agent_message", text: "orphan answer" },
    })
    const parsed = parseCodexEvents(stream)
    expect(parsed.text).toBe("orphan answer")
    expect(parsed.externalSessionID).toBeUndefined()
    expect(parsed.isError).toBe(false)
  })
})

describe("runCodexActor", () => {
  const adapterFor = (command: string): AgentAdapter => ({ ...VALID, driver: "codex", command })

  test("a stub printing a recorded stream succeeds with its parsed fields and no invented cost", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${CODEX_SUCCESS_STREAM}\nEOF\n` })
    const run = await runCodexActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "All fixed.",
      externalSessionID: "thr_123",
      inputTokens: 1200,
      outputTokens: 80,
    })
  })

  test("a stub printing an error stream and exiting non-zero fails with the CLI's message", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${CODEX_ERROR_STREAM}\nEOF\nexit 1\n` })
    const run = await runCodexActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.error).toBe("stream disconnected")
    expect(run.externalSessionID).toBe("thr_err")
  })

  test("an error event fails the run even at exit zero", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${CODEX_ERROR_STREAM}\nEOF\n` })
    const run = await runCodexActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.error).toBe("stream disconnected")
  })

  test("a stub exiting non-zero with only stderr fails with that text", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\necho broke >&2\nexit 3\n" })
    const run = await runCodexActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.text).toContain("broke")
  })

  test("a nonexistent command is unavailable and names the command", async () => {
    const missing = path.join(os.tmpdir(), "grist-actors-no-such-binary")
    const run = await runCodexActor({ adapter: adapterFor(missing), prompt: "fix", directory: os.tmpdir() })
    expect(run.status).toBe("unavailable")
    expect(run.error).toContain(missing)
  })

  test("aborting mid-run interrupts the child", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\nexec sleep 5\n" })
    const controller = new AbortController()
    const pending = runCodexActor({
      adapter: adapterFor(path.join(dir, "stub")),
      prompt: "fix",
      directory: dir,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    const run = await pending
    expect(run.status).toBe("interrupted")
  })
})

describe("agentAdapterFromFrontmatter", () => {
  test("assembles a valid adapter from the flat fields, flow list included", () => {
    expect(
      agentAdapterFromFrontmatter({
        adapter_tier: "local_cli",
        adapter_driver: "claude_code",
        adapter_cost_class: "metered_api",
        adapter_capabilities: "[code.edit, research]",
      }),
    ).toEqual({
      tier: "local_cli",
      driver: "claude_code",
      cost_class: "metered_api",
      capabilities: ["code.edit", "research"],
    })
  })

  test("no adapter fields means no adapter; a partial block is invalid, not half an adapter", () => {
    expect(agentAdapterFromFrontmatter({ description: "plain native definition" })).toBeUndefined()
    expect(agentAdapterFromFrontmatter({ adapter_driver: "claude_code" })).toBeUndefined()
    expect(
      agentAdapterFromFrontmatter({
        adapter_tier: "local_cli",
        adapter_driver: "claude_code",
        adapter_cost_class: "subscription_sunk",
        adapter_capabilities: "[]",
      }),
    ).toBeUndefined()
  })
})
