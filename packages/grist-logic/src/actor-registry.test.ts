import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { listAvailableActors } from "./actor-registry"

/**
 * S-FAN1 — the picker's read model: registrations from the
 * materialized mirror plus every built-in, each with presence-only
 * availability. The registered entries are deterministic; built-in
 * availability depends on the machine, so it is asserted as shape.
 */

function project(definitions: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-actor-registry-"))
  const root = path.join(dir, ".grist", "team", "agent_definition")
  fs.mkdirSync(root, { recursive: true })
  for (const [name, body] of Object.entries(definitions)) {
    fs.writeFileSync(path.join(root, `${name}.md`), body)
  }
  return dir
}

function definition(command: string): string {
  return [
    "---",
    "description: Registered test actor",
    "mode: subagent",
    "adapter_tier: local_cli",
    "adapter_driver: acp",
    `adapter_command: ${command}`,
    "adapter_cost_class: subscription_sunk",
    "adapter_capabilities: [code.edit]",
    "---",
    "You are a test actor.",
  ].join("\n")
}

describe("listAvailableActors", () => {
  test("a registered actor with a present executable is available, one with a missing command is not", async () => {
    const dir = project({})
    const stub = path.join(dir, "stub-agent")
    fs.writeFileSync(stub, "#!/bin/sh\nexit 0\n")
    fs.chmodSync(stub, 0o755)
    const root = path.join(dir, ".grist", "team", "agent_definition")
    fs.writeFileSync(path.join(root, "present.md"), definition(stub))
    fs.writeFileSync(path.join(root, "missing.md"), definition("/nonexistent/no-such-agent"))
    const actors = await listAvailableActors(dir)
    const present = actors.find((actor) => actor.name === "present")
    expect(present).toMatchObject({ builtin: false, driver: "acp", command: stub, available: true })
    const missing = actors.find((actor) => actor.name === "missing")
    expect(missing).toMatchObject({ builtin: false, command: "/nonexistent/no-such-agent", available: false })
  })

  test("built-ins follow the registrations, and a registration shadows its built-in", async () => {
    const dir = project({ codex: definition("/nonexistent/no-such-agent") })
    const actors = await listAvailableActors(dir)
    const names = actors.map((actor) => actor.name)
    for (const builtin of ["claude", "opencode", "hermes", "openclaw", "cursor", "grok", "antigravity"]) {
      expect(names).toContain(builtin)
    }
    const codex = actors.filter((actor) => actor.name === "codex")
    expect(codex).toHaveLength(1)
    expect(codex[0]).toMatchObject({ builtin: false, available: false })
    const builtins = actors.filter((actor) => actor.builtin)
    expect(builtins.map((actor) => actor.name)).toEqual([
      "claude",
      "opencode",
      "hermes",
      "openclaw",
      "cursor",
      "grok",
      "antigravity",
    ])
    for (const builtin of builtins) expect(typeof builtin.available).toBe("boolean")
    // Registrations come first.
    expect(actors[0]?.name).toBe("codex")
  })

  test("an empty project lists only the built-ins", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-actor-registry-"))
    const actors = await listAvailableActors(dir)
    expect(actors).toHaveLength(8)
    expect(actors.every((actor) => actor.builtin)).toBe(true)
  })
})
