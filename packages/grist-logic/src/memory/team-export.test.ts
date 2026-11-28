import { describe, expect, test } from "bun:test"
import {
  fetchTeamExport,
  renderTeamExport,
  stableStringify,
  type TeamExportAuditRow,
  type TeamExportInput,
  type TeamExportMemoryEntry,
  type TeamExportObject,
} from "./team-export.js"

const AUTHOR = "gu_author1"

function memoryEntry(overrides?: Partial<TeamExportMemoryEntry>): TeamExportMemoryEntry {
  return {
    id: "mem_1",
    content: "Run bun test from the package dir.",
    container: "repo-x",
    outcome: "tests_passed",
    weight: 0.75,
    createdAt: 1_700_000_000_000,
    metadata: { signature: "src/a.ts|bun test" },
    author_user_id: AUTHOR,
    commit_sha: null,
    code_refs: [],
    status: "active",
    seq: 3,
    superseded_by: null,
    updated_at: 1_700_000_100_000,
    ...overrides,
  }
}

function skillObject(overrides?: Partial<TeamExportObject>): TeamExportObject {
  return {
    id: "obj_2",
    kind: "skill",
    container: "repo-x",
    name: "deploy-check",
    body: "Verify the deploy (v2).",
    metadata: { description: "Pre-deploy checklist" },
    author_user_id: AUTHOR,
    supersedes: "obj_1",
    status: "active",
    seq: 2,
    is_head: true,
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_200_000,
    ...overrides,
  }
}

function auditRow(overrides?: Partial<TeamExportAuditRow>): TeamExportAuditRow {
  return {
    id: 1,
    kind: "memory",
    actor_user_id: AUTHOR,
    action: "created",
    entry_id: "mem_1",
    detail: null,
    at: 1_700_000_000_000,
    ...overrides,
  }
}

function fixture(): TeamExportInput {
  return {
    memory: [
      memoryEntry(),
      memoryEntry({ id: "mem_0", status: "archived", superseded_by: "mem_1", seq: 1, content: "Old version." }),
    ],
    objects: [
      skillObject(),
      skillObject({ id: "obj_1", body: "Verify the deploy (v1).", supersedes: null, seq: 1, is_head: false }),
      skillObject({
        id: "obj_9",
        kind: "listener",
        name: "on-push",
        body: "{\"trigger\":{\"source\":\"github\",\"event\":\"push\"}}",
        supersedes: null,
        seq: 5,
      }),
    ],
    audit: [
      auditRow({ id: 2, kind: "skill", action: "created", entry_id: "obj_2", detail: "{\"via\":\"push\"}", at: 1_700_000_200_000 }),
      auditRow({ id: 1 }),
    ],
  }
}

function byPath(files: { path: string; text: string }[]): Map<string, string> {
  return new Map(files.map((file) => [file.path, file.text]))
}

describe("renderTeamExport", () => {
  test("is deterministic: same input renders byte-identical output, in any input order", () => {
    const input = fixture()
    const first = renderTeamExport(input, { exportedAt: 1_800_000_000_000 })
    const second = renderTeamExport(input, { exportedAt: 1_800_000_000_000 })
    expect(second.files).toEqual(first.files)

    const shuffled: TeamExportInput = {
      memory: [...input.memory].reverse(),
      objects: [...input.objects].reverse(),
      audit: [...input.audit].reverse(),
    }
    const third = renderTeamExport(shuffled, { exportedAt: 1_800_000_000_000 })
    expect(third.files).toEqual(first.files)
    expect(third.counts).toEqual(first.counts)
  })

  test("places heads at their paths and superseded/archived versions under history/", () => {
    const { files, counts } = renderTeamExport(fixture(), { exportedAt: 1_800_000_000_000 })
    const paths = byPath(files)
    expect(paths.get("memory/mem_1.md")).toContain("Run bun test from the package dir.")
    expect(paths.get("history/memory/mem_0.md")).toContain("Old version.")
    expect(paths.get("objects/skill/repo-x/deploy-check.md")).toContain("Verify the deploy (v2).")
    expect(paths.get("history/objects/skill/repo-x/deploy-check/1-obj_1.md")).toContain("Verify the deploy (v1).")
    expect(paths.get("objects/listener/repo-x/on-push.md")).toContain('"source":"github"')
    expect(counts).toEqual({
      memory: { current: 1, history: 1 },
      objects: { current: { skill: 1, listener: 1 }, history: { skill: 1 } },
      audit: 2,
    })
  })

  test("audit lines are ordered by id with stable key order and parsed detail", () => {
    const { files } = renderTeamExport(fixture(), { exportedAt: 1_800_000_000_000 })
    const text = byPath(files).get("audit.jsonl")
    if (!text) throw new Error("audit.jsonl missing")
    const lines = text.trim().split("\n")
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe(
      '{"action":"created","actor":"gu_author1","at":"2023-11-14T22:13:20.000Z","detail":null,"entry_id":"mem_1","id":1,"kind":"memory"}',
    )
    expect(lines[1]).toContain('"detail":{"via":"push"}')
    expect(lines[1]).toContain('"id":2')
  })

  test("only the manifest carries the export time; bodies stay clean", () => {
    const exportedAt = Date.UTC(2030, 0, 1)
    const { files } = renderTeamExport(fixture(), { exportedAt })
    for (const file of files) {
      if (file.path === "manifest.json") continue
      expect(file.text).not.toContain("2030")
    }
    const manifest = JSON.parse(byPath(files).get("manifest.json") ?? "{}") as {
      format: string
      exported_at: string
      counts: unknown
    }
    expect(manifest.format).toBe("grist-team-export")
    expect(manifest.exported_at).toBe("2030-01-01T00:00:00.000Z")
    expect(manifest.counts).toEqual({
      memory: { current: 1, history: 1 },
      objects: { current: { skill: 1, listener: 1 }, history: { skill: 1 } },
      audit: 2,
    })
  })

  test("kind filter renders only that kind, audit included", () => {
    const { files, counts } = renderTeamExport({ ...fixture(), kind: "skill" }, { exportedAt: 1_800_000_000_000 })
    const paths = [...byPath(files).keys()]
    expect(paths.some((path) => path.startsWith("memory/"))).toBe(false)
    expect(paths.some((path) => path.startsWith("objects/listener/"))).toBe(false)
    expect(paths).toContain("objects/skill/repo-x/deploy-check.md")
    const audit = byPath(files).get("audit.jsonl") ?? ""
    expect(audit).toContain('"kind":"skill"')
    expect(audit).not.toContain('"kind":"memory"')
    expect(counts.audit).toBe(1)
  })

  test("truncation flags pass through to the manifest", () => {
    const { files } = renderTeamExport(
      { ...fixture(), truncated: { memory: true, objects: { skill: true } } },
      { exportedAt: 1_800_000_000_000 },
    )
    const manifest = JSON.parse(byPath(files).get("manifest.json") ?? "{}") as { truncated: unknown }
    expect(manifest.truncated).toEqual({ memory: true, objects: { skill: true } })
  })
})

describe("stableStringify", () => {
  test("sorts object keys at every depth", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}')
  })
})

describe("fetchTeamExport", () => {
  const config = { code: "invite-code", kind: "invite" as const, gatewayUrl: "http://gateway.test" }

  function stubFetch(auditTotal: number, memoryCount = 2, skillCount = 1): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      if (url.endsWith("/v1/team-memory/list")) {
        return Response.json({
          entries: Array.from({ length: memoryCount }, (_, i) => memoryEntry({ id: `mem_${i}`, seq: i + 1 })),
        })
      }
      if (url.endsWith("/v1/team-objects/list")) {
        const count = body.kind === "skill" ? skillCount : 0
        return Response.json({
          objects: Array.from({ length: count }, (_, i) => skillObject({ id: `obj_${i}`, seq: i + 1 })),
        })
      }
      if (url.endsWith("/v1/team-objects/audit")) {
        const since = typeof body.since_id === "number" ? body.since_id : 0
        const limit = typeof body.limit === "number" ? body.limit : 1000
        const rows = Array.from({ length: auditTotal }, (_, i) => auditRow({ id: i + 1 })).filter(
          (row) => row.id > since,
        )
        const page = rows.slice(0, limit)
        return Response.json({ rows: page, next_id: page[page.length - 1]?.id ?? since })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch
  }

  test("assembles memory, objects per kind, and the full audit trail across pages", async () => {
    const fetched = await fetchTeamExport(config, {}, { fetchFn: stubFetch(1001) })
    expect(fetched.memory).toHaveLength(2)
    expect(fetched.objects).toHaveLength(1)
    expect(fetched.audit).toHaveLength(1001)
    expect(fetched.audit[1000]?.id).toBe(1001)
    expect(fetched.truncated).toEqual({ memory: false, objects: {} })
  })

  test("flags truncation when a list call hits the 200-row cap", async () => {
    const fetched = await fetchTeamExport(config, {}, { fetchFn: stubFetch(0, 200, 200) })
    expect(fetched.truncated?.memory).toBe(true)
    expect(fetched.truncated?.objects.skill).toBe(true)
  })

  test("kind filter fetches only that kind", async () => {
    const fetched = await fetchTeamExport(config, { kind: "skill" }, { fetchFn: stubFetch(3) })
    expect(fetched.memory).toHaveLength(0)
    expect(fetched.objects.every((object) => object.kind === "skill")).toBe(true)
    expect(fetched.kind).toBe("skill")
  })

  test("a revoked (teamless) response is an error, not an empty export", async () => {
    const revoked = (async () => Response.json({ revoked: true, entries: [] })) as unknown as typeof fetch
    await expect(fetchTeamExport(config, {}, { fetchFn: revoked })).rejects.toThrow("not in a team")
  })
})
