import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  ACTOR_CLIS,
  agentAdapterFromFrontmatter,
  agentAdapterValid,
  BUILTIN_ACTORS,
  builtinActorAdapter,
  builtinActorCommand,
  detectActorClis,
  installedBuiltinActors,
  parseAgentAdapter,
  parseClaudeResult,
  parseCodexEvents,
  parseCursorEvents,
  parseGrokResult,
  parseHermesEvents,
  parseOpenclawResult,
  parseOpencodeEvents,
  runClaudeActor,
  runCodexActor,
  runCursorActor,
  runGrokActor,
  runHermesActor,
  runOpenclawActor,
  runOpencodeActor,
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
    expect(
      agentAdapterValid({
        tier: "local_cli",
        driver: "acp",
        command: "my-agent --acp",
        cost_class: "subscription_sunk",
        capabilities: ["code.edit"],
      }),
    ).toBe(true)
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
      { driver: "cursor", command: "cursor-agent" },
      { driver: "grok_build", command: "grok" },
      { driver: "antigravity", command: "agy" },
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
    // `codex exec` defaults to a read-only sandbox; the driver must ask
    // for workspace write access or the actor can never apply a change.
    expect(args).toContain("workspace-write")
  })

  test("runCodexActor does not leave the child's stdin open", async () => {
    // A CLI that drains stdin before working (the real codex exec reads
    // a piped stdin to EOF) hangs forever if the driver spawns it with
    // the default piped stdin and never closes it. The stub drains
    // stdin first; the run only completes if stdin reaches EOF.
    const dir = stubDir({
      "codex-stdin": [
        "#!/bin/sh",
        "cat > /dev/null",
        `printf '%s\\n' '{"type":"thread.started","thread_id":"t-stdin"}' '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}' '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'`,
      ].join("\n"),
    })
    const run = await runCodexActor({
      adapter: { tier: "local_cli", driver: "codex", cost_class: "subscription_sunk", capabilities: ["code.edit"], command: path.join(dir, "codex-stdin") },
      prompt: "the ask",
      directory: dir,
    })
    expect(run.status).toBe("succeeded")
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

const OPENCODE_SUCCESS_STREAM = [
  JSON.stringify({ type: "step_start", timestamp: 1, sessionID: "ses_123", part: { type: "step-start" } }),
  JSON.stringify({ type: "text", timestamp: 2, sessionID: "ses_123", part: { type: "text", text: "Working on it." } }),
  JSON.stringify({
    type: "step_finish",
    timestamp: 3,
    sessionID: "ses_123",
    part: {
      type: "step-finish",
      reason: "tool-calls",
      tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } },
      cost: 0.25,
    },
  }),
  JSON.stringify({ type: "text", timestamp: 4, sessionID: "ses_123", part: { type: "text", text: "All fixed." } }),
  JSON.stringify({
    type: "step_finish",
    timestamp: 5,
    sessionID: "ses_123",
    part: {
      type: "step-finish",
      reason: "stop",
      tokens: { input: 50, output: 30, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0.5,
    },
  }),
].join("\n")

const OPENCODE_ERROR_STREAM = [
  JSON.stringify({ type: "step_start", timestamp: 1, sessionID: "ses_err", part: { type: "step-start" } }),
  JSON.stringify({
    type: "error",
    timestamp: 2,
    sessionID: "ses_err",
    error: { name: "APIError", data: { message: "rate limit exceeded", statusCode: 429 } },
  }),
].join("\n")

describe("parseOpencodeEvents", () => {
  test("folds a recorded success stream: session id, last text part, summed usage and cost", () => {
    expect(parseOpencodeEvents(OPENCODE_SUCCESS_STREAM)).toEqual({
      text: "All fixed.",
      externalSessionID: "ses_123",
      isError: false,
      costUSD: 0.75,
      inputTokens: 150,
      outputTokens: 50,
    })
  })

  test("an error event reports the CLI's message from error.data", () => {
    expect(parseOpencodeEvents(OPENCODE_ERROR_STREAM)).toEqual({
      text: "",
      externalSessionID: "ses_err",
      isError: true,
      error: "rate limit exceeded",
    })
  })

  test("unknown events and malformed lines are skipped, never thrown", () => {
    const stream = [
      "not json at all",
      JSON.stringify({ type: "tool_use", timestamp: 1, sessionID: "ses_x", part: { type: "tool", tool: "bash" } }),
      '{"type":"text","part":',
      JSON.stringify({ type: "text", timestamp: 2, sessionID: "ses_x", part: { type: "text", text: "answer" } }),
    ].join("\n")
    expect(parseOpencodeEvents(stream)).toEqual({ text: "answer", externalSessionID: "ses_x", isError: false })
  })
})

describe("runOpencodeActor", () => {
  const adapterFor = (command: string): AgentAdapter => ({ ...VALID, driver: "opencode", command })

  test("a stub printing a recorded stream succeeds with its parsed fields", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${OPENCODE_SUCCESS_STREAM}\nEOF\n` })
    const run = await runOpencodeActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "All fixed.",
      externalSessionID: "ses_123",
      costUSD: 0.75,
      inputTokens: 150,
      outputTokens: 50,
    })
  })

  test("an error stream fails with the CLI's message even at exit zero", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${OPENCODE_ERROR_STREAM}\nEOF\n` })
    const run = await runOpencodeActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.error).toBe("rate limit exceeded")
    expect(run.externalSessionID).toBe("ses_err")
  })

  test("a stub exiting non-zero with only stderr fails with that text", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\necho broke >&2\nexit 3\n" })
    const run = await runOpencodeActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.text).toContain("broke")
  })

  test("a nonexistent command is unavailable and names the command", async () => {
    const missing = path.join(os.tmpdir(), "grist-actors-no-such-binary")
    const run = await runOpencodeActor({ adapter: adapterFor(missing), prompt: "fix", directory: os.tmpdir() })
    expect(run.status).toBe("unavailable")
    expect(run.error).toContain(missing)
  })

  test("aborting mid-run interrupts the child", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\nexec sleep 5\n" })
    const controller = new AbortController()
    const pending = runOpencodeActor({
      adapter: adapterFor(path.join(dir, "stub")),
      prompt: "fix",
      directory: dir,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    const run = await pending
    expect(run.status).toBe("interrupted")
  })

  test("aborting settles promptly even when the child leaves a grandchild holding the pipe", async () => {
    // opencode's shape: the CLI spawns its own server child, which
    // inherits the CLI's stdout. Killing only the CLI leaves the
    // grandchild holding the pipe open, and a runner that settles on
    // stream close hangs — the run never lands after a stop.
    const dir = stubDir({ stub: "#!/bin/sh\nsleep 30 &\nwait\n" })
    const controller = new AbortController()
    const started = Date.now()
    const pending = runOpencodeActor({
      adapter: adapterFor(path.join(dir, "stub")),
      prompt: "fix",
      directory: dir,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    const run = await pending
    expect(run.status).toBe("interrupted")
    expect(Date.now() - started).toBeLessThan(15_000)
  }, 40_000)

  test("instructions ride the inline-config agent channel: --agent plus OPENCODE_CONFIG_CONTENT", async () => {
    const dir = stubDir({
      "opencode-args": [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > args.txt',
        'printf "%s" "$OPENCODE_CONFIG_CONTENT" > env.txt',
        `cat <<'EOF'\n${OPENCODE_SUCCESS_STREAM}\nEOF`,
      ].join("\n"),
    })
    const run = await runOpencodeActor({
      adapter: adapterFor(path.join(dir, "opencode-args")),
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
    })
    expect(run.status).toBe("succeeded")
    const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8")
    expect(args).toContain("--agent")
    expect(args).toContain("grist-handoff")
    expect(args).toContain("the ask")
    const config = JSON.parse(fs.readFileSync(path.join(dir, "env.txt"), "utf8")) as {
      agent: Record<string, { prompt?: string; mode?: string }>
    }
    expect(config.agent["grist-handoff"]?.mode).toBe("primary")
    expect(config.agent["grist-handoff"]?.prompt).toContain("HANDOFF MARKER: do not retry the guess")
  })

  test("the run is standalone: it never elects the background managed service", async () => {
    const dir = stubDir({
      "opencode-args": [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > args.txt',
        `cat <<'EOF'\n${OPENCODE_SUCCESS_STREAM}\nEOF`,
      ].join("\n"),
    })
    const run = await runOpencodeActor({
      adapter: adapterFor(path.join(dir, "opencode-args")),
      prompt: "the ask",
      directory: dir,
    })
    expect(run.status).toBe("succeeded")
    const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8")
    expect(args).toContain("--standalone")
    expect(args).toContain("the ask")
  })

  test("a user's own inline config content is merged, not replaced", async () => {
    const dir = stubDir({
      "opencode-args": [
        "#!/bin/sh",
        'printf "%s" "$OPENCODE_CONFIG_CONTENT" > env.txt',
        `cat <<'EOF'\n${OPENCODE_SUCCESS_STREAM}\nEOF`,
      ].join("\n"),
    })
    const previous = process.env.OPENCODE_CONFIG_CONTENT
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ agent: { mine: { prompt: "keep me" } }, theme: "keep" })
    try {
      const run = await runOpencodeActor({
        adapter: adapterFor(path.join(dir, "opencode-args")),
        prompt: "the ask",
        directory: dir,
        instructions: "HANDOFF MARKER",
      })
      expect(run.status).toBe("succeeded")
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
      else process.env.OPENCODE_CONFIG_CONTENT = previous
    }
    const config = JSON.parse(fs.readFileSync(path.join(dir, "env.txt"), "utf8")) as {
      agent: Record<string, { prompt?: string }>
      theme?: string
    }
    expect(config.theme).toBe("keep")
    expect(config.agent.mine?.prompt).toBe("keep me")
    expect(config.agent["grist-handoff"]?.prompt).toBe("HANDOFF MARKER")
  })
})

const HERMES_SUCCESS_STREAM = [
  JSON.stringify({ type: "system", subtype: "init", model: "gpt-x", session_id: "hermes_sess_1", timestamp: 1 }),
  JSON.stringify({ type: "text", text: "Working ", timestamp: 2 }),
  JSON.stringify({ type: "text", text: "on it.", timestamp: 3 }),
  JSON.stringify({ type: "tool_use", name: "terminal", timestamp: 4 }),
  JSON.stringify({
    type: "result",
    session_id: "hermes_sess_1",
    exit_code: 0,
    text: "All fixed.",
    tokens: { input: 900, output: 120, total: 1020, cache_read: 300, cache_write: 0 },
    duration_ms: 4200,
    timestamp: 5,
  }),
].join("\n")

const HERMES_ERROR_STREAM = [
  JSON.stringify({ type: "system", subtype: "init", model: "gpt-x", session_id: "hermes_sess_2", timestamp: 1 }),
  JSON.stringify({
    type: "result",
    session_id: "hermes_sess_2",
    exit_code: 1,
    text: "",
    error: "provider unavailable",
    tokens: { input: 10, output: 0, total: 10, cache_read: 0, cache_write: 0 },
    duration_ms: 900,
    timestamp: 2,
  }),
].join("\n")

describe("parseHermesEvents", () => {
  test("folds a recorded success stream: the terminal result record is authoritative", () => {
    expect(parseHermesEvents(HERMES_SUCCESS_STREAM)).toEqual({
      text: "All fixed.",
      externalSessionID: "hermes_sess_1",
      isError: false,
      inputTokens: 900,
      outputTokens: 120,
    })
  })

  test("a failed result record reports the CLI's error and keeps its tokens", () => {
    expect(parseHermesEvents(HERMES_ERROR_STREAM)).toEqual({
      text: "",
      externalSessionID: "hermes_sess_2",
      isError: true,
      error: "provider unavailable",
      inputTokens: 10,
      outputTokens: 0,
    })
  })

  test("an error carried as an object reports its message", () => {
    const stream = JSON.stringify({
      type: "result",
      session_id: "hermes_sess_3",
      exit_code: 1,
      text: "",
      error: { message: "usage limit reached for this account" },
    })
    expect(parseHermesEvents(stream).error).toBe("usage limit reached for this account")
    expect(parseHermesEvents(stream).isError).toBe(true)
  })

  test("without a terminal record the text deltas fold into the reply", () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "hermes_sess_4", timestamp: 1 }),
      "not json at all",
      JSON.stringify({ type: "text", text: "partial ", timestamp: 2 }),
      JSON.stringify({ type: "text", text: "answer", timestamp: 3 }),
    ].join("\n")
    expect(parseHermesEvents(stream)).toEqual({
      text: "partial answer",
      externalSessionID: "hermes_sess_4",
      isError: false,
    })
  })
})

describe("runHermesActor", () => {
  const adapterFor = (command: string): AgentAdapter => ({ ...VALID, driver: "hermes", command })

  test("a stub printing a recorded stream succeeds with its parsed fields and no invented cost", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${HERMES_SUCCESS_STREAM}\nEOF\n` })
    const run = await runHermesActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "All fixed.",
      externalSessionID: "hermes_sess_1",
      inputTokens: 900,
      outputTokens: 120,
    })
  })

  test("a failed result record fails the run with the CLI's message", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${HERMES_ERROR_STREAM}\nEOF\nexit 1\n` })
    const run = await runHermesActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.error).toBe("provider unavailable")
    expect(run.externalSessionID).toBe("hermes_sess_2")
  })

  test("a nonexistent command is unavailable and names the command", async () => {
    const missing = path.join(os.tmpdir(), "grist-actors-no-such-binary")
    const run = await runHermesActor({ adapter: adapterFor(missing), prompt: "fix", directory: os.tmpdir() })
    expect(run.status).toBe("unavailable")
    expect(run.error).toContain(missing)
  })

  test("aborting mid-run interrupts the child", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\nexec sleep 5\n" })
    const controller = new AbortController()
    const pending = runHermesActor({
      adapter: adapterFor(path.join(dir, "stub")),
      prompt: "fix",
      directory: dir,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    const run = await pending
    expect(run.status).toBe("interrupted")
  })

  test("instructions handed to the runner are prefixed to the query, never dropped", async () => {
    const dir = stubDir({
      "hermes-args": [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > args.txt',
        `cat <<'EOF'\n${HERMES_SUCCESS_STREAM}\nEOF`,
      ].join("\n"),
    })
    const run = await runHermesActor({
      adapter: adapterFor(path.join(dir, "hermes-args")),
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
    })
    expect(run.status).toBe("succeeded")
    const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8")
    expect(args).toContain("chat")
    expect(args).toContain("-q")
    expect(args).toContain("stream-json")
    expect(args).toContain("HANDOFF MARKER: do not retry the guess")
    expect(args).toContain("the ask")
  })
})

const OPENCLAW_OK_ENVELOPE = JSON.stringify({
  ok: true,
  status: "ok",
  final: "All fixed.",
  payloads: [{ text: "All fixed." }],
  usage: { input: 800, output: 90, cacheRead: 100, cacheWrite: 0, totalTokens: 990 },
  costUsd: 0.012,
  model: "gpt-x",
  provider: "openai",
  sessionId: "claw-sess-1",
})

const OPENCLAW_ERROR_ENVELOPE = JSON.stringify({
  ok: false,
  status: "error",
  final: "",
  payloads: [{ text: "boom", isError: true }],
  sessionId: "claw-sess-2",
  error: { message: "model blew up", kind: "agent_error" },
})

describe("parseOpenclawResult", () => {
  test("parses the exec envelope: final text, session id, usage and cost as reported", () => {
    expect(parseOpenclawResult(OPENCLAW_OK_ENVELOPE)).toEqual({
      text: "All fixed.",
      externalSessionID: "claw-sess-1",
      isError: false,
      costUSD: 0.012,
      inputTokens: 800,
      outputTokens: 90,
    })
  })

  test("an error envelope reports the CLI's message and no reply text", () => {
    expect(parseOpenclawResult(OPENCLAW_ERROR_ENVELOPE)).toEqual({
      text: "",
      externalSessionID: "claw-sess-2",
      isError: true,
      error: "model blew up",
    })
  })

  test("a timeout envelope is an error with the CLI's message", () => {
    const envelope = JSON.stringify({
      ok: false,
      status: "timeout",
      final: "",
      payloads: [],
      sessionId: "claw-sess-3",
      error: { message: "Agent run timed out", kind: "timeout" },
    })
    const parsed = parseOpenclawResult(envelope)
    expect(parsed.isError).toBe(true)
    expect(parsed.error).toBe("Agent run timed out")
  })

  test("without a final, payloads project the way the CLI itself projects them", () => {
    const envelope = JSON.stringify({
      ok: true,
      status: "ok",
      payloads: [
        { text: "thinking out loud", isReasoning: true },
        { text: "part one" },
        { text: "an aside", isCommentary: true },
        { text: "part two" },
      ],
      sessionId: "",
    })
    const parsed = parseOpenclawResult(envelope)
    expect(parsed.text).toBe("part one\npart two")
    expect(parsed.externalSessionID).toBeUndefined()
    expect(parsed.isError).toBe(false)
  })

  test("output that is not the envelope falls back to the plain text itself", () => {
    expect(parseOpenclawResult("  plain answer\n")).toEqual({ text: "plain answer", isError: false })
    expect(parseOpenclawResult('{"status":"ok"}')).toEqual({ text: '{"status":"ok"}', isError: false })
  })
})

describe("runOpenclawActor", () => {
  const adapterFor = (command: string): AgentAdapter => ({ ...VALID, driver: "openclaw", command })

  test("a stub printing a recorded envelope succeeds with its parsed fields", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\necho '${OPENCLAW_OK_ENVELOPE}'\n` })
    const run = await runOpenclawActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "All fixed.",
      externalSessionID: "claw-sess-1",
      costUSD: 0.012,
      inputTokens: 800,
      outputTokens: 90,
    })
  })

  test("an error envelope exiting non-zero fails with the CLI's message", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\necho '${OPENCLAW_ERROR_ENVELOPE}'\nexit 1\n` })
    const run = await runOpenclawActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.error).toBe("model blew up")
    expect(run.externalSessionID).toBe("claw-sess-2")
  })

  test("a nonexistent command is unavailable and names the command", async () => {
    const missing = path.join(os.tmpdir(), "grist-actors-no-such-binary")
    const run = await runOpenclawActor({ adapter: adapterFor(missing), prompt: "fix", directory: os.tmpdir() })
    expect(run.status).toBe("unavailable")
    expect(run.error).toContain(missing)
  })

  test("aborting mid-run interrupts the child", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\nexec sleep 5\n" })
    const controller = new AbortController()
    const pending = runOpenclawActor({
      adapter: adapterFor(path.join(dir, "stub")),
      prompt: "fix",
      directory: dir,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    const run = await pending
    expect(run.status).toBe("interrupted")
  })

  test("the invocation is the exec surface: agent exec with --cwd and --json", async () => {
    const dir = stubDir({
      "openclaw-args": [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > args.txt',
        `echo '${OPENCLAW_OK_ENVELOPE}'`,
      ].join("\n"),
    })
    const run = await runOpenclawActor({
      adapter: adapterFor(path.join(dir, "openclaw-args")),
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
    })
    expect(run.status).toBe("succeeded")
    const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8")
    expect(args).toContain("agent")
    expect(args).toContain("exec")
    expect(args).toContain("--cwd")
    expect(args).toContain(dir)
    expect(args).toContain("--json")
    expect(args).toContain("HANDOFF MARKER: do not retry the guess")
    expect(args).toContain("the ask")
  })
})

const CURSOR_SUCCESS_STREAM = [
  JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "cur_sess_1",
    cwd: "/repo",
    model: "auto",
    permissionMode: "default",
  }),
  JSON.stringify({
    type: "assistant",
    session_id: "cur_sess_1",
    message: { role: "assistant", content: [{ type: "text", text: "Working on it." }] },
  }),
  JSON.stringify({
    type: "tool_call",
    subtype: "started",
    session_id: "cur_sess_1",
    call_id: "call_1",
    tool_call: { writeToolCall: { args: { path: "a.txt" } } },
  }),
  JSON.stringify({
    type: "assistant",
    session_id: "cur_sess_1",
    message: { role: "assistant", content: [{ type: "text", text: "All fixed." }] },
  }),
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 3200,
    result: "All fixed.",
    session_id: "cur_sess_1",
    usage: { inputTokens: 1500, outputTokens: 120, cacheReadTokens: 900, cacheWriteTokens: 0 },
  }),
].join("\n")

const CURSOR_ERROR_STREAM = [
  JSON.stringify({ type: "system", subtype: "init", session_id: "cur_sess_2", permissionMode: "default" }),
  JSON.stringify({
    type: "result",
    subtype: "error",
    is_error: true,
    duration_ms: 800,
    result: "You've hit your usage limit. Set a spend limit to continue.",
    session_id: "cur_sess_2",
  }),
].join("\n")

describe("parseCursorEvents", () => {
  test("folds a recorded success stream: the result record is authoritative for text and usage", () => {
    expect(parseCursorEvents(CURSOR_SUCCESS_STREAM)).toEqual({
      text: "All fixed.",
      externalSessionID: "cur_sess_1",
      isError: false,
      inputTokens: 1500,
      outputTokens: 120,
    })
  })

  test("an error result reports failure and keeps its message as the text", () => {
    const parsed = parseCursorEvents(CURSOR_ERROR_STREAM)
    expect(parsed.isError).toBe(true)
    expect(parsed.text).toContain("usage limit")
    expect(parsed.externalSessionID).toBe("cur_sess_2")
  })

  test("without a result event the last assistant message is the reply", () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "cur_sess_3" }),
      "not json at all",
      JSON.stringify({
        type: "assistant",
        session_id: "cur_sess_3",
        message: { role: "assistant", content: [{ type: "text", text: "partial answer" }] },
      }),
      JSON.stringify({ type: "some.future.event", session_id: "cur_sess_3" }),
    ].join("\n")
    expect(parseCursorEvents(stream)).toEqual({
      text: "partial answer",
      externalSessionID: "cur_sess_3",
      isError: false,
    })
  })
})

describe("runCursorActor", () => {
  const adapterFor = (command: string): AgentAdapter => ({ ...VALID, driver: "cursor", command })

  test("a stub printing a recorded stream succeeds with its parsed fields and no invented cost", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${CURSOR_SUCCESS_STREAM}\nEOF\n` })
    const run = await runCursorActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "All fixed.",
      externalSessionID: "cur_sess_1",
      inputTokens: 1500,
      outputTokens: 120,
    })
  })

  test("an error result fails the run even at exit zero", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${CURSOR_ERROR_STREAM}\nEOF\n` })
    const run = await runCursorActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.error).toBe("cursor reported an error result")
    expect(run.externalSessionID).toBe("cur_sess_2")
  })

  test("a stream with no result event and a non-zero exit fails with stderr", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\necho 'workspace is not trusted' >&2\nexit 1\n" })
    const run = await runCursorActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.text).toContain("not trusted")
  })

  test("a nonexistent command is unavailable and names the command", async () => {
    const missing = path.join(os.tmpdir(), "grist-actors-no-such-binary")
    const run = await runCursorActor({ adapter: adapterFor(missing), prompt: "fix", directory: os.tmpdir() })
    expect(run.status).toBe("unavailable")
    expect(run.error).toContain(missing)
  })

  test("aborting mid-run interrupts the child", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\nexec sleep 5\n" })
    const controller = new AbortController()
    const pending = runCursorActor({
      adapter: adapterFor(path.join(dir, "stub")),
      prompt: "fix",
      directory: dir,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    const run = await pending
    expect(run.status).toBe("interrupted")
  })

  test("the invocation is print mode with the workspace pinned, and instructions are prefixed", async () => {
    const dir = stubDir({
      "cursor-args": [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > args.txt',
        `cat <<'EOF'\n${CURSOR_SUCCESS_STREAM}\nEOF`,
      ].join("\n"),
    })
    const run = await runCursorActor({
      adapter: adapterFor(path.join(dir, "cursor-args")),
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
    })
    expect(run.status).toBe("succeeded")
    const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8")
    expect(args).toContain("-p")
    expect(args).toContain("stream-json")
    expect(args).toContain("--workspace")
    expect(args).toContain(dir)
    expect(args).not.toContain("--force")
    expect(args).toContain("HANDOFF MARKER: do not retry the guess")
    expect(args).toContain("the ask")
  })
})

const GROK_SUCCESS_JSON = JSON.stringify({
  text: "All fixed.",
  stopReason: "end_turn",
  sessionId: "grok-sess-1",
  requestId: "req-1",
  num_turns: 3,
  usage: {
    input_tokens: 7210,
    cache_read_input_tokens: 41000,
    cache_creation_input_tokens: 0,
    output_tokens: 1893,
    reasoning_tokens: 412,
    total_tokens: 50103,
  },
  modelUsage: { "grok-test": { inputTokens: 7210, outputTokens: 1893, cacheReadInputTokens: 41000, modelCalls: 3, costUSD: 0.012 } },
  total_cost_usd: 0.012,
  total_cost_usd_ticks: 120000000,
})

const GROK_NO_COST_JSON = JSON.stringify({
  text: "Done, no cost stamped.",
  stopReason: "end_turn",
  sessionId: "grok-sess-2",
  requestId: "req-2",
  num_turns: 1,
  usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10, reasoning_tokens: 0, total_tokens: 110 },
})

describe("parseGrokResult", () => {
  test("parses the headless document: text, session id, usage, and cost as reported", () => {
    expect(parseGrokResult(GROK_SUCCESS_JSON)).toEqual({
      text: "All fixed.",
      externalSessionID: "grok-sess-1",
      isError: false,
      costUSD: 0.012,
      inputTokens: 7210,
      outputTokens: 1893,
    })
  })

  test("an unstamped cost stays absent, never zero", () => {
    const parsed = parseGrokResult(GROK_NO_COST_JSON)
    expect(parsed.costUSD).toBeUndefined()
    expect(parsed.inputTokens).toBe(100)
    expect(parsed.outputTokens).toBe(10)
    expect(parsed.isError).toBe(false)
  })

  test("an error object reports the CLI's message", () => {
    expect(parseGrokResult('{"type":"error","message":"Couldn\'t start session: not logged in"}')).toEqual({
      text: "",
      isError: true,
      error: "Couldn't start session: not logged in",
    })
  })

  test("a refusal stop reason is an error; other stop reasons are not", () => {
    const refusal = parseGrokResult(JSON.stringify({ text: "", stopReason: "refusal", sessionId: "grok-sess-3" }))
    expect(refusal.isError).toBe(true)
    expect(refusal.error).toContain("refusal")
    const maxTokens = parseGrokResult(JSON.stringify({ text: "partial", stopReason: "max_tokens", sessionId: "grok-sess-4" }))
    expect(maxTokens.isError).toBe(false)
    expect(maxTokens.text).toBe("partial")
  })

  test("output that is not the document falls back to the plain text itself", () => {
    expect(parseGrokResult("  plain answer\n")).toEqual({ text: "plain answer", isError: false })
  })
})

describe("runGrokActor", () => {
  const adapterFor = (command: string): AgentAdapter => ({ ...VALID, driver: "grok_build", command })

  test("a stub printing the recorded document succeeds with its parsed fields", async () => {
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${GROK_SUCCESS_JSON}\nEOF\n` })
    const run = await runGrokActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "All fixed.",
      externalSessionID: "grok-sess-1",
      costUSD: 0.012,
      inputTokens: 7210,
      outputTokens: 1893,
    })
  })

  test("an error document exiting non-zero fails with the CLI's message", async () => {
    const dir = stubDir({
      stub: [
        "#!/bin/sh",
        "cat <<'EOF'",
        '{"type":"error","message":"Couldn\'t start session: not logged in"}',
        "EOF",
        "exit 1",
      ].join("\n"),
    })
    const run = await runGrokActor({ adapter: adapterFor(path.join(dir, "stub")), prompt: "fix", directory: dir })
    expect(run.status).toBe("failed")
    expect(run.error).toBe("Couldn't start session: not logged in")
  })

  test("a nonexistent command is unavailable and names the command", async () => {
    const missing = path.join(os.tmpdir(), "grist-actors-no-such-binary")
    const run = await runGrokActor({ adapter: adapterFor(missing), prompt: "fix", directory: os.tmpdir() })
    expect(run.status).toBe("unavailable")
    expect(run.error).toContain(missing)
  })

  test("aborting mid-run interrupts the child", async () => {
    const dir = stubDir({ stub: "#!/bin/sh\nexec sleep 5\n" })
    const controller = new AbortController()
    const pending = runGrokActor({
      adapter: adapterFor(path.join(dir, "stub")),
      prompt: "fix",
      directory: dir,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    const run = await pending
    expect(run.status).toBe("interrupted")
  })

  test("instructions ride the --rules channel and auto-update is suppressed", async () => {
    const dir = stubDir({
      "grok-args": [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > args.txt',
        `cat <<'EOF'\n${GROK_SUCCESS_JSON}\nEOF`,
      ].join("\n"),
    })
    const run = await runGrokActor({
      adapter: adapterFor(path.join(dir, "grok-args")),
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
    })
    expect(run.status).toBe("succeeded")
    const args = fs.readFileSync(path.join(dir, "args.txt"), "utf8")
    expect(args).toContain("-p")
    expect(args).toContain("json")
    expect(args).toContain("--no-auto-update")
    expect(args).toContain("--rules")
    expect(args).toContain("HANDOFF MARKER: do not retry the guess")
    expect(args).toContain("the ask")
    expect(args).not.toContain("--always-approve")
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

describe("built-in actors", () => {
  test("the Tier 1 CLIs resolve by name with valid adapters", () => {
    expect(BUILTIN_ACTORS.map((actor) => actor.name)).toEqual([
      "claude",
      "codex",
      "opencode",
      "hermes",
      "openclaw",
      "cursor",
      "grok",
      "antigravity",
    ])
    for (const actor of BUILTIN_ACTORS) {
      expect(parseAgentAdapter(actor.adapter)).toEqual(actor.adapter)
      expect(actor.adapter.tier).toBe("local_cli")
      expect(actor.adapter.capabilities).toEqual(["code.edit"])
    }
    expect(builtinActorAdapter("codex")).toEqual({
      tier: "local_cli",
      driver: "codex",
      cost_class: "subscription_sunk",
      capabilities: ["code.edit"],
    })
    expect(builtinActorAdapter("opencode")?.cost_class).toBe("metered_api")
  })

  test("driver names and CLI names alias to the same built-in", () => {
    expect(builtinActorAdapter("claude_code")?.driver).toBe("claude_code")
    expect(builtinActorAdapter("claude")?.driver).toBe("claude_code")
    expect(builtinActorAdapter("grok_build")?.driver).toBe("grok_build")
    expect(builtinActorAdapter("agy")?.driver).toBe("antigravity")
    expect(builtinActorAdapter("devin")).toBeUndefined()
    expect(builtinActorAdapter("")).toBeUndefined()
  })

  test("the built-in command is the executable its runner spawns", () => {
    expect(builtinActorCommand("codex")).toBe("codex")
    expect(builtinActorCommand("cursor")).toBe("cursor-agent")
    expect(builtinActorCommand("antigravity")).toBe("agy")
    expect(builtinActorCommand("devin")).toBeUndefined()
  })

  test("installed built-ins follow detection: an empty PATH installs none", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "grist-builtin-empty-"))
    expect(installedBuiltinActors(empty)).toEqual([])
  })
})
