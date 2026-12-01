import { describe, expect, test } from "bun:test"
import { createLocalStore } from "./local-store.js"
import type { MemoryRecord } from "./types.js"

function fakeStore(seed?: MemoryRecord[]) {
  const files = new Map<string, string>()
  if (seed) files.set("/tmp/grist-local-memory-test.json", JSON.stringify({ records: seed }))
  return createLocalStore({
    filePath: "/tmp/grist-local-memory-test.json",
    readFile: async (p) => {
      const hit = files.get(p)
      if (!hit) throw new Error("missing")
      return hit
    },
    writeFile: async (p, text) => {
      files.set(p, text)
    },
    mkdir: async () => {},
  })
}

describe("local memory store", () => {
  test("remembers verified and recalls within the container only", async () => {
    const store = fakeStore()
    const status = await store.status()
    expect(status.backend).toBe("local")
    expect(status.available).toBe(true)

    const saved = await store.remember({
      content: "Auth lives in src/auth.ts; sessions use createSession.",
      container: "prosh",
      outcome: "tests_passed",
    })
    expect(saved?.id).toBeDefined()

    const hits = await store.recall({ query: "createSession", container: "prosh" })
    expect(hits.length).toBe(1)
    expect(hits[0]!.score).toBeGreaterThan(0)

    const miss = await store.recall({ query: "createSession", container: "other" })
    expect(miss.length).toBe(0)
  })

  test("matches identifiers by camelCase parts and by whole symbol", async () => {
    const store = fakeStore()
    await store.remember({
      content: "The boot wait lives in ensureSupermemoryLocal and polls healthy.",
      container: "grist",
      outcome: "tests_passed",
    })
    expect((await store.recall({ query: "supermemory", container: "grist" })).length).toBe(1)
    expect((await store.recall({ query: "ensureSupermemoryLocal", container: "grist" })).length).toBe(1)
    expect((await store.recall({ query: "unrelated topic", container: "grist" })).length).toBe(0)
  })

  test("ranks a focused record above a dilute one for the same term", async () => {
    const store = fakeStore()
    await store.remember({
      content: "gateway timeout fix",
      container: "grist",
      outcome: "tests_passed",
    })
    await store.remember({
      content:
        "notes about the gateway and the dashboard and the settings page and the gateway appearing once in a long list of unrelated gateway mentions padding",
      container: "grist",
      outcome: "tests_passed",
    })
    const hits = await store.recall({ query: "gateway timeout", container: "grist" })
    expect(hits.length).toBe(2)
    expect(hits[0]!.content).toBe("gateway timeout fix")
  })

  test("searches metadata values, not just content", async () => {
    const store = fakeStore()
    await store.remember({
      content: "Flaky suite stabilized by serializing the package checks.",
      container: "grist",
      outcome: "tests_passed",
      metadata: { check: "bun turbo typecheck" },
    })
    const hits = await store.recall({ query: "turbo typecheck", container: "grist" })
    expect(hits.length).toBe(1)
  })

  test("decay ranks a fresh record above an identical stale one", async () => {
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const store = fakeStore([
      {
        id: "old",
        content: "actor codex needs workspace write sandbox",
        container: "grist",
        outcome: "tests_passed",
        weight: 0.75,
        createdAt: now - 60 * day,
      },
      {
        id: "fresh",
        content: "actor codex needs workspace write sandbox",
        container: "grist",
        outcome: "tests_passed",
        weight: 0.75,
        createdAt: now,
      },
    ])
    const hits = await store.recall({ query: "codex sandbox", container: "grist" })
    expect(hits.map((h) => h.id)).toEqual(["fresh", "old"])
  })

  test("lists newest first and forgets by id", async () => {
    const store = fakeStore()
    const first = await store.remember({ content: "first record", container: "grist", outcome: "tests_passed" })
    const second = await store.remember({ content: "second record", container: "grist", outcome: "user_approved" })
    const listed = await store.list!()
    expect(listed.map((r) => r.id)).toEqual([second!.id, first!.id])
    expect(await store.forget!(first!.id)).toBe(true)
    expect(await store.forget!(first!.id)).toBe(false)
    expect((await store.list!()).length).toBe(1)
  })
})
