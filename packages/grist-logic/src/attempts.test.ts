import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  detectVerifyCommand,
  formatAttemptsSummary,
  runAttempts,
  type AttemptEnv,
  type AttemptsDeps,
} from "./attempts.js"
import {
  createPendingMemoryStore,
  readAttemptMarker,
  readPendingMemory,
  writeAttemptMarker,
} from "./memory/attempt-capture.js"
import { createFileStore } from "./memory/file-store.js"

let root: string
let targetDir: string

function attemptDir(index: number): string {
  return path.join(root, `attempt-${index}`)
}

function makeAttempts(count: number): AttemptEnv[] {
  return Array.from({ length: count }, (_, i) => {
    const index = i + 1
    const directory = attemptDir(index)
    fs.mkdirSync(directory, { recursive: true })
    writeAttemptMarker(directory, { groupID: "grp_test", index })
    return { index, name: `attempt-test-${index}`, directory, branch: `grist/attempt-test-${index}-x${index}` }
  })
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "grist-attempts-"))
  targetDir = path.join(root, "main")
  fs.mkdirSync(targetDir, { recursive: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function baseDeps(overrides: Partial<AttemptsDeps>): AttemptsDeps {
  return {
    execRun: async (attempt) => ({ sessionID: `ses_${attempt.index}`, ok: true }),
    verify: async () => ({ status: "failed" }),
    settle: async () => {},
    removeAttempt: async () => ({ removed: true }),
    ...overrides,
  }
}

describe("runAttempts", () => {
  test("the first verified finisher wins; only its capture is promoted", async () => {
    const attempts = makeAttempts(3)
    // Every attempt distills a would-be success into its pending store.
    for (const attempt of attempts) {
      await createPendingMemoryStore(attempt.directory).remember({
        content: `Attempt ${attempt.index} claims a fix: \`bun test\` reported 4 pass, 0 fail.`,
        container: path.basename(attempt.directory),
        outcome: "tests_passed",
        sessionID: `ses_${attempt.index}`,
        metadata: { signature: `sig-${attempt.index}` },
      })
    }
    const finishOrder = [2, 1, 3]
    const summary = await runAttempts(
      { groupID: "grp_test", attempts, verifyCommand: "bun run test", targetDirectory: targetDir },
      baseDeps({
        execRun: async (attempt) => {
          // Finish in a controlled order: 2 first, then 1, then 3.
          await new Promise((resolve) => setTimeout(resolve, finishOrder.indexOf(attempt.index) * 20))
          return { sessionID: `ses_${attempt.index}`, ok: true }
        },
        verify: async (attempt) => ({ status: attempt.index === 3 ? "failed" : "passed" }),
      }),
    )
    // Attempt 2 finished first and verified → winner, even though
    // attempt 1 also verified.
    expect(summary.winnerIndex).toBe(2)
    const byIndex = new Map(summary.attempts.map((attempt) => [attempt.index, attempt]))
    expect(byIndex.get(2)).toMatchObject({ winner: true, verification: "passed", promoted: 1, removed: false })
    expect(byIndex.get(1)).toMatchObject({ winner: false, alsoVerified: true, verification: "passed", removed: true })
    expect(byIndex.get(3)).toMatchObject({ winner: false, verification: "failed", removed: true })
    // Only the winner's record reached the target store, attributed
    // to the winner's session, under the target's container.
    const records = (await createFileStore({ cwd: targetDir }).list?.()) ?? []
    expect(records).toHaveLength(1)
    expect(records[0]?.sessionID).toBe("ses_2")
    expect(records[0]?.container).toBe("main")
    expect(records[0]?.outcome).toBe("tests_passed")
    // The winner's marker is off (future sessions capture normally);
    // its pending file is drained.
    expect(readAttemptMarker(attemptDir(2))).toBeUndefined()
    expect(readPendingMemory(attemptDir(2))).toHaveLength(0)
    // Losers were never promoted — their pending records stay in
    // their own directories (discarded with the worktree in the CLI).
    expect(readPendingMemory(attemptDir(1))).toHaveLength(1)
    expect(readPendingMemory(attemptDir(3))).toHaveLength(1)
  })

  test("no verified attempt: nothing lands, nothing distills, every environment is removed", async () => {
    const attempts = makeAttempts(3)
    for (const attempt of attempts) {
      await createPendingMemoryStore(attempt.directory).remember({
        content: `Attempt ${attempt.index} claims a fix.`,
        container: path.basename(attempt.directory),
        outcome: "tests_passed",
        sessionID: `ses_${attempt.index}`,
        metadata: { signature: `sig-${attempt.index}` },
      })
    }
    const removed: number[] = []
    const summary = await runAttempts(
      { groupID: "grp_test", attempts, verifyCommand: "bun run test", targetDirectory: targetDir },
      baseDeps({
        removeAttempt: async (attempt) => {
          removed.push(attempt.index)
          return { removed: true }
        },
      }),
    )
    expect(summary.winnerIndex).toBeUndefined()
    expect(removed.toSorted()).toEqual([1, 2, 3])
    expect(summary.attempts.every((attempt) => attempt.promoted === 0)).toBe(true)
    expect(((await createFileStore({ cwd: targetDir }).list?.()) ?? [])).toHaveLength(0)
    expect(formatAttemptsSummary(summary)).toContain("No winner")
  })

  test("an errored run is never verified and cannot win", async () => {
    const attempts = makeAttempts(2)
    const verified: number[] = []
    const summary = await runAttempts(
      { groupID: "grp_test", attempts, verifyCommand: "bun run test", targetDirectory: targetDir },
      baseDeps({
        execRun: async (attempt) =>
          attempt.index === 1
            ? { ok: false, error: "the run reported an error", sessionID: "ses_1" }
            : { sessionID: "ses_2", ok: true },
        verify: async (attempt) => {
          verified.push(attempt.index)
          return { status: "passed" }
        },
      }),
    )
    expect(verified).toEqual([2])
    expect(summary.winnerIndex).toBe(2)
    const first = summary.attempts.find((attempt) => attempt.index === 1)
    expect(first).toMatchObject({ run: "errored", verification: "not_run", winner: false, removed: true })
  })

  test("verification that cannot run is reported as errored, not failed", async () => {
    const attempts = makeAttempts(1)
    const summary = await runAttempts(
      { groupID: "grp_test", attempts, verifyCommand: "bun run test", targetDirectory: targetDir },
      baseDeps({
        verify: async () => ({ status: "errored", error: "spawn sh ENOENT" }),
      }),
    )
    expect(summary.winnerIndex).toBeUndefined()
    expect(summary.attempts[0]).toMatchObject({ run: "succeeded", verification: "errored", verifyError: "spawn sh ENOENT" })
  })

  test("a winner whose trajectory distilled nothing promotes zero records", async () => {
    const attempts = makeAttempts(1)
    const summary = await runAttempts(
      { groupID: "grp_test", attempts, verifyCommand: "bun run test", targetDirectory: targetDir },
      baseDeps({ verify: async () => ({ status: "passed" }) }),
    )
    expect(summary.winnerIndex).toBe(1)
    expect(summary.attempts[0]?.promoted).toBe(0)
    expect(formatAttemptsSummary(summary)).toContain("no verified success to distill")
  })
})

describe("detectVerifyCommand", () => {
  function repo(files: Record<string, string>): string {
    const dir = path.join(root, "repo")
    fs.mkdirSync(dir, { recursive: true })
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content)
    return dir
  }

  test("prefers the test script and the declared package manager", () => {
    const dir = repo({
      "package.json": JSON.stringify({
        packageManager: "pnpm@9.0.0",
        scripts: { test: "vitest run", check: "tsc" },
      }),
    })
    expect(detectVerifyCommand(dir)).toEqual({ command: "pnpm run test", source: "package.json scripts.test (via pnpm)" })
  })

  test("falls back to the check script and lockfile detection", () => {
    const dir = repo({
      "package.json": JSON.stringify({ scripts: { check: "bun run typecheck" } }),
      "bun.lock": "",
    })
    expect(detectVerifyCommand(dir)?.command).toBe("bun run check")
  })

  test("returns undefined when the project declares no check", () => {
    const dir = repo({ "package.json": JSON.stringify({ scripts: { build: "tsc" } }) })
    expect(detectVerifyCommand(dir)).toBeUndefined()
    expect(detectVerifyCommand(path.join(root, "missing"))).toBeUndefined()
  })
})
