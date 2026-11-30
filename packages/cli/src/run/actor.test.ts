import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolveActor } from "./actor"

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
