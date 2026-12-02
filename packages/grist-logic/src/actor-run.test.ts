import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { executeActorRun, type ActorRunHost } from "./actor-run"

/**
 * S-FAN0 — the shared external run spine, exercised end to end with a
 * stub ACP agent: resolution from a materialized definition, the
 * handoff packet, the run, grading by re-running the repo's check,
 * the memory record, and the settled transfer the host imports.
 */

const STUB_AGENT = [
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
  '    fs.writeFileSync(path.join(process.cwd(), "solution.txt"), "the right answer\\n")',
  '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done from stub" } } } })',
  '    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 7 } } })',
  "  }",
  "})",
].join("\n")

function gitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-actor-run-"))
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" })
  git(["init", "-q"])
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fixture", scripts: { test: "node verify.js" } }, null, 2),
  )
  fs.writeFileSync(
    path.join(dir, "verify.js"),
    'process.exit(require("fs").existsSync("solution.txt") && require("fs").readFileSync("solution.txt", "utf8").includes("right answer") ? 0 : 1)\n',
  )
  fs.writeFileSync(path.join(dir, "README.md"), "fixture\n")
  const stub = path.join(dir, "stub-agent")
  fs.writeFileSync(stub, STUB_AGENT)
  fs.chmodSync(stub, 0o755)
  const definition = [
    "---",
    "description: Stub ACP agent, registered by hand",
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
  fs.writeFileSync(path.join(root, "stub-agent.md"), definition)
  git(["add", "-A"])
  git(["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "fixture"])
  return dir
}

function host(directory: string): ActorRunHost {
  return {
    projectID: "proj_fixture",
    recordDirectory: directory,
    resolveConversation: async ({ conversationID, title }) => {
      if (conversationID !== undefined) {
        return conversationID === "conv_known"
          ? { id: "conv_known", title: "Known conversation" }
          : { error: `Conversation not found: ${conversationID}` }
      }
      return { id: "conv_new", title }
    },
    conversationView: async () => undefined,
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

describe("executeActorRun", () => {
  test(
    "a stub actor run completes, grades verified, and builds the settled transfer",
    async () => {
      const dir = gitRepo()
      let messages = 0
      const result = await withMemoryLocal(() =>
        executeActorRun({
          directory: dir,
          actor: "stub-agent",
          message: "Write the right answer into solution.txt",
          newSessionID: () => "ses_fan0_test",
          newMessageID: () => `msg_${++messages}`,
          host: host(dir),
        }),
      )
      expect(result.kind).toBe("completed")
      if (result.kind !== "completed") return
      expect(result.status).toBe("succeeded")
      expect(result.grade).toBe("verified")
      expect(result.actor).toBe("stub-agent")
      expect(result.driver).toBe("acp")
      expect(result.sessionID).toBe("ses_fan0_test")
      expect(result.conversationID).toBe("conv_new")
      expect(result.text).toContain("done from stub")
      expect(result.mcpTokenID).toBeTruthy()
      // The transfer is the settled transcript the host imports.
      expect(result.transfer.info.projectID).toBe("proj_fixture")
      expect(result.transfer.info.conversationID).toBe("conv_new")
      expect(result.transfer.info.metadata).toMatchObject({
        actor: "stub-agent",
        actor_driver: "acp",
        outcome_grade: "verified",
      })
      expect(result.transfer.messages.map((message) => message.type)).toEqual(["user", "assistant", "idle"])
      const assistant = result.transfer.messages[1]
      expect(assistant.type).toBe("assistant")
      if (assistant.type === "assistant") expect(assistant.content[0]?.text).toContain("done from stub")
      // The handoff packet was stored per run, and the verified
      // outcome landed in the project's memory store.
      expect(fs.existsSync(path.join(dir, ".grist", "handoff", "ses_fan0_test.json"))).toBe(true)
      const memory = JSON.parse(fs.readFileSync(path.join(dir, ".grist", "memory.json"), "utf8")) as {
        records?: Array<{ outcome: string; sessionID?: string }>
      }
      const records = Array.isArray(memory) ? memory : (memory.records ?? [])
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ outcome: "tests_passed", sessionID: "ses_fan0_test" })
    },
    30000,
  )

  test("an unregistered actor and an empty message are spine errors, not runs", async () => {
    const dir = gitRepo()
    const missing = await executeActorRun({
      directory: dir,
      actor: "never-registered",
      message: "do something",
      newSessionID: () => "ses_unused",
      newMessageID: () => "msg_unused",
      host: host(dir),
    })
    expect(missing.kind).toBe("error")
    if (missing.kind === "error") expect(missing.message).toContain("Actor not registered: never-registered")
    const empty = await executeActorRun({
      directory: dir,
      actor: "stub-agent",
      message: "   ",
      newSessionID: () => "ses_unused",
      newMessageID: () => "msg_unused",
      host: host(dir),
    })
    expect(empty.kind).toBe("error")
    if (empty.kind === "error") expect(empty.message).toBe("You must provide a message")
  })

  test("joining an unknown conversation fails before anything spawns", async () => {
    const dir = gitRepo()
    const result = await executeActorRun({
      directory: dir,
      actor: "stub-agent",
      message: "Write the right answer into solution.txt",
      conversationID: "conv_missing",
      newSessionID: () => "ses_unused",
      newMessageID: () => "msg_unused",
      host: host(dir),
    })
    expect(result.kind).toBe("error")
    if (result.kind === "error") expect(result.message).toBe("Conversation not found: conv_missing")
    expect(fs.existsSync(path.join(dir, "solution.txt"))).toBe(false)
  })
})
