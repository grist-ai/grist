import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AgentAdapter } from "./actors.js"
import { commandArgv, runAcpActor, runAntigravityActor } from "./acp.js"
import { createFileStore } from "./memory/index.js"
import { captureActorOutcome, snapshotGitState } from "./handoff.js"

/**
 * A stub ACP agent: a real JSON-RPC peer over stdio speaking the
 * protocol shapes the spec and real agents use (initialize,
 * authenticate, session/new, session/prompt, session/update,
 * session/request_permission). Its behaviour is steered by
 * STUB_ACP_MODE and it records what Grist sent it into files in its
 * working directory, so tests assert the wire, not a mock of it.
 * Modes: basic (default), auth (session/new refuses with -32000
 * until authenticate), antigravity (advertises the oauth-personal
 * method and the systemPrompt append capability), error (the prompt
 * call fails), slow (the prompt never answers), write (the run
 * writes solution.txt, for grading).
 */
const STUB_AGENT = `#!/usr/bin/env bun
import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"

const mode = process.env.STUB_ACP_MODE ?? "basic"
const recordDir = process.env.STUB_ACP_RECORD_DIR ?? process.cwd()
const record = (name, value) => fs.writeFileSync(path.join(recordDir, name), value)
record("argv.json", JSON.stringify(process.argv.slice(2)))
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
let authenticatedWith = ""
let pendingPrompt

const rl = readline.createInterface({ input: process.stdin })
rl.on("line", (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.method === "initialize") {
    const result = {
      protocolVersion: 1,
      agentInfo: { name: "stub-agent", version: "1.0.0" },
      agentCapabilities: {},
      authMethods: [],
    }
    if (mode === "auth") result.authMethods = [{ id: "stub-method", name: "Stub login" }]
    if (mode === "antigravity") {
      result.authMethods = [{ id: "oauth-personal", name: "Log in with Google" }]
      result.agentCapabilities = { _meta: { antigravity: { systemPrompt: { append: true } } } }
    }
    send({ jsonrpc: "2.0", id: message.id, result })
    return
  }
  if (message.method === "authenticate") {
    authenticatedWith = String(message.params?.methodId ?? "")
    record("authenticate.txt", authenticatedWith + " after-session-new=" + String(sawSessionNew))
    send({ jsonrpc: "2.0", id: message.id, result: {} })
    return
  }
  if (message.method === "session/new") {
    if (mode === "auth" && !authenticatedWith) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "authentication required" } })
      return
    }
    sawSessionNew = true
    if (message.params?._meta) record("session-meta.json", JSON.stringify(message.params._meta))
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "stub-session-1" } })
    return
  }
  if (message.method === "session/prompt") {
    const text = (message.params?.prompt ?? []).map((block) => block.text ?? "").join("")
    record("prompt.txt", text)
    if (mode === "error") {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "the agent blew up" } })
      return
    }
    if (mode === "slow") return
    if (mode === "write") fs.writeFileSync(path.join(process.cwd(), "solution.txt"), "the right answer\\n")
    pendingPrompt = { id: message.id, sessionId: message.params.sessionId }
    send({
      jsonrpc: "2.0",
      id: 900,
      method: "session/request_permission",
      params: {
        sessionId: message.params.sessionId,
        toolCall: { toolCallId: "tc1", title: "Write a file" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    })
    return
  }
  if (message.id === 900 && message.result) {
    record("permission.json", JSON.stringify(message.result))
    const pending = pendingPrompt
    if (!pending) return
    pendingPrompt = undefined
    const update = (body) =>
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: pending.sessionId, update: body } })
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } })
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from stub agent" } })
    update({ sessionUpdate: "usage_update", used: 133, size: 1000, cost: { amount: 0.25, currency: "USD" } })
    send({
      jsonrpc: "2.0",
      id: pending.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 111, outputTokens: 22, totalTokens: 133 } },
    })
    return
  }
})
let sawSessionNew = false
`

function stubSetup(mode: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-acp-"))
  const stub = path.join(dir, "stub-agent")
  fs.writeFileSync(stub, STUB_AGENT)
  fs.chmodSync(stub, 0o755)
  return { dir, stub, env: { STUB_ACP_MODE: mode } }
}

const BASE: AgentAdapter = {
  tier: "local_cli",
  driver: "acp",
  cost_class: "subscription_sunk",
  capabilities: ["code.edit"],
}

describe("commandArgv", () => {
  test("splits a registration command on whitespace; blank is no argv at all", () => {
    expect(commandArgv("my-agent --acp")).toEqual(["my-agent", "--acp"])
    expect(commandArgv("  one  ")).toEqual(["one"])
    expect(commandArgv("")).toEqual([])
    expect(commandArgv("   ")).toEqual([])
  })
})

describe("runAcpActor", () => {
  test("an agent Grist has never heard of, registered by command alone, completes a run", async () => {
    const { dir, stub, env } = stubSetup("basic")
    const run = await runAcpActor({
      adapter: { ...BASE, command: `${process.execPath} ${stub}` },
      prompt: "the ask",
      directory: dir,
      env,
    })
    expect(run).toEqual({
      status: "succeeded",
      text: "Hello from stub agent",
      externalSessionID: "stub-session-1",
      costUSD: 0.25,
      inputTokens: 111,
      outputTokens: 22,
    })
    // Grist declares no filesystem or terminal service and answers
    // the agent's permission request with cancelled: the run is
    // unattended, so there is nobody to approve a tool call.
    expect(JSON.parse(fs.readFileSync(path.join(dir, "permission.json"), "utf8"))).toEqual({
      outcome: { outcome: "cancelled" },
    })
    expect(fs.readFileSync(path.join(dir, "prompt.txt"), "utf8")).toBe("the ask")
  })

  test("instructions are prefixed into the prompt: the protocol has no standard system-prompt channel", async () => {
    const { dir, stub, env } = stubSetup("basic")
    const run = await runAcpActor({
      adapter: { ...BASE, command: `${process.execPath} ${stub}` },
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
      env,
    })
    expect(run.status).toBe("succeeded")
    const prompt = fs.readFileSync(path.join(dir, "prompt.txt"), "utf8")
    expect(prompt.startsWith("HANDOFF MARKER: do not retry the guess")).toBe(true)
    expect(prompt.endsWith("the ask")).toBe(true)
  })

  test("a registration without a command is unavailable and names the gap", async () => {
    const run = await runAcpActor({ adapter: BASE, prompt: "the ask", directory: os.tmpdir() })
    expect(run.status).toBe("unavailable")
    expect(run.error).toContain("adapter_command")
  })

  test("a nonexistent agent binary is unavailable and names it", async () => {
    const missing = path.join(os.tmpdir(), "grist-acp-no-such-agent")
    const run = await runAcpActor({ adapter: { ...BASE, command: missing }, prompt: "the ask", directory: os.tmpdir() })
    expect(run.status).toBe("unavailable")
    expect(run.error).toContain(missing)
  })

  test("an agent that demands authentication gets it, then the session opens", async () => {
    const { dir, stub, env } = stubSetup("auth")
    const run = await runAcpActor({
      adapter: { ...BASE, command: `${process.execPath} ${stub}` },
      prompt: "the ask",
      directory: dir,
      env,
    })
    expect(run.status).toBe("succeeded")
    expect(fs.readFileSync(path.join(dir, "authenticate.txt"), "utf8")).toBe("stub-method after-session-new=false")
  })

  test("a prompt error fails the run with the agent's message", async () => {
    const { dir, stub, env } = stubSetup("error")
    const run = await runAcpActor({
      adapter: { ...BASE, command: `${process.execPath} ${stub}` },
      prompt: "the ask",
      directory: dir,
      env,
    })
    expect(run.status).toBe("failed")
    expect(run.error).toContain("the agent blew up")
  })

  test("aborting mid-run interrupts: the session is cancelled and the process stopped", async () => {
    const { dir, stub, env } = stubSetup("slow")
    const controller = new AbortController()
    const pending = runAcpActor({
      adapter: { ...BASE, command: `${process.execPath} ${stub}` },
      prompt: "the ask",
      directory: dir,
      signal: controller.signal,
      env,
    })
    setTimeout(() => controller.abort(), 150)
    const run = await pending
    expect(run.status).toBe("interrupted")
  })
})

describe("runAntigravityActor", () => {
  test("drives `agy acp`: eager oauth-personal auth, and instructions ride the advertised system-prompt append", async () => {
    const { dir, stub, env } = stubSetup("antigravity")
    const run = await runAntigravityActor({
      adapter: { ...BASE, driver: "antigravity", command: stub },
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
      env,
    })
    expect(run.status).toBe("succeeded")
    expect(run.externalSessionID).toBe("stub-session-1")
    // Antigravity is authenticated eagerly, before any session/new.
    expect(fs.readFileSync(path.join(dir, "authenticate.txt"), "utf8")).toBe("oauth-personal after-session-new=false")
    // The instructions travelled in session/new _meta, not the prompt.
    expect(JSON.parse(fs.readFileSync(path.join(dir, "session-meta.json"), "utf8"))).toEqual({
      antigravity: { systemPrompt: { append: "HANDOFF MARKER: do not retry the guess" } },
    })
    expect(fs.readFileSync(path.join(dir, "prompt.txt"), "utf8")).toBe("the ask")
  })

  test("spawns `agy acp --dangerously-skip-permissions`: without it the client's cancelled permission answers leave the agent unable to write", async () => {
    const { dir, stub, env } = stubSetup("antigravity")
    const run = await runAntigravityActor({
      adapter: { ...BASE, driver: "antigravity", command: stub },
      prompt: "the ask",
      directory: dir,
      env,
    })
    expect(run.status).toBe("succeeded")
    expect(JSON.parse(fs.readFileSync(path.join(dir, "argv.json"), "utf8"))).toEqual([
      "acp",
      "--dangerously-skip-permissions",
    ])
  })

  test("an agent that does not advertise the append capability gets the instructions as a prompt prefix", async () => {
    const { dir, stub, env } = stubSetup("basic")
    const run = await runAntigravityActor({
      adapter: { ...BASE, driver: "antigravity", command: stub },
      prompt: "the ask",
      directory: dir,
      instructions: "HANDOFF MARKER: do not retry the guess",
      env,
    })
    expect(run.status).toBe("succeeded")
    expect(fs.existsSync(path.join(dir, "session-meta.json"))).toBe(false)
    expect(fs.readFileSync(path.join(dir, "prompt.txt"), "utf8").startsWith("HANDOFF MARKER")).toBe(true)
  })
})

describe("grading over an ACP stub run", () => {
  function gitRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-acp-grade-"))
    const git = (args: string[]) => {
      const proc = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" })
      if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(proc.stderr)}`)
    }
    git(["init", "-q"])
    git(["config", "user.email", "t@example.com"])
    git(["config", "user.name", "T"])
    fs.writeFileSync(path.join(dir, "verify.js"), 'process.exit(require("fs").readFileSync("solution.txt", "utf8").includes("right answer") ? 0 : 1)\n')
    fs.writeFileSync(path.join(dir, "README.md"), "fixture\n")
    git(["add", "-A"])
    git(["commit", "-qm", "init"])
    return dir
  }

  test("a verified ACP run: the agent's diff passes the repo check and lands a verified lesson", async () => {
    const dir = gitRepo()
    const stub = path.join(dir, "stub-agent")
    fs.writeFileSync(stub, STUB_AGENT)
    fs.chmodSync(stub, 0o755)
    const records = fs.mkdtempSync(path.join(os.tmpdir(), "grist-acp-records-"))
    const store = createFileStore({ cwd: dir })
    const before = snapshotGitState(dir)
    const run = await runAcpActor({
      adapter: { ...BASE, command: `${process.execPath} ${stub}` },
      prompt: "Write the right answer into solution.txt",
      directory: dir,
      env: { STUB_ACP_MODE: "write", STUB_ACP_RECORD_DIR: records },
    })
    expect(run.status).toBe("succeeded")
    const after = snapshotGitState(dir)
    const result = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "mystery-agent",
      request: "Write the right answer into solution.txt",
      run,
      sessionID: "ses_acp",
      before,
      after,
      verifyCommand: { command: "node verify.js", source: "test fixture" },
    })
    expect(result.grade).toBe("verified")
    expect(result.changedFiles).toEqual(["solution.txt"])
    const lessons = await store.list!()
    expect(lessons).toHaveLength(1)
    expect(lessons[0]).toMatchObject({ outcome: "tests_passed", sessionID: "ses_acp" })
    expect(lessons[0]?.metadata).toMatchObject({ kind: "verified_change", actor: "mystery-agent" })
  })

  test("the same run with no check command grades attested, never verified", async () => {
    const dir = gitRepo()
    const stub = path.join(dir, "stub-agent")
    fs.writeFileSync(stub, STUB_AGENT)
    fs.chmodSync(stub, 0o755)
    const records = fs.mkdtempSync(path.join(os.tmpdir(), "grist-acp-records-"))
    const store = createFileStore({ cwd: dir })
    const before = snapshotGitState(dir)
    const run = await runAcpActor({
      adapter: { ...BASE, command: `${process.execPath} ${stub}` },
      prompt: "Write the right answer into solution.txt",
      directory: dir,
      env: { STUB_ACP_MODE: "write", STUB_ACP_RECORD_DIR: records },
    })
    const after = snapshotGitState(dir)
    const result = await captureActorOutcome({
      store,
      directory: dir,
      container: "repo",
      actor: "mystery-agent",
      request: "Write the right answer into solution.txt",
      run,
      sessionID: "ses_acp",
      before,
      after,
    })
    expect(result.grade).toBe("attested")
  })
})
