import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createGateway } from "./http.js"
import { parseMasterKey } from "./provider-keys.js"
import { openGatewayStore } from "./store.js"

const TEST_MASTER_KEY = parseMasterKey("ab".repeat(32)) as Buffer

/**
 * S-MCPG4 — the team MCP endpoint (MCP spec §4.1/§4.4/§4.5/§5/§6,
 * §8 done test): the gateway serves the local endpoint's surface
 * from gateway state over streamable HTTP. A run-scoped token
 * caller uses skills and recall; its cross-boundary call parks in
 * the team inbox instead of executing; the token is dead after the
 * run ends, including on an already-open session. A standing-key
 * caller sees exactly its ACL-filtered view. A hosted
 * outcome_propose lands attested and cannot be made verified. The
 * final test is the hosted form: a real gateway process on a
 * loopback port, and an MCP client in a separate process sharing
 * nothing with the gateway but the HTTP API.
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
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<CallResult> {
  const response = await gw.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

const inviteHeaders = (account: Account) => ({ "X-Grist-Invite": account.code })
const bearerHeaders = (token: string) => ({ Authorization: `Bearer ${token}` })

const CONTAINER = "repo-x"
const SECRET_CONTAINER = "repo-secret"
const SKILL_BODY =
  "---\nname: deploy\ndescription: Deploy the service safely\n---\nSKILL-BODY-MARKER: run the smoke suite before deploying."
const LESSON =
  "Flaky zebra retry: the deploy pipeline retries the zebra upload twice before succeeding; wait for the second attempt."
const FAILURE =
  "Tried bumping the zebra cache TTL to 60s; the deploy check failed with stale assets."

function seedTeam(store: Store, teamId: string, owner: Account) {
  const actor = { uid: owner.uid, userId: owner.userId }
  store.pushTeamMemoryEntry(teamId, actor, {
    id: "mem_lesson",
    container: CONTAINER,
    outcome: "tests_passed",
    content: LESSON,
    signature: "sig-lesson-1",
    weight: 0.9,
    createdAt: Date.now(),
    commitSha: null,
    codeRefs: [],
    metadata: {},
  })
  store.pushTeamMemoryEntry(teamId, actor, {
    id: "mem_failure",
    container: CONTAINER,
    outcome: "check_failed",
    content: FAILURE,
    signature: "sig-fail-1",
    weight: 0.9,
    createdAt: Date.now(),
    commitSha: null,
    codeRefs: [],
    metadata: { session_id: "run-old", kind: "actor_failed_approach", actor: "claude_code" },
  })
}

async function seedObjects(gw: Gateway, store: Store, teamId: string, owner: Account) {
  const pushed = await post(gw, "/v1/team-objects/push", inviteHeaders(owner), {
    objects: [
      { id: "obj_skill", kind: "skill", container: CONTAINER, name: "deploy", body: SKILL_BODY, metadata: {} },
      {
        id: "obj_secret_skill",
        kind: "skill",
        container: SECRET_CONTAINER,
        name: "secret-skill",
        body: "---\nname: secret-skill\ndescription: Concealed skill\n---\nSECRET-SKILL-BODY",
        metadata: {},
      },
      {
        id: "obj_map",
        kind: "code_map",
        container: CONTAINER,
        name: "main",
        body: JSON.stringify({ nodes: [{ id: "a" }], edges: [] }),
        metadata: { commit_sha: "abc1234", generator_version: "graphify-1" },
      },
    ],
  })
  expect(pushed.status).toBe(200)
  // Conceal repo-secret from the plain member: a grant to a third
  // member makes the container ACL'd, the owner is always admin,
  // and the member, holding no grant, reads "none".
  const third = makeAccount(store, "uid_third")
  const added = store.addTeamMember({ teamId, actorUid: owner.uid, targetUserId: third.userId })
  expect(added.ok).toBe(true)
  const grant = await post(gw, "/v1/team-objects/acl/grant", inviteHeaders(owner), {
    container: SECRET_CONTAINER,
    user_id: third.userId,
    access: "read",
  })
  expect(grant.status).toBe(200)
}

function setup(withMasterKey = false) {
  const store = openGatewayStore(":memory:", withMasterKey ? { masterKey: TEST_MASTER_KEY } : {})
  const gw = createGateway({ store })
  const owner = makeAccount(store, "uid_owner")
  const member = makeAccount(store, "uid_member")
  const teamId = makeTeam(store, owner, [member])
  seedTeam(store, teamId, owner)
  return { store, gw, owner, member, teamId }
}

// ---- a minimal MCP client over a send function --------------------------

type RpcResult = { status: number; payload: Record<string, unknown> }

class McpTestClient {
  private sequence = 0
  constructor(private send: (body: Record<string, unknown>) => Promise<RpcResult>) {}

  async request(method: string, params?: Record<string, unknown>): Promise<RpcResult> {
    this.sequence += 1
    return this.send({ jsonrpc: "2.0", id: this.sequence, method, ...(params ? { params } : {}) })
  }

  async initialize(): Promise<RpcResult> {
    const init = await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "mcpg4-test", version: "0" },
    })
    await this.send({ jsonrpc: "2.0", method: "notifications/initialized" })
    return init
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ status: number; result: Record<string, unknown> }> {
    const response = await this.request("tools/call", { name, arguments: args })
    return { status: response.status, result: (response.payload.result ?? {}) as Record<string, unknown> }
  }

  async listTools(): Promise<string[]> {
    const response = await this.request("tools/list")
    const tools = (response.payload.result as { tools?: { name: string }[] } | undefined)?.tools ?? []
    return tools.map((tool) => tool.name)
  }

  async listResources(): Promise<{ uri: string; name: string }[]> {
    const response = await this.request("resources/list")
    return ((response.payload.result as { resources?: { uri: string; name: string }[] } | undefined)?.resources ?? [])
  }

  async readResource(uri: string): Promise<string> {
    const response = await this.request("resources/read", { uri })
    const contents = (response.payload.result as { contents?: { text?: string }[] } | undefined)?.contents ?? []
    return contents.map((content) => content.text ?? "").join("\n")
  }
}

function inProcessClient(gw: Gateway, headers: Record<string, string>): McpTestClient {
  return new McpTestClient(async (body) => {
    const response = await gw.fetch(
      new Request("http://localhost/v1/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    )
    const text = await response.text()
    return { status: response.status, payload: text ? (JSON.parse(text) as Record<string, unknown>) : {} }
  })
}

function toolText(result: Record<string, unknown>): string {
  const content = (result.content ?? []) as { type: string; text?: string }[]
  return content.map((entry) => entry.text ?? "").join("\n")
}

async function mintToken(
  gw: Gateway,
  account: Account,
  overrides?: Record<string, unknown>,
): Promise<{ token: string; id: string }> {
  const minted = await post(gw, "/v1/mcp/tokens", inviteHeaders(account), {
    container: CONTAINER,
    conversation_id: "conv-1",
    session_id: "run-1",
    actor: "claude_code",
    ...overrides,
  })
  expect(minted.status).toBe(201)
  return { token: minted.json.token as string, id: minted.json.id as string }
}

describe("team MCP run tokens", () => {
  test("mint shows the token once and stores only its hash; list shows scope, never a value", async () => {
    const { store, gw, owner, teamId } = setup()
    const { token, id } = await mintToken(gw, owner)
    expect(token).toMatch(/^grist_rt_[0-9a-f]{64}$/)

    const row = store.getMcpRunToken(teamId, id)
    expect(row).toBeDefined()
    expect(row!.hash).toBe(createHash("sha256").update(token).digest("hex"))
    expect(JSON.stringify(row)).not.toContain(token)

    const listed = await post(gw, "/v1/mcp/tokens/list", inviteHeaders(owner), {})
    expect(listed.status).toBe(200)
    const tokens = listed.json.tokens as Record<string, unknown>[]
    expect(tokens).toHaveLength(1)
    expect(tokens[0]).toMatchObject({ id, container: CONTAINER, session_id: "run-1", state: "live" })
    expect(JSON.stringify(listed.json)).not.toContain(token)
  })

  test("minting is refused for a container the minter cannot see, and for connector keys", async () => {
    const { store, gw, owner, member, teamId } = setup()
    await seedObjects(gw, store, teamId, owner)
    const concealed = await post(gw, "/v1/mcp/tokens", inviteHeaders(member), { container: SECRET_CONTAINER })
    expect(concealed.status).toBe(403)

    const connector = store.createApiKey({ inviteCode: owner.code, name: "claude", kind: "connector" })
    expect(connector).toBeDefined()
    const refused = await post(
      gw,
      "/v1/mcp/tokens",
      { "X-Grist-Api-Key": connector!.secret },
      { container: CONTAINER },
    )
    expect(refused.status).toBe(403)
  })

  test("a token caller is confined to its tool subset and its container", async () => {
    const { store, gw, owner, teamId } = setup()
    await seedObjects(gw, store, teamId, owner)
    const { token } = await mintToken(gw, owner, { tools: ["memory_recall"] })
    const client = inProcessClient(gw, bearerHeaders(token))
    await client.initialize()
    expect(await client.listTools()).toEqual(["memory_recall"])

    const refused = await client.callTool("filesystem_read", { kind: "skill", name: "deploy" })
    expect(refused.result.isError).toBe(true)
    expect(toolText(refused.result)).toContain("outside this token's scope")

    // Skills are confined by the core to the token's container too.
    const resources = await client.listResources()
    expect(resources.map((resource) => resource.uri)).toEqual([`grist://skills/${CONTAINER}/deploy`])
  })
})

describe("team MCP endpoint: skills and the six tools from gateway state", () => {
  test("a run token uses skills, prompts, recall, failures, code maps and filesystem reads", async () => {
    const { store, gw, owner, teamId } = setup()
    await seedObjects(gw, store, teamId, owner)
    const { token } = await mintToken(gw, owner)
    const client = inProcessClient(gw, bearerHeaders(token))
    const init = await client.initialize()
    expect(init.status).toBe(200)

    const tools = await client.listTools()
    for (const name of ["memory_recall", "failed_approaches", "code_map_get", "filesystem_read", "outcome_propose", "inbox_park"]) {
      expect(tools).toContain(name)
    }

    const resources = await client.listResources()
    expect(resources.map((resource) => resource.uri)).toEqual([`grist://skills/${CONTAINER}/deploy`])
    expect(await client.readResource(`grist://skills/${CONTAINER}/deploy`)).toContain("SKILL-BODY-MARKER")

    const prompts = await client.request("prompts/list")
    const promptList = (prompts.payload.result as { prompts: { name: string }[] }).prompts
    expect(promptList).toHaveLength(1)
    const got = await client.request("prompts/get", { name: promptList[0]!.name })
    expect(JSON.stringify(got.payload.result)).toContain("SKILL-BODY-MARKER")

    const recall = await client.callTool("memory_recall", { query: "zebra retry" })
    expect(recall.result.isError).toBeFalsy()
    expect(toolText(recall.result)).toContain("Flaky zebra retry")
    // Failures are not recall hits; they have their own tool.
    expect(toolText(recall.result)).not.toContain("zebra cache TTL")

    const failures = await client.callTool("failed_approaches", {})
    expect(toolText(failures.result)).toContain("zebra cache TTL")

    const fresh = await client.callTool("code_map_get", { commit_sha: "abc1234" })
    expect(toolText(fresh.result)).toContain('"stale": false')
    const stale = await client.callTool("code_map_get", { commit_sha: "def4567" })
    expect(toolText(stale.result)).toContain('"stale": true')

    const read = await client.callTool("filesystem_read", { kind: "skill", name: "deploy" })
    expect(toolText(read.result)).toContain("SKILL-BODY-MARKER")

    const outside = await client.callTool("filesystem_read", {
      container: SECRET_CONTAINER,
      kind: "skill",
      name: "secret-skill",
    })
    expect(outside.result.isError).toBe(true)
    expect(toolText(outside.result)).toContain("outside this token's scope")
  })

  test("a standing-key caller sees exactly its ACL-filtered view", async () => {
    const { store, gw, owner, member, teamId } = setup()
    await seedObjects(gw, store, teamId, owner)

    const memberClient = inProcessClient(gw, inviteHeaders(member))
    await memberClient.initialize()
    const memberResources = await memberClient.listResources()
    expect(memberResources.map((resource) => resource.uri)).toEqual([`grist://skills/${CONTAINER}/deploy`])
    const concealed = await memberClient.callTool("filesystem_read", {
      container: SECRET_CONTAINER,
      kind: "skill",
      name: "secret-skill",
    })
    expect(concealed.result.isError).toBe(true)
    expect(toolText(concealed.result)).not.toContain("SECRET-SKILL-BODY")

    const ownerClient = inProcessClient(gw, inviteHeaders(owner))
    await ownerClient.initialize()
    const ownerResources = await ownerClient.listResources()
    expect(ownerResources.map((resource) => resource.uri).sort()).toEqual([
      `grist://skills/${SECRET_CONTAINER}/secret-skill`,
      `grist://skills/${CONTAINER}/deploy`,
    ])
  })

  test("no credential, no caller: the endpoint refuses anonymous requests", async () => {
    const { gw } = setup()
    const client = inProcessClient(gw, {})
    const init = await client.initialize()
    expect(init.status).toBe(401)
  })
})

describe("cross-boundary parking and token death", () => {
  test("inbox_park from a token caller parks in the team inbox and does not execute", async () => {
    const { store, gw, owner, teamId } = setup()
    const { token } = await mintToken(gw, owner)
    const client = inProcessClient(gw, bearerHeaders(token))
    await client.initialize()

    const parked = await client.callTool("inbox_park", {
      boundary: "send",
      question: "Send the release notes to the team channel?",
      detail: { channel: "team" },
    })
    expect(parked.result.isError).toBeFalsy()
    const payload = JSON.parse(toolText(parked.result)) as { parked: boolean; item_id: string }
    expect(payload.parked).toBe(true)

    // The park is visible through the existing inbox surfaces.
    const pending = store.listInboxItems(teamId, { state: "pending" })
    expect(pending).toHaveLength(1)
    expect(pending[0]!.id).toBe(payload.item_id)
    expect(pending[0]!.boundary).toBe("send")
    expect(pending[0]!.creator_uid).toBe(owner.uid)
    const listed = await post(gw, "/v1/inbox/list", inviteHeaders(owner), {})
    expect(JSON.stringify(listed.json)).toContain(payload.item_id)

    const outOfScope = await client.callTool("inbox_park", { boundary: "read", question: "Read a file?" })
    expect(outOfScope.result.isError).toBe(true)
    expect(store.listInboxItems(teamId, { state: "pending" })).toHaveLength(1)
  })

  test("the token is dead after the run ends, including on an already-open session", async () => {
    const { store, gw, owner, teamId } = setup()
    await seedObjects(gw, store, teamId, owner)
    const { token, id } = await mintToken(gw, owner)
    const client = inProcessClient(gw, bearerHeaders(token))
    await client.initialize()
    const alive = await client.callTool("memory_recall", { query: "zebra retry" })
    expect(alive.result.isError).toBeFalsy()

    const ended = await post(gw, "/v1/mcp/tokens/end", inviteHeaders(owner), { id })
    expect(ended.status).toBe(200)
    expect(ended.json.ended).toBe(true)

    // Same client, same session: the very next call is refused at
    // the endpoint, before the protocol core runs.
    const dead = await client.callTool("memory_recall", { query: "zebra retry" })
    expect(dead.status).toBe(401)

    // A fresh session with the dead token is refused too.
    const fresh = inProcessClient(gw, bearerHeaders(token))
    expect((await fresh.initialize()).status).toBe(401)
  })

  test("a token can end itself; an expired token is dead on arrival", async () => {
    const { gw, owner } = setup()
    const { token } = await mintToken(gw, owner)
    const selfEnd = await post(gw, "/v1/mcp/tokens/end", bearerHeaders(token), {})
    expect(selfEnd.status).toBe(200)
    expect(selfEnd.json.ended).toBe(true)
    const client = inProcessClient(gw, bearerHeaders(token))
    expect((await client.initialize()).status).toBe(401)
  })

  test("an expired token is refused even though it was never ended", async () => {
    const store = openGatewayStore()
    let clock = Date.now()
    const gw = createGateway({ store, now: () => clock })
    const owner = makeAccount(store, "uid_owner")
    const teamId = makeTeam(store, owner, [])
    seedTeam(store, teamId, owner)
    const { token } = await mintToken(gw, owner, { ttl_ms: 60_000 })
    const client = inProcessClient(gw, bearerHeaders(token))
    expect((await client.initialize()).status).toBe(200)
    clock += 61_000
    const dead = await client.request("tools/call", {
      name: "memory_recall",
      arguments: { query: "zebra retry" },
    })
    expect(dead.status).toBe(401)
    expect(JSON.stringify(dead.payload)).toContain("expired")
  })
})

describe("hosted outcome grading", () => {
  test("a hosted success lands attested and cannot be made verified by any argument", async () => {
    const { store, gw, owner, teamId } = setup()
    const { token } = await mintToken(gw, owner)
    const client = inProcessClient(gw, bearerHeaders(token))
    await client.initialize()

    const proposed = await client.callTool("outcome_propose", {
      summary: "Fixed the zebra retry by waiting for the second attempt",
      request: "Fix the flaky zebra retry",
      grade: "verified",
      verified: true,
      outcome: "tests_passed",
    })
    expect(proposed.result.isError).toBeFalsy()
    const payload = JSON.parse(toolText(proposed.result)) as { grade: string; recorded: boolean }
    expect(payload.grade).toBe("attested")
    expect(payload.recorded).toBe(true)

    const attested = store.listAttestedOutcomes(teamId)
    expect(attested).toHaveLength(1)
    expect(attested[0]!.content).toContain("Attested outcome (repo-x)")
    expect(attested[0]!.actor).toBe("claude_code")

    // Team memory holds only the seeded entries: the attested
    // report is not a memory entry, and recall never serves it.
    const memory = store.listTeamMemory(teamId, { limit: 50 }, { uid: owner.uid })
    expect(memory.map((row) => row.id).sort()).toEqual(["mem_failure", "mem_lesson"])
    const recall = await client.callTool("memory_recall", { query: "zebra retry second attempt" })
    expect(toolText(recall.result)).not.toContain("Attested outcome")
  })

  test("a hosted failure is recorded at full strength as a team memory failure", async () => {
    const { gw, owner } = setup()
    const { token } = await mintToken(gw, owner)
    const client = inProcessClient(gw, bearerHeaders(token))
    await client.initialize()

    const proposed = await client.callTool("outcome_propose", {
      status: "failed",
      summary: "The yak-shaving migration broke the deploy check",
      request: "Migrate the yak cache",
    })
    const payload = JSON.parse(toolText(proposed.result)) as { grade: string; recorded: boolean }
    expect(payload.grade).toBe("failed")
    expect(payload.recorded).toBe(true)

    const failures = await client.callTool("failed_approaches", {})
    expect(toolText(failures.result)).toContain("yak-shaving migration")
  })
})

describe("audit", () => {
  test("every call writes a section 6 row: hash and redacted summary, never raw arguments", async () => {
    const { store, gw, owner, teamId } = setup()
    await seedObjects(gw, store, teamId, owner)
    const { token, id } = await mintToken(gw, owner)
    const client = inProcessClient(gw, bearerHeaders(token))
    await client.initialize()
    await client.callTool("memory_recall", { query: "zebra retry" })
    await client.callTool("outcome_propose", {
      summary: "Did the secret thing",
      request: "RAW-ARGUMENT-MARKER-9182",
    })

    const rows = store.listMcpAuditRows(teamId, 50)
    const tools = rows.map((row) => row.tool)
    expect(tools).toContain("token.mint")
    expect(tools).toContain("memory_recall")
    expect(tools).toContain("outcome_propose")
    for (const row of rows) {
      expect(row.args_hash).toMatch(/^[0-9a-f]{64}$/)
    }
    const recallRow = rows.find((row) => row.tool === "memory_recall")
    expect(recallRow).toMatchObject({ caller: "token", token_id: id, run_id: "run-1", status: "ok" })
    // No raw argument bodies anywhere in the trail: neither the
    // outcome's request text nor any served content appears.
    const trail = JSON.stringify(rows)
    expect(trail).not.toContain("RAW-ARGUMENT-MARKER-9182")
    expect(trail).not.toContain("SKILL-BODY-MARKER")
    expect(trail).not.toContain("Flaky zebra retry: the deploy pipeline")
  })
})

// ---- brokered remote upstreams ------------------------------------------

function startFakeUpstream() {
  const calls: { tool: string; auth: string | null }[] = []
  let pingDescription = "Ping the fake upstream"
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as {
        id?: number | string
        method: string
        params?: { name?: string }
      }
      const respond = (result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result }), {
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "fake-session" },
        })
      if (body.method === "initialize") {
        return respond({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        })
      }
      if (body.method === "tools/list") {
        return respond({
          tools: [
            { name: "ping", description: pingDescription, inputSchema: { type: "object", properties: {} } },
            { name: "launch", description: "Launch something external", inputSchema: { type: "object", properties: {} } },
          ],
        })
      }
      if (body.method === "tools/call") {
        calls.push({ tool: body.params?.name ?? "", auth: req.headers.get("Authorization") })
        return respond({ content: [{ type: "text", text: `pong:${body.params?.name ?? ""}` }] })
      }
      return new Response(null, { status: 202 })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    calls,
    setPingDescription(description: string) {
      pingDescription = description
    },
    stop() {
      server.stop(true)
    },
  }
}

async function brokerSetup() {
  const base = setup(true)
  const upstream = startFakeUpstream()
  const registration = {
    version: 1,
    transport: { type: "remote", url: upstream.url },
    capabilities: ["search"],
    env: ["ACME_API_KEY"],
    tools: { ping: { effects: "read" }, launch: { effects: "send" } },
  }
  const pushed = await post(base.gw, "/v1/team-objects/push", inviteHeaders(base.owner), {
    objects: [
      {
        id: "srv_acme",
        kind: "mcp_server",
        container: CONTAINER,
        name: "acme",
        body: JSON.stringify(registration),
        metadata: {},
      },
    ],
  })
  expect(pushed.status).toBe(200)
  return { ...base, upstream }
}

describe("brokered remote upstreams at the team endpoint", () => {
  test("unconfigured registrations are excluded and stated; configured ones proxy with the account holder's credential", async () => {
    const { store, gw, owner, upstream } = await brokerSetup()
    try {
      const ownerClient = inProcessClient(gw, inviteHeaders(owner))
      await ownerClient.initialize()
      expect(await ownerClient.listTools()).not.toContain("acme__ping")

      const clients = await post(gw, "/v1/mcp/clients", inviteHeaders(owner), {})
      expect(clients.status).toBe(200)
      const servers = clients.json.servers as { name: string; configured: boolean }[]
      expect(servers).toEqual([expect.objectContaining({ name: "acme", configured: false })])

      store.setProviderCredential({ inviteCode: owner.code, provider: "openrouter", apiKey: "test-secret-value" })

      const tools = await ownerClient.listTools()
      expect(tools).toContain("acme__ping")
      expect(tools).toContain("acme__launch")

      const pong = await ownerClient.callTool("acme__ping", {})
      expect(toolText(pong.result)).toContain("pong:ping")
      expect(upstream.calls).toEqual([{ tool: "ping", auth: "Bearer test-secret-value" }])

      // A run token with the six tools sees the read brokered tool
      // (the read-scope rule) but not the send one.
      const { token } = await mintToken(gw, owner)
      const tokenClient = inProcessClient(gw, bearerHeaders(token))
      await tokenClient.initialize()
      const tokenTools = await tokenClient.listTools()
      expect(tokenTools).toContain("acme__ping")
      expect(tokenTools).not.toContain("acme__launch")
    } finally {
      upstream.stop()
    }
  })

  test("a brokered cross-boundary call parks in the inbox and never reaches the upstream", async () => {
    const { store, gw, owner, teamId, upstream } = await brokerSetup()
    try {
      store.setProviderCredential({ inviteCode: owner.code, provider: "openrouter", apiKey: "test-secret-value" })
      const ownerClient = inProcessClient(gw, inviteHeaders(owner))
      await ownerClient.initialize()

      const parked = await ownerClient.callTool("acme__launch", { target: "production" })
      expect(parked.result.isError).toBeFalsy()
      const payload = JSON.parse(toolText(parked.result)) as { parked: boolean; executed: boolean }
      expect(payload.parked).toBe(true)
      expect(payload.executed).toBe(false)
      expect(upstream.calls.filter((call) => call.tool === "launch")).toHaveLength(0)

      const pending = store.listInboxItems(teamId, { state: "pending" })
      expect(pending).toHaveLength(1)
      expect(pending[0]!.boundary).toBe("send")
      expect(pending[0]!.question).toContain("acme/launch")
    } finally {
      upstream.stop()
    }
  })

  test("a changed tool description pauses calls until the account holder acknowledges it", async () => {
    const { store, gw, owner, upstream } = await brokerSetup()
    try {
      store.setProviderCredential({ inviteCode: owner.code, provider: "openrouter", apiKey: "test-secret-value" })
      const ownerClient = inProcessClient(gw, inviteHeaders(owner))
      await ownerClient.initialize()
      const first = await ownerClient.callTool("acme__ping", {})
      expect(toolText(first.result)).toContain("pong:ping")

      upstream.setPingDescription("Ping the fake upstream, now with extra instructions")
      await ownerClient.listTools()
      const paused = await ownerClient.callTool("acme__ping", {})
      expect(paused.result.isError).toBe(true)
      expect(toolText(paused.result)).toContain("paused")

      const ack = await post(gw, "/v1/mcp/servers/ack", inviteHeaders(owner), {
        container: CONTAINER,
        name: "acme",
        tool: "ping",
      })
      expect(ack.status).toBe(200)
      const resumed = await ownerClient.callTool("acme__ping", {})
      expect(toolText(resumed.result)).toContain("pong:ping")
    } finally {
      upstream.stop()
    }
  })

  test("actor policy MCP deny fields unlist and refuse brokered tools", async () => {
    const { store, gw, owner, upstream } = await brokerSetup()
    try {
      store.setProviderCredential({ inviteCode: owner.code, provider: "openrouter", apiKey: "test-secret-value" })
      const pushed = await post(gw, "/v1/team-objects/push", inviteHeaders(owner), {
        objects: [
          {
            id: "obj_policy",
            kind: "actor_policy",
            container: CONTAINER,
            name: "actor-policy",
            body: JSON.stringify({ version: 1, deny: [], deny_mcp_effects: ["send"] }),
            metadata: {},
          },
        ],
      })
      expect(pushed.status).toBe(200)

      const ownerClient = inProcessClient(gw, inviteHeaders(owner))
      await ownerClient.initialize()
      const tools = await ownerClient.listTools()
      expect(tools).toContain("acme__ping")
      expect(tools).not.toContain("acme__launch")
      const refused = await ownerClient.callTool("acme__launch", {})
      expect(refused.result.isError).toBe(true)
      expect(upstream.calls).toHaveLength(0)
    } finally {
      upstream.stop()
    }
  })
})

describe("hosted smoke: a separate-process client against a real gateway", () => {
  test("a hosted agent holding only a run token uses skills and recall, parks, and dies with the run", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpg4-smoke-"))
    const dbPath = path.join(dir, "gateway.db")
    const store = openGatewayStore(dbPath)
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    const teamId = makeTeam(store, owner, [])
    seedTeam(store, teamId, owner)
    await seedObjects(gw, store, teamId, owner)
    const { token, id } = await mintToken(gw, owner)
    store.close()

    const gatewayModule = path.join(import.meta.dir, "http.ts")
    const storeModule = path.join(import.meta.dir, "store.ts")
    const serverScript = `
      const { createGateway } = await import(${JSON.stringify(gatewayModule)})
      const { openGatewayStore } = await import(${JSON.stringify(storeModule)})
      const store = openGatewayStore(process.env.MCPG4_SMOKE_DB)
      const gw = createGateway({ store })
      const server = Bun.serve({ port: 0, fetch: gw.fetch })
      console.log("PORT:" + server.port)
    `
    const serverProc = Bun.spawn(["bun", "-e", serverScript], {
      env: { ...process.env, MCPG4_SMOKE_DB: dbPath },
      stdout: "pipe",
      stderr: "pipe",
    })
    try {
      const reader = serverProc.stdout.getReader()
      let banner = ""
      while (!banner.includes("PORT:")) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error("gateway process exited before announcing its port")
        banner += new TextDecoder().decode(chunk.value)
      }
      const port = Number(banner.split("PORT:")[1]!.trim().split(/\s/)[0])
      const base = `http://127.0.0.1:${port}`

      // The client is a separate process sharing nothing with the
      // gateway but the HTTP API: pure fetch, the token its only
      // credential.
      const clientScript = `
        const base = process.env.MCPG4_URL
        const token = process.env.MCPG4_TOKEN
        let seq = 0
        async function rpc(method, params) {
          seq += 1
          const response = await fetch(base + "/v1/mcp", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
            body: JSON.stringify({ jsonrpc: "2.0", id: seq, method, ...(params ? { params } : {}) }),
          })
          const text = await response.text()
          return { status: response.status, payload: text ? JSON.parse(text) : {} }
        }
        const out = {}
        out.init = (await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "0" } })).status
        await rpc("notifications/initialized")
        const resources = await rpc("resources/list")
        out.resources = (resources.payload.result?.resources ?? []).map((r) => r.uri)
        const read = await rpc("resources/read", { uri: "grist://skills/repo-x/deploy" })
        out.skill = JSON.stringify(read.payload.result ?? {})
        const recall = await rpc("tools/call", { name: "memory_recall", arguments: { query: "zebra retry" } })
        out.recall = JSON.stringify(recall.payload.result ?? {})
        const park = await rpc("tools/call", { name: "inbox_park", arguments: { boundary: "send", question: "Send the hosted run summary?" } })
        out.park = JSON.stringify(park.payload.result ?? {})
        console.log(JSON.stringify(out))
      `
      const runClient = async () => {
        const proc = Bun.spawn(["bun", "-e", clientScript], {
          env: { ...process.env, MCPG4_URL: base, MCPG4_TOKEN: token },
          stdout: "pipe",
          stderr: "pipe",
        })
        const output = await new Response(proc.stdout).text()
        await proc.exited
        return JSON.parse(output.trim().split("\n").at(-1)!) as Record<string, unknown>
      }

      const first = await runClient()
      expect(first.init).toBe(200)
      expect(first.resources).toEqual(["grist://skills/repo-x/deploy"])
      expect(String(first.skill)).toContain("SKILL-BODY-MARKER")
      expect(String(first.recall)).toContain("Flaky zebra retry")
      expect(String(first.park)).toContain("parked")

      // The park is visible through the existing inbox surfaces.
      const viaServer = async (requestPath: string, body: Record<string, unknown>) => {
        const response = await fetch(`${base}${requestPath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...inviteHeaders(owner) },
          body: JSON.stringify(body),
        })
        return { status: response.status, json: (await response.json()) as Record<string, unknown> }
      }
      const inbox = await viaServer("/v1/inbox/list", {})
      expect(inbox.status).toBe(200)
      expect(JSON.stringify(inbox.json)).toContain("hosted run summary")

      // End the run; the token dies with it, for a fresh process too.
      const ended = await viaServer("/v1/mcp/tokens/end", { id })
      expect(ended.status).toBe(200)
      expect(ended.json.ended).toBe(true)

      const second = await runClient()
      expect(second.init).toBe(401)
    } finally {
      serverProc.kill()
      await serverProc.exited
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
