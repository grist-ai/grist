import { describe, expect, test } from "bun:test"
import { parseActorPolicy } from "./actor-policy.js"
import { createGateway } from "./http.js"
import { parseMcpServerRegistration } from "./mcp-servers.js"
import { openGatewayStore } from "./store.js"

/**
 * S-MCPG3 — upstream MCP server registrations (MCP spec §4.5): the
 * kind admits names-only registrations (a credential value, in a
 * value-carrying field or in a known credential shape anywhere in
 * the body, is rejected), the actor policy carries the container's
 * MCP deny rules, and the description-status endpoints hold the
 * gateway-visible record the dashboard renders (hashes and statuses
 * only, the reporting team's own).
 */

type Store = ReturnType<typeof openGatewayStore>
type Gateway = ReturnType<typeof createGateway>
type Account = { uid: string; userId: string; code: string }

function makeAccount(store: Store, uid: string): Account {
  const invite = store.createInvite()
  const bound = store.bindAccount({ uid, email: `${uid}@example.com`, inviteCode: invite.code })
  if (!bound.ok) throw new Error(`bind failed for ${uid}`)
  const userId = bound.account.user_id
  if (!userId) throw new Error(`no user_id assigned for ${uid}`)
  return { uid, userId, code: invite.code }
}

function makeTeam(store: Store, owner: Account, members: Account[]): string {
  const created = store.createTeam({ ownerUid: owner.uid, name: "Core" })
  if (!created.ok) throw new Error("team create failed")
  for (const member of members) {
    const added = store.addTeamMember({
      teamId: created.team.id,
      actorUid: owner.uid,
      targetUserId: member.userId,
    })
    if (!added.ok) throw new Error("member add failed")
  }
  return created.team.id
}

type CallResult = { status: number; json: Record<string, unknown> }

async function post(
  gw: Gateway,
  path: string,
  code: string | undefined,
  body: Record<string, unknown>,
): Promise<CallResult> {
  const response = await gw.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(code ? { "X-Grist-Invite": code } : {}),
      },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

function setup() {
  const store = openGatewayStore()
  const gw = createGateway({ store })
  const owner = makeAccount(store, "uid_owner")
  const member = makeAccount(store, "uid_member")
  makeTeam(store, owner, [member])
  return { store, gw, owner, member }
}

const CONTAINER = "repo-x"

function registrationBody(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    version: 1,
    transport: { type: "stdio", command: ["npx", "-y", "@acme/search-mcp@1.2.3"] },
    capabilities: ["search"],
    env: ["ACME_API_KEY"],
    tools: { search: { effects: "read" } },
    version_pin: "1.2.3",
    ...overrides,
  })
}

function registrationObject(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "srv_1",
    kind: "mcp_server",
    container: CONTAINER,
    name: "acme-search",
    body: registrationBody(),
    metadata: {},
    ...overrides,
  }
}

describe("parseMcpServerRegistration", () => {
  test("parses a stdio registration with names-only env", () => {
    const parsed = parseMcpServerRegistration(registrationBody())
    expect(parsed?.transport).toEqual({ type: "stdio", command: ["npx", "-y", "@acme/search-mcp@1.2.3"] })
    expect(parsed?.env).toEqual(["ACME_API_KEY"])
    expect(parsed?.tools).toEqual({ search: { effects: "read" } })
    expect(parsed?.version_pin).toBe("1.2.3")
  })

  test("parses a remote registration", () => {
    const parsed = parseMcpServerRegistration(
      registrationBody({ transport: { type: "remote", url: "https://mcp.acme.example/v1" } }),
    )
    expect(parsed?.transport).toEqual({ type: "remote", url: "https://mcp.acme.example/v1" })
  })

  test("rejects value-carrying fields outright", () => {
    for (const bad of [
      { env: { ACME_API_KEY: "value" } },
      { headers: { Authorization: "Bearer x" } },
      { transport: { type: "stdio", command: ["x"], env_values: { A: "b" } } },
      { transport: { type: "remote", url: "https://x.example", token: "abc" } },
      { transport: { type: "remote", url: "https://user:pass@mcp.acme.example/v1" } },
    ]) {
      expect(parseMcpServerRegistration(registrationBody(bad))).toBeUndefined()
    }
  })

  test("rejects malformed shapes", () => {
    for (const bad of [
      { transport: { type: "carrier-pigeon" } },
      { transport: { type: "stdio", command: [] } },
      { transport: { type: "remote", url: "ftp://x.example" } },
      { capabilities: [] },
      { capabilities: ["Search"] },
      { env: ["not a name"] },
      { env: ["A", "A"] },
      { tools: { search: { effects: "everything" } } },
      { version_pin: "" },
      { version: 2 },
    ]) {
      expect(parseMcpServerRegistration(registrationBody(bad))).toBeUndefined()
    }
    expect(parseMcpServerRegistration("not json")).toBeUndefined()
  })
})

describe("mcp_server admission through the push path", () => {
  test("a valid registration is stored; branching it is refused", async () => {
    const { gw, owner } = setup()
    const stored = await post(gw, "/v1/team-objects/push", owner.code, { objects: [registrationObject()] })
    expect(stored.status).toBe(200)
    expect(stored.json.results).toEqual([{ id: "srv_1", result: "stored" }])

    const branched = await post(gw, "/v1/team-objects/push", owner.code, {
      objects: [
        registrationObject({
          id: "srv_2",
          supersedes: "srv_1",
          metadata: { branch: "experiment" },
        }),
      ],
    })
    expect(branched.json.results).toEqual([
      { id: "srv_2", result: "rejected", reason: "branch_not_supported" },
    ])
  })

  test("a registration carrying a credential value is rejected", async () => {
    const { gw, owner } = setup()
    // A value in a value-carrying field: shape failure.
    const withField = await post(gw, "/v1/team-objects/push", owner.code, {
      objects: [registrationObject({ body: registrationBody({ headers: { "X-Key": "abc" } }) })],
    })
    expect(withField.json.results).toEqual([{ id: "srv_1", result: "rejected", reason: "invalid_schema" }])
    // A known credential shape anywhere in the body: the secrets scan.
    const withSecret = await post(gw, "/v1/team-objects/push", owner.code, {
      objects: [
        registrationObject({
          id: "srv_2",
          body: registrationBody({ version_pin: "sk-abcdefghijklmnopqrstuvwxyz0123456789" }),
        }),
      ],
    })
    expect(withSecret.json.results).toEqual([
      { id: "srv_2", result: "rejected", reason: "secret_detected" },
    ])
  })
})

describe("actor policy MCP deny fields", () => {
  test("the parser carries server, tool and class denies and rejects malformed ones", () => {
    const parsed = parseActorPolicy(
      JSON.stringify({
        version: 1,
        deny: [],
        deny_mcp_servers: ["acme-search"],
        deny_mcp_tools: ["acme-search/delete_index"],
        deny_mcp_effects: ["spend"],
      }),
    )
    expect(parsed?.deny_mcp_servers).toEqual(["acme-search"])
    expect(parsed?.deny_mcp_tools).toEqual(["acme-search/delete_index"])
    expect(parsed?.deny_mcp_effects).toEqual(["spend"])
    expect(
      parseActorPolicy(JSON.stringify({ version: 1, deny_mcp_tools: ["no-slash-here"] })),
    ).toBeUndefined()
    expect(parseActorPolicy(JSON.stringify({ version: 1, deny_mcp_effects: ["everything"] }))).toBeUndefined()
  })
})

describe("mcp-status endpoints", () => {
  const HASH_A = "a".repeat(64)
  const HASH_B = "b".repeat(64)

  test("a member reports description state and the team reads it back; another team sees nothing", async () => {
    const { gw, owner, member, store } = setup()
    const report = await post(gw, "/v1/team-objects/mcp-status", member.code, {
      container: CONTAINER,
      name: "acme-search",
      registration_id: "srv_1",
      tools: [
        { tool: "search", description_hash: HASH_A, seen_hash: HASH_A, status: "current" },
        { tool: "delete_index", description_hash: HASH_A, seen_hash: HASH_B, status: "changed" },
      ],
    })
    expect(report.status).toBe(200)

    const list = await post(gw, "/v1/team-objects/mcp-status/list", owner.code, {})
    const servers = list.json.servers as { name: string; tools: { tool: string; status: string }[] }[]
    expect(servers).toHaveLength(1)
    expect(servers[0]?.name).toBe("acme-search")
    expect(servers[0]?.tools.map((tool) => `${tool.tool}:${tool.status}`)).toEqual([
      "search:current",
      "delete_index:changed",
    ])

    const outsider = makeAccount(store, "uid_outsider")
    makeTeam(store, outsider, [])
    const foreign = await post(gw, "/v1/team-objects/mcp-status/list", outsider.code, {})
    expect(foreign.json.servers).toEqual([])
  })

  test("malformed reports are refused", async () => {
    const { gw, owner } = setup()
    const bad = await post(gw, "/v1/team-objects/mcp-status", owner.code, {
      container: CONTAINER,
      name: "acme-search",
      tools: [{ tool: "search", description_hash: "not-a-hash", status: "current" }],
    })
    expect(bad.status).toBe(400)
  })
})
