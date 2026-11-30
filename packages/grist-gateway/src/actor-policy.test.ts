import { describe, expect, test } from "bun:test"
import { actorPolicyDenial, parseActorPolicy } from "./actor-policy.js"
import { createGateway } from "./http.js"
import { openGatewayStore } from "./store.js"

/**
 * S-UNI5 — per-container actor policy (UNI spec §9). The semantics
 * under test: the policy is a filesystem object (kind actor_policy,
 * one canonical chain per container) admitted like any other object,
 * except changing it is an account-holder action gated to the team
 * owner or a container admin, exactly the ACL-grant bar; the claim
 * path for unattended runs refuses a denied effective actor (the
 * request target's agent, or a binding bot's agent) with the
 * actor_denied refusal and its audit row; and the cross-actor run
 * trail reads graded outcomes and queue runs as one list, filtered
 * by the same container access rules as everything else.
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

const ADAPTER = {
  tier: "local_cli",
  driver: "claude_code",
  cost_class: "metered_api",
  capabilities: ["code.edit"],
}

function policyObject(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "pol_1",
    kind: "actor_policy",
    container: CONTAINER,
    name: "actor-policy",
    body: JSON.stringify({ version: 1, deny: ["fixer"] }),
    metadata: {},
    ...overrides,
  }
}

function registrationObject(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "def_1",
    kind: "agent_definition",
    container: CONTAINER,
    name: "fixer",
    body: "You are a CI fixer. Work from the failing check output; prove the fix with tests.",
    metadata: { adapter: ADAPTER },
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
      target: { environment: "sandbox", prompt_template: "Investigate the failing CI run." },
      envelope: ENVELOPE,
      enabled: true,
    }),
    metadata: {},
    ...overrides,
  }
}

function botObject(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "bot_1",
    kind: "bot",
    container: CONTAINER,
    name: "ci-bot",
    body: JSON.stringify({
      version: 1,
      agent: "fixer",
      standing_instructions: "Keep CI green on main. Fix failures; never retry a failed approach.",
      triggers: [{ kind: "listener", name: "ci-failure" }],
      environment: { kind: "sandbox", name: "ci-box" },
      envelope: ENVELOPE,
      enabled: true,
    }),
    metadata: {},
    ...overrides,
  }
}

function pushResults(res: CallResult): { id: string | null; result: string; reason?: string }[] {
  return res.json.results as { id: string | null; result: string; reason?: string }[]
}

async function pushObjects(
  gw: Gateway,
  code: string | undefined,
  objects: Record<string, unknown>[],
  headers?: Record<string, string>,
): Promise<CallResult> {
  return post(gw, "/v1/team-objects/push", code, { objects }, headers)
}

function setup() {
  const store = openGatewayStore()
  const gw = createGateway({ store })
  const owner = makeAccount(store, "uid_owner")
  const member = makeAccount(store, "uid_member")
  const teamId = makeTeam(store, owner, [member])
  store.setListenerCeiling(teamId, CEILING)
  return { store, gw, owner, member, teamId }
}

describe("actor policy parsing (UNI spec §9)", () => {
  test("deny, allowlist and cap parse; defaults are permissive", () => {
    expect(parseActorPolicy(JSON.stringify({ version: 1, deny: ["fixer"] }))).toEqual({
      version: 1,
      deny: ["fixer"],
    })
    expect(
      parseActorPolicy(JSON.stringify({ allow: ["fixer"], deny: [], metered_cap_usd: 12.5 })),
    ).toEqual({ version: 1, allow: ["fixer"], deny: [], metered_cap_usd: 12.5 })
    expect(parseActorPolicy(JSON.stringify({}))).toEqual({ version: 1, deny: [] })
  })

  test("shape failures return undefined", () => {
    expect(parseActorPolicy("not json")).toBeUndefined()
    expect(parseActorPolicy(JSON.stringify({ version: 2 }))).toBeUndefined()
    expect(parseActorPolicy(JSON.stringify({ deny: ["Not A Name"] }))).toBeUndefined()
    expect(parseActorPolicy(JSON.stringify({ deny: ["fixer", "fixer"] }))).toBeUndefined()
    expect(parseActorPolicy(JSON.stringify({ metered_cap_usd: -1 }))).toBeUndefined()
    expect(parseActorPolicy(JSON.stringify({ metered_cap_usd: "5" }))).toBeUndefined()
  })

  test("denial: deny wins, an allowlist excludes the unlisted, no policy text for the allowed", () => {
    const policy = parseActorPolicy(JSON.stringify({ allow: ["fixer"], deny: ["fixer", "rogue"] }))
    if (!policy) throw new Error("policy should parse")
    expect(actorPolicyDenial(policy, "fixer")).toContain("denied by team policy")
    expect(actorPolicyDenial(policy, "rogue")).toContain("denied by team policy")
    const allowlist = parseActorPolicy(JSON.stringify({ allow: ["fixer"] }))
    if (!allowlist) throw new Error("policy should parse")
    expect(actorPolicyDenial(allowlist, "fixer")).toBeUndefined()
    expect(actorPolicyDenial(allowlist, "other")).toContain("allowlist")
  })
})

describe("actor policy admission and RBAC (UNI spec §9)", () => {
  test("the owner publishes a policy; it is stored and readable through the store", async () => {
    const s = setup()
    const res = await pushObjects(s.gw, s.owner.code, [policyObject()])
    expect(pushResults(res)).toEqual([{ id: "pol_1", result: "stored" }])
    expect(s.store.getActorPolicy(s.teamId, CONTAINER)).toEqual({ version: 1, deny: ["fixer"] })
  })

  test("a policy under any other chain name, or with a bad body, is rejected", async () => {
    const s = setup()
    const named = await pushObjects(s.gw, s.owner.code, [policyObject({ name: "other-policy" })])
    expect(pushResults(named)).toEqual([{ id: "pol_1", result: "rejected", reason: "invalid_policy_name" }])
    const bad = await pushObjects(s.gw, s.owner.code, [
      policyObject({ id: "pol_2", body: JSON.stringify({ deny: ["fixer", "fixer"] }) }),
    ])
    expect(pushResults(bad)).toEqual([{ id: "pol_2", result: "rejected", reason: "invalid_schema" }])
  })

  test("a plain member cannot change policy; a container admin can", async () => {
    const s = setup()
    const byMember = await pushObjects(s.gw, s.member.code, [policyObject()])
    expect(pushResults(byMember)).toEqual([{ id: "pol_1", result: "rejected", reason: "not_authorized" }])
    const grant = await post(s.gw, "/v1/team-objects/acl/grant", s.owner.code, {
      container: CONTAINER,
      user_id: s.member.userId,
      access: "admin",
    })
    expect(grant.status).toBe(200)
    const byAdmin = await pushObjects(s.gw, s.member.code, [policyObject()])
    expect(pushResults(byAdmin)).toEqual([{ id: "pol_1", result: "stored" }])
  })

  test("a delegated API key cannot change policy, even the account holder's own", async () => {
    const s = setup()
    const minted = s.store.createApiKey({ inviteCode: s.owner.code, name: "agent" })
    if (!minted) throw new Error("key mint failed")
    const res = await pushObjects(s.gw, undefined, [policyObject()], {
      "X-Grist-Api-Key": minted.secret,
    })
    expect(pushResults(res)).toEqual([
      { id: "pol_1", result: "rejected", reason: "policy_change_requires_account_auth" },
    ])
  })

  test("two members share one registration and the policy through team sync", async () => {
    const s = setup()
    await pushObjects(s.gw, s.owner.code, [registrationObject(), policyObject()])
    const pull = await post(s.gw, "/v1/team-objects/pull", s.member.code, { since_seq: 0 })
    expect(pull.status).toBe(200)
    const objects = pull.json.objects as Record<string, unknown>[]
    const kinds = objects.map((object) => object.kind).sort()
    expect(kinds).toEqual(["actor_policy", "agent_definition"])
    const registration = objects.find((object) => object.kind === "agent_definition")
    expect(registration?.name).toBe("fixer")
  })
})

describe("claim governance (UNI spec §9)", () => {
  function enqueueRun(s: ReturnType<typeof setup>, target: Record<string, unknown>): string {
    const request = s.store.enqueueListenerRun({
      teamId: s.teamId,
      listenerId: "lis_1",
      listenerName: "ci-failure",
      creatorUid: s.owner.uid,
      creatorUserId: s.owner.userId,
      source: "github",
      deliveryId: `delivery-${Math.random()}`,
      eventKind: "ci_failure",
      eventSummary: { repo: "acme/widgets" },
      payloadDigest: "digest",
      target,
      envelope: ENVELOPE,
      expiresAt: Date.now() + 60 * 60 * 1000,
    })
    return request.id
  }

  async function claim(s: ReturnType<typeof setup>, requestId: string): Promise<CallResult> {
    return post(s.gw, "/v1/listeners/requests/claim", s.member.code, { request_id: requestId })
  }

  test("a listener run targeting a denied actor is refused at claim, with its audit row", async () => {
    const s = setup()
    await pushObjects(s.gw, s.owner.code, [registrationObject(), listenerObject(), policyObject()])
    const requestId = enqueueRun(s, { environment: "sandbox", agent: "fixer" })
    const res = await claim(s, requestId)
    expect(res.status).toBe(200)
    expect(res.json.claimed).toBe(false)
    expect(res.json.reason).toBe("actor_denied")
    const refused = s.store
      .teamMemoryAudit(s.teamId)
      .filter((row) => row.action === "refused_cap" && row.entry_id === requestId)
    expect(refused).toHaveLength(1)
    expect(refused[0]?.detail).toBe("actor_denied")
    const list = await post(s.gw, "/v1/listeners/requests/list", s.owner.code, {})
    const row = (list.json.requests as Record<string, unknown>[]).find((r) => r.id === requestId)
    expect(row?.state).toBe("refused")
  })

  test("a bot whose agent is denied refuses the fire the same way", async () => {
    const s = setup()
    await pushObjects(s.gw, s.owner.code, [
      registrationObject(),
      listenerObject(),
      botObject(),
      policyObject(),
    ])
    const requestId = enqueueRun(s, { environment: "sandbox" })
    const res = await claim(s, requestId)
    expect(res.json.claimed).toBe(false)
    expect(res.json.reason).toBe("actor_denied")
  })

  test("an allowed actor claims, and the claim carries the bot binding", async () => {
    const s = setup()
    await pushObjects(s.gw, s.owner.code, [registrationObject(), listenerObject(), botObject()])
    const requestId = enqueueRun(s, { environment: "sandbox" })
    const res = await claim(s, requestId)
    expect(res.json.claimed).toBe(true)
    const request = res.json.request as Record<string, unknown>
    expect(request.bot).toEqual({
      name: "ci-bot",
      agent: "fixer",
      environment: { kind: "sandbox", name: "ci-box" },
    })
  })

  test("a denied name that is not a registration does not refuse a native run", async () => {
    const s = setup()
    // No registration named fixer exists: the listener's agent
    // target is a native agent name, and policy governs registered
    // actors only.
    await pushObjects(s.gw, s.owner.code, [listenerObject(), policyObject()])
    const requestId = enqueueRun(s, { environment: "sandbox", agent: "fixer" })
    const res = await claim(s, requestId)
    expect(res.json.claimed).toBe(true)
  })
})

describe("cross-actor run trail (UNI spec §9)", () => {
  async function seedGraded(s: ReturnType<typeof setup>) {
    const push = await post(s.gw, "/v1/team-memory/push", s.owner.code, {
      entries: [
        {
          id: "mem_ext",
          content: "Verified change: fixer repaired the CI config.",
          container: CONTAINER,
          outcome: "tests_passed",
          metadata: {
            kind: "verified_change",
            actor: "fixer",
            grade: "verified",
            signature: "src/ci.ts|bun test",
            cost_class: "metered_api",
            cost_usd: "1.25",
            input_tokens: "1200",
            output_tokens: "300",
          },
        },
        {
          id: "mem_native",
          content: "Native run: the check suite passed after the fix.",
          container: CONTAINER,
          outcome: "tests_passed",
          metadata: { signature: "src/a.ts|bun test" },
        },
      ],
    })
    expect(push.status).toBe(200)
  }

  test("one trail spans an external graded run, a native run and a queue run", async () => {
    const s = setup()
    await pushObjects(s.gw, s.owner.code, [listenerObject()])
    await seedGraded(s)
    const request = s.store.enqueueListenerRun({
      teamId: s.teamId,
      listenerId: "lis_1",
      listenerName: "ci-failure",
      creatorUid: s.owner.uid,
      creatorUserId: s.owner.userId,
      source: "github",
      deliveryId: "delivery-trail",
      eventKind: "ci_failure",
      eventSummary: { repo: "acme/widgets" },
      payloadDigest: "digest",
      target: { environment: "sandbox" },
      envelope: ENVELOPE,
      expiresAt: Date.now() + 60 * 60 * 1000,
    })
    const res = await post(s.gw, "/v1/team-objects/runs", s.member.code, {})
    expect(res.status).toBe(200)
    const runs = res.json.runs as Record<string, unknown>[]
    const external = runs.find((run) => run.actor === "fixer")
    expect(external).toMatchObject({
      container: CONTAINER,
      source: "graded",
      external: true,
      grade: "verified",
      cost_usd: 1.25,
      input_tokens: 1200,
      output_tokens: 300,
    })
    const native = runs.find((run) => run.source === "graded" && run.external === false)
    expect(native?.actor).toBe("native")
    expect(native?.grade).toBe("verified")
    const queued = runs.find((run) => run.source === "listener")
    expect(queued?.actor).toBe("native")
    expect(queued?.state).toBe("queued")
    expect(queued?.label).toBe("ci-failure")
    expect(request.id).toBeTruthy()

    const scoped = await post(s.gw, "/v1/team-objects/runs", s.member.code, { container: "elsewhere" })
    expect(scoped.json.runs).toEqual([])
  })

  test("an ACL on the container hides its runs from a member without a grant", async () => {
    const s = setup()
    const third = makeAccount(s.store, "uid_third")
    const added = s.store.addTeamMember({ teamId: s.teamId, actorUid: s.owner.uid, targetUserId: third.userId })
    expect(added.ok).toBe(true)
    await seedGraded(s)
    // Any grant creates the container's ACL; from then on, members
    // without a grant hold no access to the container at all.
    const grant = await post(s.gw, "/v1/team-objects/acl/grant", s.owner.code, {
      container: CONTAINER,
      user_id: third.userId,
      access: "read",
    })
    expect(grant.status).toBe(200)
    const res = await post(s.gw, "/v1/team-objects/runs", s.member.code, {})
    expect(res.json.runs).toEqual([])
    const ownerView = await post(s.gw, "/v1/team-objects/runs", s.owner.code, {})
    expect((ownerView.json.runs as unknown[]).length).toBe(2)
  })
})
