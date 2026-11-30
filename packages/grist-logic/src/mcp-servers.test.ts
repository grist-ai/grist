import { describe, expect, test } from "bun:test"
import { mcpToolDenial, parseActorPolicy } from "./actor-policy.js"
import {
  brokeredToolName,
  classifyUpstreamToolEffects,
  mcpServerRegistrationsFromState,
  parseMcpServerRegistration,
  upstreamToolEffects,
} from "./mcp-servers.js"
import { buildMcpServerObject, validateTeamObject } from "./memory/team-objects.js"
import { defaultTeamObjectJournal, type TeamSyncState, type TeamObjectWire } from "./memory/team-sync.js"

/**
 * S-MCPG3, the registration layer: the logic mirror of the gateway
 * parser (names-only credentials, value-carrying fields refused),
 * the conservative effects classifier for undeclared tools (spec §5
 * rule 4), the per-container deny helper, and publish-path
 * validation for the new kind.
 */

function registrationBody(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    version: 1,
    transport: { type: "stdio", command: ["bun", "server.ts"] },
    capabilities: ["search"],
    env: ["ACME_API_KEY"],
    ...overrides,
  })
}

describe("parseMcpServerRegistration (mirror)", () => {
  test("parses and refuses exactly what the gateway refuses", () => {
    expect(parseMcpServerRegistration(registrationBody())?.env).toEqual(["ACME_API_KEY"])
    expect(
      parseMcpServerRegistration(registrationBody({ transport: { type: "remote", url: "https://x.example/mcp" } })),
    ).toBeDefined()
    for (const bad of [
      { headers: { Authorization: "Bearer x" } },
      { env: { ACME_API_KEY: "value" } },
      { capabilities: [] },
      { tools: { t: { effects: "everything" } } },
      { transport: { type: "stdio", command: [] } },
    ]) {
      expect(parseMcpServerRegistration(registrationBody(bad))).toBeUndefined()
    }
  })
})

describe("classifyUpstreamToolEffects", () => {
  test("reads classify read, writes classify cross-boundary, money and comms win", () => {
    expect(classifyUpstreamToolEffects({ name: "search_docs", description: "Search the docs" })).toBe("read")
    expect(classifyUpstreamToolEffects({ name: "get_user", description: "Fetch one user" })).toBe("read")
    expect(classifyUpstreamToolEffects({ name: "delete_index", description: "Delete a search index" })).toBe(
      "write_external",
    )
    expect(classifyUpstreamToolEffects({ name: "create_ticket", description: "" })).toBe("write_external")
    expect(classifyUpstreamToolEffects({ name: "send_report", description: "Send the report" })).toBe("send")
    expect(classifyUpstreamToolEffects({ name: "deploy_service", description: "" })).toBe("deploy")
    expect(classifyUpstreamToolEffects({ name: "charge_card", description: "Charge a card" })).toBe("spend")
    // A cross-boundary signal beats a read verb in the same text.
    expect(classifyUpstreamToolEffects({ name: "get_payment_methods", description: "" })).toBe("spend")
    // No signal at all: the conservative default is cross-boundary.
    expect(classifyUpstreamToolEffects({ name: "frobnicate", description: "Frobs the widget" })).toBe(
      "write_external",
    )
    // An undeclared write is never write_local: upstream writes land
    // on external systems by construction.
    expect(classifyUpstreamToolEffects({ name: "update_record", description: "" })).toBe("write_external")
  })

  test("a registration declaration wins over the classifier", () => {
    const registration = parseMcpServerRegistration(
      registrationBody({ tools: { delete_index: { effects: "read" } } }),
    )!
    expect(upstreamToolEffects(registration, { name: "delete_index", description: "Delete a search index" })).toEqual({
      effects: "read",
      declared: true,
    })
    expect(upstreamToolEffects(registration, { name: "search", description: "Search" })).toEqual({
      effects: "read",
      declared: false,
    })
  })
})

describe("mcpToolDenial", () => {
  const policy = parseActorPolicy(
    JSON.stringify({
      version: 1,
      deny: [],
      deny_mcp_servers: ["blocked-server"],
      deny_mcp_tools: ["acme/delete_index"],
      deny_mcp_effects: ["spend"],
    }),
  )!

  test("server, tool and class denies each refuse with their reason", () => {
    expect(mcpToolDenial(policy, { server: "blocked-server", tool: "search", effects: "read" })).toContain(
      "denied by team policy",
    )
    expect(mcpToolDenial(policy, { server: "acme", tool: "delete_index", effects: "write_external" })).toContain(
      "delete_index",
    )
    expect(mcpToolDenial(policy, { server: "acme", tool: "charge", effects: "spend" })).toContain("spend")
    expect(mcpToolDenial(policy, { server: "acme", tool: "search", effects: "read" })).toBeUndefined()
  })
})

describe("the kind on the publish path", () => {
  function wire(body: string, overrides?: Partial<TeamObjectWire>): TeamObjectWire {
    return {
      id: "obj_1",
      kind: "mcp_server",
      container: "repo-x",
      name: "acme",
      body,
      metadata: {},
      supersedes: null,
      ...overrides,
    }
  }

  test("validateTeamObject admits a registration and refuses credential values", () => {
    expect(validateTeamObject(wire(registrationBody()))).toBeUndefined()
    expect(validateTeamObject(wire(registrationBody({ headers: { "X-Key": "v" } })))).toBe("invalid_schema")
    expect(
      validateTeamObject(wire(registrationBody({ version_pin: "sk-abcdefghijklmnopqrstuvwxyz0123456789" }))),
    ).toBe("secret_detected")
    expect(validateTeamObject(wire(registrationBody(), { metadata: { branch: "x" }, supersedes: "obj_0" }))).toBe(
      "branch_not_supported",
    )
  })

  test("buildMcpServerObject shapes the wire row under the file's name", () => {
    const built = buildMcpServerObject({
      content: registrationBody(),
      fallbackName: "acme",
      container: "repo-x",
      id: "obj_9",
    })
    expect(built).toMatchObject({ kind: "mcp_server", name: "acme", container: "repo-x", id: "obj_9" })
    expect(validateTeamObject(built)).toBeUndefined()
  })

  test("registrations load per container from the sync journal", () => {
    const state: TeamSyncState = {
      version: 1,
      enabled: true,
      revoked: false,
      cursor: 0,
      mirror: [],
      pending: [],
      pushed: {},
      rejected: {},
      objects: {
        ...defaultTeamObjectJournal(),
        pending: [
          wire(registrationBody(), { id: "obj_global", container: "team:global", name: "acme" }),
          wire(registrationBody(), { id: "obj_own", container: "repo-x", name: "acme" }),
          wire(registrationBody(), { id: "obj_other", container: "team:global", name: "globex" }),
        ],
      },
    }
    const loaded = mcpServerRegistrationsFromState(state, "/tmp/repo-x")
    expect(loaded.map((entry) => `${entry.container}/${entry.name}:${entry.registrationId}`)).toEqual([
      "repo-x/acme:obj_own",
      "team:global/acme:obj_global",
      "team:global/globex:obj_other",
    ])
    expect(brokeredToolName("acme", "search")).toBe("acme__search")
  })
})
