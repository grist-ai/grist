import { describe, expect, test } from "bun:test"
import { createGateway } from "./http.js"
import { openGatewayStore } from "./store.js"

/**
 * Per-container RBAC (S-FS4a, S-FS4 spec §2). The semantics under test:
 * no ACL → membership is the whole access control (rule 1); an ACL
 * narrows membership and never widens it (rule 2); read < write <
 * admin (rule 3); memory reads follow the predicate but memory
 * capture is never gated (rule 4); the owner is always admin (rule
 * 5); every change is a kind `acl` audit row (rule 6). Enforcement is
 * proven at the HTTP surface the surfaces actually use, with store
 * reads where the trail and the access resolver are the subject.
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

async function call(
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

function skill(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "obj_1",
    kind: "skill",
    container: "repo-x",
    name: "deploy-check",
    body: "Verify the deploy: run the smoke suite, then check the health endpoint.",
    metadata: { description: "Pre-deploy verification checklist" },
    ...overrides,
  }
}

function memoryEntry(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "mem_1",
    content: "Run bun test from the package dir.",
    container: "repo-x",
    outcome: "tests_passed",
    metadata: { signature: "src/a.ts|bun test" },
    ...overrides,
  }
}

type Setup = {
  store: Store
  gw: Gateway
  owner: Account
  b: Account
  c: Account
  teamId: string
}

function setup(): Setup {
  const store = openGatewayStore()
  const gw = createGateway({ store })
  const owner = makeAccount(store, "uid_owner")
  const b = makeAccount(store, "uid_b")
  const c = makeAccount(store, "uid_c")
  const teamId = makeTeam(store, owner, [b, c])
  return { store, gw, owner, b, c, teamId }
}

async function grant(
  s: Setup,
  code: string,
  target: Account,
  access: string,
  container = "repo-x",
): Promise<CallResult> {
  return call(s.gw, "/v1/team-objects/acl/grant", code, {
    container,
    user_id: target.userId,
    access,
  })
}

async function pushSkill(s: Setup, code: string, overrides?: Record<string, unknown>): Promise<CallResult> {
  return call(s.gw, "/v1/team-objects/push", code, { objects: [skill(overrides)] })
}

function pushResults(res: CallResult): { id: string | null; result: string; reason?: string }[] {
  return res.json.results as { id: string | null; result: string; reason?: string }[]
}

function pulledIds(res: CallResult): string[] {
  return (res.json.objects as { id: string }[]).map((row) => row.id)
}

describe("per-container RBAC (S-FS4a)", () => {
  test("no ACL: the membership baseline is unchanged", async () => {
    const s = setup()
    expect(pushResults(await pushSkill(s, s.b.code))[0]?.result).toBe("stored")
    const pulled = await call(s.gw, "/v1/team-objects/pull", s.c.code, { since_seq: 0 })
    expect(pulledIds(pulled)).toEqual(["obj_1"])
    const acl = await call(s.gw, "/v1/team-objects/acl", s.c.code, { container: "repo-x" })
    expect(acl.status).toBe(200)
    expect(acl.json.grants).toEqual([])
    // No ACL: the caller's access is the baseline itself, spelled null.
    expect(acl.json.your_access).toBeNull()
    expect(acl.json.containers).toEqual(["repo-x"])
  })

  test("a read grant narrows: read pulls but cannot push; no grant cannot read at all", async () => {
    const s = setup()
    expect(pushResults(await pushSkill(s, s.owner.code))[0]?.result).toBe("stored")
    expect((await grant(s, s.owner.code, s.b, "read")).status).toBe(200)

    const bPull = await call(s.gw, "/v1/team-objects/pull", s.b.code, { since_seq: 0 })
    expect(pulledIds(bPull)).toEqual(["obj_1"])
    const bList = await call(s.gw, "/v1/team-objects/list", s.b.code, {})
    expect(pulledIds(bList)).toEqual(["obj_1"])

    const bPush = await pushSkill(s, s.b.code, { id: "obj_2", name: "release-check" })
    expect(pushResults(bPush)[0]).toEqual({
      id: "obj_2",
      result: "rejected",
      reason: "not_authorized",
    })

    // c holds no grant in an ACL'd container: nothing reads, and the
    // concealed object is named as a tombstone so a mirror holding it
    // would drop it.
    const cPull = await call(s.gw, "/v1/team-objects/pull", s.c.code, { since_seq: 0 })
    expect(pulledIds(cPull)).toEqual([])
    expect(cPull.json.tombstones).toContain("obj_1")
    const cList = await call(s.gw, "/v1/team-objects/list", s.c.code, {})
    expect(pulledIds(cList)).toEqual([])
  })

  test("a write grant pushes but cannot remove others' objects or edit the ACL", async () => {
    const s = setup()
    expect(pushResults(await pushSkill(s, s.owner.code))[0]?.result).toBe("stored")
    expect((await grant(s, s.owner.code, s.b, "write")).status).toBe(200)

    const own = await pushSkill(s, s.b.code, { id: "obj_2", name: "release-check" })
    expect(pushResults(own)[0]?.result).toBe("stored")

    const removeOthers = await call(s.gw, "/v1/team-objects/remove", s.b.code, { id: "obj_1" })
    expect(removeOthers.status).toBe(403)
    const editAcl = await grant(s, s.b.code, s.c, "read")
    expect(editAcl.status).toBe(403)

    // The author rule is untouched: b removes their own object.
    const removeOwn = await call(s.gw, "/v1/team-objects/remove", s.b.code, { id: "obj_2" })
    expect(removeOwn.status).toBe(200)
  })

  test("a container admin can edit the ACL and remove objects in it", async () => {
    const s = setup()
    expect(pushResults(await pushSkill(s, s.owner.code))[0]?.result).toBe("stored")
    expect((await grant(s, s.owner.code, s.b, "admin")).status).toBe(200)

    expect((await grant(s, s.b.code, s.c, "read")).status).toBe(200)
    const cPull = await call(s.gw, "/v1/team-objects/pull", s.c.code, { since_seq: 0 })
    expect(pulledIds(cPull)).toEqual(["obj_1"])

    const removed = await call(s.gw, "/v1/team-objects/remove", s.b.code, { id: "obj_1" })
    expect(removed.status).toBe(200)
  })

  test("the owner is admin even when an ACL omits them — and cannot be granted to", async () => {
    const s = setup()
    expect((await grant(s, s.owner.code, s.b, "read")).status).toBe(200)

    const view = await call(s.gw, "/v1/team-objects/acl", s.owner.code, { container: "repo-x" })
    expect(view.json.your_access).toBe("admin")
    expect(pushResults(await pushSkill(s, s.owner.code))[0]?.result).toBe("stored")
    const removed = await call(s.gw, "/v1/team-objects/remove", s.owner.code, { id: "obj_1" })
    expect(removed.status).toBe(200)

    const grantOwner = await grant(s, s.owner.code, s.owner, "read")
    expect(grantOwner.status).toBe(409)
  })

  test("grant bookkeeping: unknown user 404, non-member 409, plain member 403", async () => {
    const s = setup()
    const unknown = await call(s.gw, "/v1/team-objects/acl/grant", s.owner.code, {
      container: "repo-x",
      user_id: "gu_doesnotexist",
      access: "read",
    })
    expect(unknown.status).toBe(404)

    const outsider = makeAccount(s.store, "uid_outsider")
    const notMember = await grant(s, s.owner.code, outsider, "read")
    expect(notMember.status).toBe(409)

    const byMember = await grant(s, s.b.code, s.c, "read")
    expect(byMember.status).toBe(403)

    const badLevel = await call(s.gw, "/v1/team-objects/acl/grant", s.owner.code, {
      container: "repo-x",
      user_id: s.b.userId,
      access: "owner",
    })
    expect(badLevel.status).toBe(400)
  })

  test("a delegated API key cannot change an ACL, even the account's own", async () => {
    const s = setup()
    const minted = s.store.createApiKey({ inviteCode: s.owner.code, name: "agent" })
    const byKey = await call(
      s.gw,
      "/v1/team-objects/acl/grant",
      undefined,
      { container: "repo-x", user_id: s.b.userId, access: "read" },
      { "X-Grist-Api-Key": minted?.secret ?? "" },
    )
    expect(byKey.status).toBe(403)
    expect(byKey.json.reason).toBe("acl_change_requires_account_auth")

    const connector = s.store.createApiKey({
      inviteCode: s.owner.code,
      name: "hook",
      kind: "connector",
    })
    const byConnector = await call(
      s.gw,
      "/v1/team-objects/acl/grant",
      undefined,
      { container: "repo-x", user_id: s.b.userId, access: "read" },
      { "X-Grist-Api-Key": connector?.secret ?? "" },
    )
    expect(byConnector.status).toBe(403)
    // Nothing was granted by either attempt.
    expect(s.store.listTeamContainerAcls(s.teamId, "repo-x")).toEqual([])
  })

  test("narrows only: a grant row naming a non-member gives them nothing", async () => {
    const s = setup()
    expect(pushResults(await pushSkill(s, s.owner.code))[0]?.result).toBe("stored")
    expect((await grant(s, s.owner.code, s.b, "read")).status).toBe(200)

    const removed = s.store.removeTeamMember({
      teamId: s.teamId,
      actorUid: s.owner.uid,
      targetUid: s.b.uid,
    })
    expect(removed.ok).toBe(true)
    // The grant row still exists — and is worth exactly nothing.
    expect(s.store.listTeamContainerAcls(s.teamId, "repo-x")).toHaveLength(1)
    expect(s.store.teamContainerAccess(s.teamId, "repo-x", s.b.uid)).toBe("none")
    const pulled = s.store.pullTeamObjects(s.teamId, { uid: s.b.uid }, 0)
    expect(pulled.objects).toEqual([])
    expect(pulled.tombstones).toContain("obj_1")

    // At the HTTP surface the ex-member has no team at all: the
    // standing revoked answer, not a filtered view of their old team.
    const httpPull = await call(s.gw, "/v1/team-objects/pull", s.b.code, { since_seq: 0 })
    expect(httpPull.json.revoked).toBe(true)
  })

  test("revoking the last grant dissolves the ACL; visibility flips on the next call", async () => {
    const s = setup()
    expect(pushResults(await pushSkill(s, s.owner.code))[0]?.result).toBe("stored")
    // An ACL naming only c: b loses the container on the next pull,
    // and the object arrives as a tombstone for b's mirror.
    expect((await grant(s, s.owner.code, s.c, "admin")).status).toBe(200)
    const concealed = await call(s.gw, "/v1/team-objects/pull", s.b.code, { since_seq: 0 })
    expect(pulledIds(concealed)).toEqual([])
    expect(concealed.json.tombstones).toContain("obj_1")

    const revoke = await call(s.gw, "/v1/team-objects/acl/revoke", s.owner.code, {
      container: "repo-x",
      user_id: s.c.userId,
    })
    expect(revoke.status).toBe(200)
    const restored = await call(s.gw, "/v1/team-objects/pull", s.b.code, { since_seq: 0 })
    expect(pulledIds(restored)).toEqual(["obj_1"])
  })

  test("memory: capture is never ACL-gated, reads follow the predicate", async () => {
    const s = setup()
    expect((await grant(s, s.owner.code, s.b, "read")).status).toBe(200)

    // c holds no grant in repo-x, yet c's verified lesson still lands:
    // capture is membership-gated only, never ACL-gated (rule 4).
    const pushed = await call(s.gw, "/v1/team-memory/push", s.c.code, {
      entries: [memoryEntry()],
    })
    expect((pushed.json.results as { result: string }[])[0]?.result).toBe("stored")

    // But c cannot read the container back — not even their own entry.
    const cPull = await call(s.gw, "/v1/team-memory/pull", s.c.code, { since_seq: 0 })
    expect(cPull.json.entries).toEqual([])
    expect(cPull.json.tombstones).toContain("mem_1")
    const cList = await call(s.gw, "/v1/team-memory/list", s.c.code, {})
    expect(cList.json.entries).toEqual([])

    // The read grant reads memory too; the owner reads everything.
    const bPull = await call(s.gw, "/v1/team-memory/pull", s.b.code, { since_seq: 0 })
    expect((bPull.json.entries as { id: string }[]).map((row) => row.id)).toEqual(["mem_1"])
    const ownerList = await call(s.gw, "/v1/team-memory/list", s.owner.code, {})
    expect((ownerList.json.entries as { id: string }[]).map((row) => row.id)).toEqual(["mem_1"])

    // And the contrast that defines the slice: c's object push to the
    // same container IS gated.
    const objectPush = await pushSkill(s, s.c.code, { id: "obj_c", name: "sneak" })
    expect(pushResults(objectPush)[0]).toEqual({
      id: "obj_c",
      result: "rejected",
      reason: "not_authorized",
    })
  })

  test("the served dashboard page carries the container access editor", async () => {
    const s = setup()
    const response = await s.gw.fetch(new Request("http://localhost/dashboard/team"))
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain('id="team-acl-panel"')
    expect(html).toContain('id="team-acl-container"')
    expect(html).toContain('id="team-acl-list"')
    expect(html).toContain('id="team-acl-grant-form"')
  })

  test("ACL changes land on the unified audit trail as kind acl rows", async () => {
    const s = setup()
    expect((await grant(s, s.owner.code, s.b, "write")).status).toBe(200)
    const revoke = await call(s.gw, "/v1/team-objects/acl/revoke", s.owner.code, {
      container: "repo-x",
      user_id: s.b.userId,
    })
    expect(revoke.status).toBe(200)

    const aclRows = s.store.teamMemoryAudit(s.teamId).filter((row) => row.kind === "acl")
    expect(aclRows.map((row) => row.action)).toEqual(["grant", "revoke"])
    expect(aclRows[0]?.entry_id).toBe("repo-x")
    expect(aclRows[0]?.actor_uid).toBe(s.owner.uid)
    expect(JSON.parse(aclRows[0]?.detail ?? "{}")).toEqual({
      member_user_id: s.b.userId,
      access: "write",
    })
    expect(JSON.parse(aclRows[1]?.detail ?? "{}")).toEqual({ member_user_id: s.b.userId })
    // Facts only: no firebase uid of the target anywhere in the detail.
    expect(aclRows[0]?.detail).not.toContain(s.b.uid)
  })
})
