import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  attemptMarkerPath,
  createPendingMemoryStore,
  pendingMemoryPath,
  promoteAttemptMemory,
  readAttemptMarker,
  readPendingMemory,
  removeAttemptMarker,
  writeAttemptMarker,
} from "./attempt-capture.js"
import { createFileStore } from "./file-store.js"
import type { MemoryStore } from "./types.js"

let root: string
let attemptDir: string
let targetDir: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "grist-attempt-capture-"))
  attemptDir = path.join(root, "attempt-worktree")
  targetDir = path.join(root, "main-checkout")
  fs.mkdirSync(attemptDir, { recursive: true })
  fs.mkdirSync(targetDir, { recursive: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("attempt marker", () => {
  test("round-trips and reads as absent when missing or malformed", () => {
    expect(readAttemptMarker(attemptDir)).toBeUndefined()
    const written = writeAttemptMarker(attemptDir, { groupID: "grp_1", index: 2, createdAt: 123 })
    expect(written).toEqual({ version: 1, groupID: "grp_1", index: 2, createdAt: 123 })
    expect(readAttemptMarker(attemptDir)).toEqual(written)
    removeAttemptMarker(attemptDir)
    expect(readAttemptMarker(attemptDir)).toBeUndefined()
    fs.mkdirSync(path.dirname(attemptMarkerPath(attemptDir)), { recursive: true })
    fs.writeFileSync(attemptMarkerPath(attemptDir), "{ not json")
    expect(readAttemptMarker(attemptDir)).toBeUndefined()
  })
})

describe("pending memory store", () => {
  test("accumulates distilled records in the attempt directory only", async () => {
    const store = createPendingMemoryStore(attemptDir)
    const record = await store.remember({
      content: "Fixed the parser: `bun test` reported 12 pass, 0 fail.",
      container: "attempt-worktree",
      outcome: "tests_passed",
      sessionID: "ses_attempt",
      metadata: { signature: "sig-1" },
    })
    expect(record?.sessionID).toBe("ses_attempt")
    expect(fs.existsSync(pendingMemoryPath(attemptDir))).toBe(true)
    expect(fs.existsSync(path.join(targetDir, ".grist", "memory.json"))).toBe(false)
    const pending = readPendingMemory(attemptDir)
    expect(pending).toHaveLength(1)
    expect(pending[0]?.outcome).toBe("tests_passed")
    // The distillers' dedupe surfaces work against the pending set.
    expect(await store.list!()).toHaveLength(1)
    const hits = await store.recall({ query: "parser", container: "attempt-worktree" })
    expect(hits).toHaveLength(1)
    // Unverified outcomes are refused, exactly as in the real store.
    expect(
      await store.remember({ content: "unverified", container: "attempt-worktree", outcome: "user_approved" }),
    ).toBeDefined()
    expect(
      await store.remember({
        content: "   ",
        container: "attempt-worktree",
        outcome: "tests_passed",
      }),
    ).toBeUndefined()
  })
})

describe("promoteAttemptMemory", () => {
  test("replays the winner's records into the target store under the target container", async () => {
    const pending = createPendingMemoryStore(attemptDir)
    await pending.remember({
      content: "Fixed the parser: `bun test` reported 12 pass, 0 fail.",
      container: "attempt-worktree",
      outcome: "tests_passed",
      sessionID: "ses_winner",
      metadata: { signature: "sig-win" },
    })
    await pending.remember({
      content: "A check failed in attempt: `bun test` exited non-zero.",
      container: "attempt-worktree",
      outcome: "check_failed",
      sessionID: "ses_winner",
      metadata: { signature: "sig-fail" },
    })
    const result = await promoteAttemptMemory({
      attemptDirectory: attemptDir,
      targetDirectory: targetDir,
      createStore: (cwd) => createFileStore({ cwd }),
    })
    expect(result.pending).toBe(2)
    expect(result.promoted).toHaveLength(2)
    expect(result.skipped).toBe(0)
    // Pending is drained once promoted.
    expect(readPendingMemory(attemptDir)).toHaveLength(0)
    const target = createFileStore({ cwd: targetDir })
    const records = (await target.list?.()) ?? []
    expect(records).toHaveLength(2)
    // Container rewritten to the target's; session attribution kept.
    expect(records.every((record) => record.container === "main-checkout")).toBe(true)
    expect(records.every((record) => record.sessionID === "ses_winner")).toBe(true)
    expect(records.map((record) => record.outcome).toSorted()).toEqual(["check_failed", "tests_passed"])
  })

  test("dedupes by signature against what the target already holds", async () => {
    const target = createFileStore({ cwd: targetDir })
    await target.remember({
      content: "Already known.",
      container: "main-checkout",
      outcome: "tests_passed",
      metadata: { signature: "sig-dup" },
    })
    const pending = createPendingMemoryStore(attemptDir)
    await pending.remember({
      content: "Same lesson from the attempt.",
      container: "attempt-worktree",
      outcome: "tests_passed",
      sessionID: "ses_winner",
      metadata: { signature: "sig-dup" },
    })
    await pending.remember({
      content: "A new lesson.",
      container: "attempt-worktree",
      outcome: "tests_passed",
      sessionID: "ses_winner",
      metadata: { signature: "sig-new" },
    })
    const result = await promoteAttemptMemory({
      attemptDirectory: attemptDir,
      targetDirectory: targetDir,
      createStore: (cwd) => createFileStore({ cwd }),
    })
    expect(result).toMatchObject({ pending: 2, skipped: 1 })
    expect(result.promoted).toHaveLength(1)
    expect(((await target.list?.()) ?? [])).toHaveLength(2)
  })

  test("leaves pending records in place when the target has no store", async () => {
    const pending = createPendingMemoryStore(attemptDir)
    await pending.remember({
      content: "A lesson with nowhere to go.",
      container: "attempt-worktree",
      outcome: "tests_passed",
      sessionID: "ses_winner",
      metadata: { signature: "sig-x" },
    })
    const noStore: (cwd: string) => MemoryStore | undefined = () => undefined
    const result = await promoteAttemptMemory({
      attemptDirectory: attemptDir,
      targetDirectory: targetDir,
      createStore: noStore,
    })
    expect(result.promoted).toHaveLength(0)
    expect(result.pending).toBe(1)
    expect(readPendingMemory(attemptDir)).toHaveLength(1)
  })

  test("an attempt that is never promoted leaves the target untouched", async () => {
    const pending = createPendingMemoryStore(attemptDir)
    await pending.remember({
      content: "Loser lesson that must never land.",
      container: "attempt-worktree",
      outcome: "tests_passed",
      sessionID: "ses_loser",
      metadata: { signature: "sig-loser" },
    })
    const target = createFileStore({ cwd: targetDir })
    expect((await target.list?.()) ?? []).toHaveLength(0)
  })
})
