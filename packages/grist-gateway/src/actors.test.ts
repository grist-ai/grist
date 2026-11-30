import { describe, expect, test } from "bun:test"
import { parseAgentAdapter } from "./actors.js"

function adapter(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    tier: "local_cli",
    driver: "claude_code",
    cost_class: "subscription_sunk",
    capabilities: ["code.edit", "code.review"],
    ...overrides,
  }
}

describe("agent adapter parsing (universal interface spec v1 §4.2/§5, S-UNI1)", () => {
  test("a valid minimal adapter parses", () => {
    expect(parseAgentAdapter(adapter())).toEqual({
      tier: "local_cli",
      driver: "claude_code",
      cost_class: "subscription_sunk",
      capabilities: ["code.edit", "code.review"],
    })
  })

  test("a valid adapter with a command parses, with the command trimmed", () => {
    expect(parseAgentAdapter(adapter({ command: "  claude  ", tier: "remote_api" }))).toEqual({
      tier: "remote_api",
      driver: "claude_code",
      command: "claude",
      cost_class: "subscription_sunk",
      capabilities: ["code.edit", "code.review"],
    })
  })

  test("unknown extra keys are ignored", () => {
    expect(parseAgentAdapter(adapter({ future_field: "anything" }))).toEqual({
      tier: "local_cli",
      driver: "claude_code",
      cost_class: "subscription_sunk",
      capabilities: ["code.edit", "code.review"],
    })
  })

  test("every tier, driver, and cost class in the lists parses", () => {
    for (const tier of ["local_cli", "remote_api", "mcp"] as const) {
      expect(parseAgentAdapter(adapter({ tier }))?.tier).toBe(tier)
    }
    for (const driver of [
      "grist_native",
      "claude_code",
      "codex",
      "opencode",
      "hermes",
      "openclaw",
      "cursor",
      "grok_build",
      "antigravity",
      "acp",
      "custom",
    ] as const) {
      expect(parseAgentAdapter(adapter({ driver }))?.driver).toBe(driver)
    }
    for (const cost_class of ["subscription_sunk", "metered_api", "local_free"] as const) {
      expect(parseAgentAdapter(adapter({ cost_class }))?.cost_class).toBe(cost_class)
    }
  })

  test("a bad tier, driver, or cost class returns undefined", () => {
    expect(parseAgentAdapter(adapter({ tier: "hosted" }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ tier: undefined }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ driver: "devin" }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ driver: 42 }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ cost_class: "free" }))).toBeUndefined()
    const noCost = adapter()
    delete noCost.cost_class
    expect(parseAgentAdapter(noCost)).toBeUndefined()
  })

  test("missing or empty capabilities return undefined", () => {
    const missing = adapter()
    delete missing.capabilities
    expect(parseAgentAdapter(missing)).toBeUndefined()
    expect(parseAgentAdapter(adapter({ capabilities: [] }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ capabilities: "code.edit" }))).toBeUndefined()
    expect(
      parseAgentAdapter(
        adapter({ capabilities: Array.from({ length: 33 }, (_, i) => `cap${i}`) }),
      ),
    ).toBeUndefined()
  })

  test("malformed capability tags return undefined", () => {
    expect(parseAgentAdapter(adapter({ capabilities: ["Code.edit"] }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ capabilities: ["1code"] }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ capabilities: ["code-edit"] }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ capabilities: ["code edit"] }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ capabilities: [""] }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ capabilities: [42] }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ capabilities: [`a${"b".repeat(64)}`] }))).toBeUndefined()
  })

  test("duplicate capability tags return undefined", () => {
    expect(
      parseAgentAdapter(adapter({ capabilities: ["code.edit", "code.edit"] })),
    ).toBeUndefined()
  })

  test("a bad command returns undefined", () => {
    expect(parseAgentAdapter(adapter({ command: "" }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ command: "   " }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ command: 42 }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ command: "x".repeat(257) }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ command: "claude\n--evil" }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ command: "claude\u0000" }))).toBeUndefined()
    expect(parseAgentAdapter(adapter({ command: "claude\u007f" }))).toBeUndefined()
    // At the cap, a command is fine.
    expect(parseAgentAdapter(adapter({ command: "x".repeat(256) }))?.command).toBe(
      "x".repeat(256),
    )
  })

  test("a non-object returns undefined", () => {
    expect(parseAgentAdapter(undefined)).toBeUndefined()
    expect(parseAgentAdapter(null)).toBeUndefined()
    expect(parseAgentAdapter("claude_code")).toBeUndefined()
    expect(parseAgentAdapter(42)).toBeUndefined()
    expect(parseAgentAdapter([adapter()])).toBeUndefined()
  })
})
