import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createPendingMemoryStore, pendingMemoryPath, writeAttemptMarker, type MemoryStore } from "@grist-ai/logic"
import { deferSinkForAttempt } from "../src/attempt-capture.js"
import type { LearningSink } from "../src/hooks.js"

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "grist-plugin-attempt-"))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

const markerStore: MemoryStore = {
  async remember() {
    return undefined
  },
  async recall() {
    return []
  },
  async status() {
    return { available: true, backend: "marker", detail: "test" }
  },
}

describe("deferSinkForAttempt", () => {
  test("without a marker the sink is returned untouched (capture unchanged)", () => {
    const sink: LearningSink = { store: markerStore, container: "repo", directory: root }
    expect(deferSinkForAttempt(sink)).toBe(sink)
  })

  test("a sink without a directory is never deferred", () => {
    const sink: LearningSink = { store: markerStore, container: "repo" }
    expect(deferSinkForAttempt(sink)).toBe(sink)
  })

  test("with a marker the store is swapped for the attempt's pending store", async () => {
    writeAttemptMarker(root, { groupID: "grp_1", index: 1 })
    const sink: LearningSink = { store: markerStore, container: "repo", directory: root }
    const deferred = deferSinkForAttempt(sink)
    expect(deferred).not.toBe(sink)
    expect(deferred.deferred).toBe(true)
    expect(deferred.container).toBe("repo")
    expect((await deferred.store.status()).backend).toBe("attempt-pending")
    // Distillation into the deferred sink lands in the pending file,
    // in the attempt directory — nowhere near a shared store.
    await deferred.store.remember({
      content: "Attempt lesson: `bun test` reported 3 pass, 0 fail.",
      container: "repo",
      outcome: "tests_passed",
      sessionID: "ses_attempt",
      metadata: { signature: "sig-1" },
    })
    expect(fs.existsSync(pendingMemoryPath(root))).toBe(true)
    // Deferral is idempotent: an already-deferred sink passes through.
    expect(deferSinkForAttempt(deferred)).toBe(deferred)
    // The pending store the swap installs is the shared implementation.
    expect(createPendingMemoryStore(root)).toBeDefined()
  })
})
