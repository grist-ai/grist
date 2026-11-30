import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AgentAdapter } from "@grist-ai/logic"
import { actorRunner, resolveActor } from "./actor"

const STUB = "/tmp/fake-claude"

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grist-actor-test-"))
}

function writeDefinition(dir: string, name: string, content: string, global = false) {
  const root = path.join(dir, ".grist", global ? "team-global" : "team", "agent_definition")
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, `${name}.md`), content)
}

const ACTOR_FILE = [
  "---",
  "description: Claude via subscription",
  "mode: subagent",
  "adapter_tier: local_cli",
  "adapter_driver: claude_code",
  `adapter_command: ${STUB}`,
  "adapter_cost_class: subscription_sunk",
  "adapter_capabilities: [code.edit, code.review]",
  "---",
  "You are a careful coding agent.",
].join("\n")

describe("resolveActor", () => {
  test("resolves a materialized registration with its adapter and prompt body", async () => {
    const dir = tempDir()
    writeDefinition(dir, "claude-coder", ACTOR_FILE)
    const resolved = await resolveActor(dir, "claude-coder")
    expect(resolved?.adapter.driver).toBe("claude_code")
    expect(resolved?.adapter.command).toBe(STUB)
    expect(resolved?.adapter.capabilities).toEqual(["code.edit", "code.review"])
    expect(resolved?.prompt).toBe("You are a careful coding agent.")
  })

  test("a same-named native definition is not an actor, and an unknown name resolves to nothing", async () => {
    const dir = tempDir()
    writeDefinition(dir, "plain-agent", ["---", "mode: subagent", "---", "Native prompt."].join("\n"))
    expect(await resolveActor(dir, "plain-agent")).toBeUndefined()
    expect(await resolveActor(dir, "never-registered")).toBeUndefined()
  })

  test("the team-global mirror is the fallback when the repo container has no registration", async () => {
    const dir = tempDir()
    writeDefinition(dir, "global-claude", ACTOR_FILE, true)
    const resolved = await resolveActor(dir, "global-claude")
    expect(resolved?.adapter.driver).toBe("claude_code")
  })
})

describe("actorRunner", () => {
  function stubDir(files: Record<string, string>): string {
    const dir = tempDir()
    for (const [name, body] of Object.entries(files)) {
      const file = path.join(dir, name)
      fs.writeFileSync(file, body)
      fs.chmodSync(file, 0o755)
    }
    return dir
  }

  const adapterFor = (driver: AgentAdapter["driver"], command: string): AgentAdapter => ({
    tier: "local_cli",
    driver,
    command,
    cost_class: "subscription_sunk",
    capabilities: ["code.edit"],
  })

  test("dispatches a codex registration to the codex runner", async () => {
    const stream = [
      JSON.stringify({ type: "thread.started", thread_id: "thr_cli" }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "done from codex" },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 40, reasoning_output_tokens: 5 },
      }),
    ].join("\n")
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${stream}\nEOF\n` })
    const adapter = adapterFor("codex", path.join(dir, "stub"))
    const runner = actorRunner(adapter)
    expect(runner).toBeDefined()
    const run = await runner!({ adapter, prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "done from codex",
      externalSessionID: "thr_cli",
      inputTokens: 300,
      outputTokens: 40,
    })
  })

  test("dispatches a claude_code registration to the claude runner", async () => {
    const result = JSON.stringify({
      type: "result",
      result: "done from claude",
      is_error: false,
      session_id: "sess_cli",
    })
    const dir = stubDir({ stub: `#!/bin/sh\necho '${result}'\n` })
    const adapter = adapterFor("claude_code", path.join(dir, "stub"))
    const runner = actorRunner(adapter)
    expect(runner).toBeDefined()
    const run = await runner!({ adapter, prompt: "fix", directory: dir })
    expect(run.status).toBe("succeeded")
    expect(run.text).toBe("done from claude")
    expect(run.externalSessionID).toBe("sess_cli")
  })

  test("dispatches an opencode registration to the opencode runner", async () => {
    const stream = [
      JSON.stringify({ type: "text", timestamp: 1, sessionID: "ses_cli", part: { type: "text", text: "done from opencode" } }),
      JSON.stringify({
        type: "step_finish",
        timestamp: 2,
        sessionID: "ses_cli",
        part: { type: "step-finish", reason: "stop", tokens: { input: 10, output: 4 }, cost: 0.5 },
      }),
    ].join("\n")
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${stream}\nEOF\n` })
    const adapter = adapterFor("opencode", path.join(dir, "stub"))
    const runner = actorRunner(adapter)
    expect(runner).toBeDefined()
    const run = await runner!({ adapter, prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "done from opencode",
      externalSessionID: "ses_cli",
      costUSD: 0.5,
      inputTokens: 10,
      outputTokens: 4,
    })
  })

  test("dispatches a hermes registration to the hermes runner", async () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "hermes_cli", timestamp: 1 }),
      JSON.stringify({
        type: "result",
        session_id: "hermes_cli",
        exit_code: 0,
        text: "done from hermes",
        tokens: { input: 20, output: 6, total: 26 },
        timestamp: 2,
      }),
    ].join("\n")
    const dir = stubDir({ stub: `#!/bin/sh\ncat <<'EOF'\n${stream}\nEOF\n` })
    const adapter = adapterFor("hermes", path.join(dir, "stub"))
    const runner = actorRunner(adapter)
    expect(runner).toBeDefined()
    const run = await runner!({ adapter, prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "done from hermes",
      externalSessionID: "hermes_cli",
      inputTokens: 20,
      outputTokens: 6,
    })
  })

  test("dispatches an openclaw registration to the openclaw runner", async () => {
    const envelope = JSON.stringify({
      ok: true,
      status: "ok",
      final: "done from openclaw",
      payloads: [{ text: "done from openclaw" }],
      usage: { input: 30, output: 8 },
      sessionId: "claw_cli",
    })
    const dir = stubDir({ stub: `#!/bin/sh\necho '${envelope}'\n` })
    const adapter = adapterFor("openclaw", path.join(dir, "stub"))
    const runner = actorRunner(adapter)
    expect(runner).toBeDefined()
    const run = await runner!({ adapter, prompt: "fix", directory: dir })
    expect(run).toEqual({
      status: "succeeded",
      text: "done from openclaw",
      externalSessionID: "claw_cli",
      inputTokens: 30,
      outputTokens: 8,
    })
  })

  test("admitted drivers without a runner return undefined", () => {
    expect(actorRunner(adapterFor("grist_native", "grist"))).toBeUndefined()
    expect(actorRunner(adapterFor("cursor", "cursor"))).toBeUndefined()
    expect(actorRunner(adapterFor("custom", "whatever"))).toBeUndefined()
  })
})
