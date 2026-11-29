import { describe, expect, test } from "bun:test"
import { createGateway } from "./http.js"
import { parseBotDefinition } from "./bots.js"
import { openGatewayStore } from "./store.js"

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

function makeTeam(store: Store, owner: Account, members: Account[], name = "Core"): string {
  const created = store.createTeam({ ownerUid: owner.uid, name })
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
  headers?: Record<string, string>,
): Promise<CallResult> {
  const response = await gw.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(code ? { "X-Grist-Invite": code } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

const CEILING = { max_runs_per_day: 20, max_spend_per_day_usd: 25, max_spend_per_run_usd: 5 }
const ENVELOPE = { max_runs_per_day: 10, max_spend_per_day_usd: 10, max_spend_per_run_usd: 2 }
const CONTAINER = "repo-x"

function botDefinition(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    version: 1,
    agent: "fixer",
    standing_instructions: "Keep CI green on main. Fix failures; never retry a failed approach.",
    triggers: [{ kind: "listener", name: "ci-failure" }],
    environment: { kind: "sandbox", name: "ci-box" },
    envelope: ENVELOPE,
    enabled: false,
    ...overrides,
  }
}

function botObject(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "bot_1",
    kind: "bot",
    container: CONTAINER,
    name: "ci-bot",
    body: JSON.stringify(botDefinition()),
    metadata: {},
    ...overrides,
  }
}

function agentDefinitionObject(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "def_1",
    kind: "agent_definition",
    container: CONTAINER,
    name: "fixer",
    body: "You are a CI fixer. Work from the failing check output; prove the fix with tests.",
    metadata: {},
    ...overrides,
  }
}

function listenerObject(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "lis_1",
    kind: "listener",
    container: CONTAINER,
    name: "ci-failure",
    body: JSON.stringify({
      version: 1,
      trigger: { source: "github", event: "ci_failure" },
      filter: { repo: "acme/widgets", workflow: "CI", branch: "main" },
      envelope: ENVELOPE,
      enabled: false,
    }),
    metadata: {},
    ...overrides,
  }
}

async function pushObjects(
  gw: Gateway,
  code: string,
  objects: Record<string, unknown>[],
  headers?: Record<string, string>,
): Promise<CallResult> {
  return post(gw, "/v1/team-objects/push", code, { objects }, headers)
}

function pushResults(res: CallResult): { id: string | null; result: string; reason?: string }[] {
  return res.json.results as { id: string | null; result: string; reason?: string }[]
}

/** A team whose filesystem already holds the pieces a bot composes:
 * the `fixer` agent definition and the `ci-failure` listener, both in
 * the bot's container. Optionally with a listener ceiling set. */
function botSetup(withCeiling = true) {
  const store = openGatewayStore()
  const gw = createGateway({ store })
  const owner = makeAccount(store, "uid_owner")
  const member = makeAccount(store, "uid_member")
  const teamId = makeTeam(store, owner, [member])
  if (withCeiling) store.setListenerCeiling(teamId, CEILING)
  return { store, gw, owner, member, teamId }
}

async function pushPieces(setup: ReturnType<typeof botSetup>): Promise<void> {
  const res = await pushObjects(setup.gw, setup.owner.code, [
    agentDefinitionObject(),
    listenerObject(),
  ])
  expect(pushResults(res)).toEqual([
    { id: "def_1", result: "stored" },
    { id: "lis_1", result: "stored" },
  ])
}

describe("bot definition parsing (bot spec v1 §4)", () => {
  test("a complete definition parses, with enabled defaulting to false", () => {
    const parsed = parseBotDefinition(JSON.stringify(botDefinition()))
    if (!parsed) throw new Error("definition should parse")
    expect(parsed.agent).toBe("fixer")
    expect(parsed.triggers).toEqual([{ kind: "listener", name: "ci-failure" }])
    expect(parsed.environment).toEqual({ kind: "sandbox", name: "ci-box" })
    expect(parsed.envelope).toEqual(ENVELOPE)
    expect(parsed.enabled).toBe(false)
    // An empty trigger list is a valid, inert bot.
    const inert = parseBotDefinition(JSON.stringify(botDefinition({ triggers: [] })))
    expect(inert?.triggers).toEqual([])
  })

  test("shape failures return undefined", () => {
    expect(parseBotDefinition("not json")).toBeUndefined()
    // The agent must be an object name.
    expect(
      parseBotDefinition(JSON.stringify(botDefinition({ agent: "Not A Name" }))),
    ).toBeUndefined()
    // Standing instructions are required and capped.
    expect(
      parseBotDefinition(JSON.stringify(botDefinition({ standing_instructions: "" }))),
    ).toBeUndefined()
    expect(
      parseBotDefinition(
        JSON.stringify(botDefinition({ standing_instructions: "x".repeat(8193) })),
      ),
    ).toBeUndefined()
    // Triggers bind listeners and workflows only.
    expect(
      parseBotDefinition(
        JSON.stringify(botDefinition({ triggers: [{ kind: "schedule", name: "nightly" }] })),
      ),
    ).toBeUndefined()
    // The environment kind is one of the two shipped kinds.
    expect(
      parseBotDefinition(
        JSON.stringify(botDefinition({ environment: { kind: "cloud", name: "box" } })),
      ),
    ).toBeUndefined()
    // The envelope is required, with no defaults that spend (D16).
    const noEnvelope = botDefinition()
    delete noEnvelope.envelope
    expect(parseBotDefinition(JSON.stringify(noEnvelope))).toBeUndefined()
    expect(
      parseBotDefinition(
        JSON.stringify(
          botDefinition({
            envelope: { max_runs_per_day: 5, max_spend_per_day_usd: 10, max_spend_per_run_usd: 20 },
          }),
        ),
      ),
    ).toBeUndefined()
  })
})

describe("bot admission (bot spec v1 §4/§7)", () => {
  test("a disabled bot referencing an existing agent and listener pushes, pulls, and counts", async () => {
    const setup = botSetup()
    await pushPieces(setup)
    const res = await pushObjects(setup.gw, setup.member.code, [botObject()])
    expect(pushResults(res)).toEqual([{ id: "bot_1", result: "stored" }])

    const pulled = await post(setup.gw, "/v1/team-objects/pull", setup.member.code, {
      since_seq: 0,
      kinds: ["bot"],
    })
    const objects = pulled.json.objects as { id: string; kind: string }[]
    expect(objects.map((o) => o.id)).toEqual(["bot_1"])
    expect(objects[0]?.kind).toBe("bot")
    expect(setup.store.teamObjectCounts(setup.teamId).byKind.bot).toBe(1)
    const audit = setup.store
      .teamMemoryAudit(setup.teamId)
      .filter((row) => row.kind === "bot")
    expect(audit.map((row) => row.action)).toContain("store")
  })

  test("an unresolvable agent reference is rejected: agent_not_found", async () => {
    const setup = botSetup()
    // The listener exists; the agent definition does not.
    await pushObjects(setup.gw, setup.owner.code, [listenerObject()])
    const res = await pushObjects(setup.gw, setup.owner.code, [botObject()])
    expect(pushResults(res)).toEqual([
      { id: "bot_1", result: "rejected", reason: "agent_not_found" },
    ])
  })

  test("an agent definition in another container does not resolve", async () => {
    const setup = botSetup()
    await pushObjects(setup.gw, setup.owner.code, [
      agentDefinitionObject({ container: "other-repo" }),
      listenerObject(),
    ])
    const res = await pushObjects(setup.gw, setup.owner.code, [botObject()])
    expect(pushResults(res)).toEqual([
      { id: "bot_1", result: "rejected", reason: "agent_not_found" },
    ])
  })

  test("an unresolvable trigger reference is rejected: trigger_not_found", async () => {
    const setup = botSetup()
    await pushObjects(setup.gw, setup.owner.code, [agentDefinitionObject()])
    const missingListener = await pushObjects(setup.gw, setup.owner.code, [botObject()])
    expect(pushResults(missingListener)).toEqual([
      { id: "bot_1", result: "rejected", reason: "trigger_not_found" },
    ])
    const missingWorkflow = await pushObjects(setup.gw, setup.owner.code, [
      botObject({
        body: JSON.stringify(
          botDefinition({ triggers: [{ kind: "workflow", name: "nightly-deps" }] }),
        ),
      }),
    ])
    expect(pushResults(missingWorkflow)).toEqual([
      { id: "bot_1", result: "rejected", reason: "trigger_not_found" },
    ])
  })

  test("a malformed definition body is rejected as invalid_schema", async () => {
    const setup = botSetup()
    await pushPieces(setup)
    const res = await pushObjects(setup.gw, setup.owner.code, [
      botObject({ body: JSON.stringify({ agent: "fixer" }) }),
    ])
    expect(pushResults(res)).toEqual([
      { id: "bot_1", result: "rejected", reason: "invalid_schema" },
    ])
  })

  test("an envelope above the team ceiling is rejected, enabled or not", async () => {
    const setup = botSetup()
    await pushPieces(setup)
    const greedy = botDefinition({
      envelope: { max_runs_per_day: 10, max_spend_per_day_usd: 100, max_spend_per_run_usd: 2 },
    })
    const res = await pushObjects(setup.gw, setup.owner.code, [
      botObject({ body: JSON.stringify(greedy) }),
    ])
    expect(pushResults(res)).toEqual([
      { id: "bot_1", result: "rejected", reason: "envelope_exceeds_ceiling" },
    ])
  })

  test("an enabled bot with no team ceiling is rejected: ceiling_required", async () => {
    const setup = botSetup(false)
    await pushPieces(setup)
    const enabled = await pushObjects(setup.gw, setup.owner.code, [
      botObject({ body: JSON.stringify(botDefinition({ enabled: true })) }),
    ])
    expect(pushResults(enabled)).toEqual([
      { id: "bot_1", result: "rejected", reason: "ceiling_required" },
    ])
    // A disabled (proposed) bot is admissible without a ceiling.
    const proposed = await pushObjects(setup.gw, setup.owner.code, [botObject()])
    expect(pushResults(proposed)).toEqual([{ id: "bot_1", result: "stored" }])
  })

  test("an API key can propose a bot but cannot enable one (D16)", async () => {
    const setup = botSetup()
    await pushPieces(setup)
    const minted = setup.store.createApiKey({ inviteCode: setup.owner.code, name: "agent" })
    if (!minted) throw new Error("key mint failed")
    const headers = { "X-Grist-Api-Key": minted.secret }
    const proposed = await pushObjects(setup.gw, "", [botObject()], headers)
    expect(pushResults(proposed)).toEqual([{ id: "bot_1", result: "stored" }])
    const enabling = await pushObjects(
      setup.gw,
      "",
      [
        botObject({
          id: "bot_2",
          supersedes: "bot_1",
          body: JSON.stringify(botDefinition({ enabled: true })),
        }),
      ],
      headers,
    )
    expect(pushResults(enabling)).toEqual([
      { id: "bot_2", result: "rejected", reason: "enabling_requires_account_auth" },
    ])
    // The account holder's own credential enables it — as the next
    // version of the proposed bot's chain.
    const byHolder = await pushObjects(setup.gw, setup.owner.code, [
      botObject({
        id: "bot_2",
        supersedes: "bot_1",
        body: JSON.stringify(botDefinition({ enabled: true })),
      }),
    ])
    expect(pushResults(byHolder)).toEqual([{ id: "bot_2", result: "stored" }])
  })

  test("an edit supersedes the head: pull serves the new version, list shows the chain", async () => {
    const setup = botSetup()
    await pushPieces(setup)
    await pushObjects(setup.gw, setup.owner.code, [botObject()])
    const edited = botDefinition({
      standing_instructions: "Keep CI green on main and release branches.",
    })
    const res = await pushObjects(setup.gw, setup.owner.code, [
      botObject({ id: "bot_2", supersedes: "bot_1", body: JSON.stringify(edited) }),
    ])
    expect(pushResults(res)).toEqual([{ id: "bot_2", result: "stored" }])

    const pulled = await post(setup.gw, "/v1/team-objects/pull", setup.owner.code, {
      since_seq: 0,
      kinds: ["bot"],
    })
    const objects = pulled.json.objects as { id: string }[]
    expect(objects.map((o) => o.id)).toEqual(["bot_2"])

    const listed = await post(setup.gw, "/v1/team-objects/list", setup.owner.code, {
      kind: "bot",
    })
    const rows = listed.json.objects as { id: string; is_head: boolean }[]
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.id === "bot_2")?.is_head).toBe(true)
    expect(rows.find((row) => row.id === "bot_1")?.is_head).toBe(false)
  })

  test("references never resolve across teams, and bots do not leak", async () => {
    const setup = botSetup()
    await pushPieces(setup)
    await pushObjects(setup.gw, setup.owner.code, [botObject()])

    const otherOwner = makeAccount(setup.store, "uid_other")
    makeTeam(setup.store, otherOwner, [], "Other")
    // The other team has no `fixer` of its own: the name existing in
    // another team's filesystem does not make the reference resolve.
    const foreign = await pushObjects(setup.gw, otherOwner.code, [botObject({ id: "bot_9" })])
    expect(pushResults(foreign)).toEqual([
      { id: "bot_9", result: "rejected", reason: "agent_not_found" },
    ])
    const pulled = await post(setup.gw, "/v1/team-objects/pull", otherOwner.code, {
      since_seq: 0,
      kinds: ["bot"],
    })
    expect(pulled.json.objects).toEqual([])
  })

  test("removing a bot tombstones it like any other object", async () => {
    const setup = botSetup()
    await pushPieces(setup)
    await pushObjects(setup.gw, setup.owner.code, [botObject()])
    const removed = await post(setup.gw, "/v1/team-objects/remove", setup.owner.code, {
      id: "bot_1",
    })
    expect(removed.status).toBe(200)
    const pulled = await post(setup.gw, "/v1/team-objects/pull", setup.owner.code, {
      since_seq: 0,
      kinds: ["bot"],
    })
    expect(pulled.json.objects).toEqual([])
    expect(pulled.json.tombstones).toEqual(["bot_1"])
    const listed = await post(setup.gw, "/v1/team-objects/list", setup.owner.code, {
      kind: "bot",
    })
    const rows = listed.json.objects as { id: string; status: string }[]
    expect(rows.find((row) => row.id === "bot_1")?.status).toBe("archived")
  })
})
