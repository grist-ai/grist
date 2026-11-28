import { describe, expect, test } from "bun:test"
import { fetchTeamExport, renderTeamExport } from "@grist-ai/logic"
import { createGateway } from "./http.js"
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

function entry(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "mem_1",
    content: "Run bun test from the package dir; the repo root run is guarded and fails.",
    container: "repo-x",
    outcome: "tests_passed",
    weight: 0.75,
    createdAt: 1_700_000_000_000,
    metadata: { signature: "src/a.ts|bun test" },
    ...overrides,
  }
}

function skill(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "obj_1",
    kind: "skill",
    container: "repo-x",
    name: "deploy-check",
    body: "Verify the deploy (v1).",
    metadata: { description: "Pre-deploy verification checklist" },
    ...overrides,
  }
}

type AuditRow = {
  id: number
  kind: string
  actor_user_id: string | null
  action: string
  entry_id: string | null
  detail: string | null
  at: number
}

function auditRows(res: CallResult): AuditRow[] {
  return res.json.rows as AuditRow[]
}

async function seedTeam(gw: Gateway, account: Account): Promise<void> {
  const memPush = await call(gw, "/v1/team-memory/push", account.code, { entries: [entry()] })
  expect(memPush.status).toBe(200)
  const v1 = await call(gw, "/v1/team-objects/push", account.code, { objects: [skill()] })
  expect(v1.status).toBe(200)
  const v2 = await call(gw, "/v1/team-objects/push", account.code, {
    objects: [skill({ id: "obj_2", body: "Verify the deploy (v2).", supersedes: "obj_1" })],
  })
  expect(v2.status).toBe(200)
}

describe("team audit endpoint (S-FS4c)", () => {
  test("returns the caller's team trail with public actor ids, never firebase uids", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const a = makeAccount(store, "uid_a")
    makeTeam(store, a, [])
    await seedTeam(gw, a)

    const res = await call(gw, "/v1/team-objects/audit", a.code, {})
    expect(res.status).toBe(200)
    const rows = auditRows(res)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.some((row) => row.kind === "memory" && row.entry_id === "mem_1")).toBe(true)
    expect(rows.some((row) => row.kind === "skill" && row.entry_id === "obj_2")).toBe(true)
    expect(rows.every((row) => row.actor_user_id === a.userId)).toBe(true)
    expect(JSON.stringify(rows)).not.toContain("uid_a")
    // Oldest first, ids ascending.
    const ids = rows.map((row) => row.id)
    expect(ids).toEqual([...ids].sort((x, y) => x - y))
  })

  test("is tenancy-scoped: another team's trail is invisible", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const a = makeAccount(store, "uid_a")
    const b = makeAccount(store, "uid_b")
    makeTeam(store, a, [])
    makeTeam(store, b, [], "Other")
    await seedTeam(gw, a)
    const bPush = await call(gw, "/v1/team-memory/push", b.code, {
      entries: [entry({ id: "mem_b", content: "B team's own entry." })],
    })
    expect(bPush.status).toBe(200)

    const bView = auditRows(await call(gw, "/v1/team-objects/audit", b.code, {}))
    expect(bView.length).toBeGreaterThan(0)
    expect(bView.every((row) => row.entry_id === "mem_b" || row.entry_id === null)).toBe(true)
    expect(JSON.stringify(bView)).not.toContain("mem_1")
    expect(JSON.stringify(bView)).not.toContain("obj_1")
  })

  test("pages by since_id without gaps or repeats", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const a = makeAccount(store, "uid_a")
    makeTeam(store, a, [])
    await seedTeam(gw, a)

    const all = auditRows(await call(gw, "/v1/team-objects/audit", a.code, {}))
    expect(all.length).toBeGreaterThan(2)
    const first = await call(gw, "/v1/team-objects/audit", a.code, { limit: 2 })
    expect(auditRows(first)).toHaveLength(2)
    const rest = await call(gw, "/v1/team-objects/audit", a.code, {
      since_id: first.json.next_id,
      limit: 1000,
    })
    const paged = [...auditRows(first), ...auditRows(rest)]
    expect(paged.map((row) => row.id)).toEqual(all.map((row) => row.id))
  })

  test("no team reads as revoked; a connector key may read the trail", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const a = makeAccount(store, "uid_a")
    const lone = makeAccount(store, "uid_lone")
    makeTeam(store, a, [])
    await seedTeam(gw, a)

    const revoked = await call(gw, "/v1/team-objects/audit", lone.code, {})
    expect(revoked.status).toBe(200)
    expect(revoked.json.revoked).toBe(true)
    expect(auditRows(revoked)).toEqual([])

    const connector = store.createApiKey({ inviteCode: a.code, kind: "connector" })
    if (!connector) throw new Error("connector mint failed")
    const connRead = await call(
      gw,
      "/v1/team-objects/audit",
      undefined,
      {},
      { "X-Grist-Api-Key": connector.secret },
    )
    expect(connRead.status).toBe(200)
    expect(auditRows(connRead).length).toBeGreaterThan(0)
  })
})

describe("AMR export round-trip (S-FS4c)", () => {
  test("seed → fetch → render reproduces heads, history, and the full trail", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const a = makeAccount(store, "uid_a")
    const teamId = makeTeam(store, a, [])
    await seedTeam(gw, a)

    // The real client against the real gateway, over its fetch seam.
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) =>
      gw.fetch(new Request(String(input), init))) as typeof fetch
    const fetched = await fetchTeamExport(
      { code: a.code, kind: "invite", gatewayUrl: "http://localhost" },
      {},
      { fetchFn },
    )
    const { files, counts } = renderTeamExport(fetched, { exportedAt: 1_800_000_000_000 })
    const byPath = new Map(files.map((file) => [file.path, file.text]))

    expect(byPath.get("objects/skill/repo-x/deploy-check.md")).toContain("Verify the deploy (v2).")
    expect(byPath.get("history/objects/skill/repo-x/deploy-check/1-obj_1.md")).toContain(
      "Verify the deploy (v1).",
    )
    expect(byPath.get("memory/mem_1.md")).toContain("Run bun test from the package dir")
    expect(counts.memory).toEqual({ current: 1, history: 0 })
    expect(counts.objects.current).toEqual({ skill: 1 })
    expect(counts.objects.history).toEqual({ skill: 1 })

    const trail = store.teamMemoryAudit(teamId)
    const auditText = byPath.get("audit.jsonl") ?? ""
    const lines = auditText.trim().split("\n")
    expect(lines).toHaveLength(trail.length)
    expect(counts.audit).toBe(trail.length)
    const exportedIds = lines.map((line) => (JSON.parse(line) as { entry_id: string | null }).entry_id)
    for (const row of trail) {
      expect(exportedIds).toContain(row.entry_id)
    }

    // Rendering the same fetched state again is byte-identical.
    const again = renderTeamExport(fetched, { exportedAt: 1_800_000_000_000 })
    expect(again.files).toEqual(files)
  })
})
