import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  detectVerifyCommand,
  formatAttemptsSummary,
  runAttempts,
  type AttemptEnv,
  type AttemptsDeps,
  type AttemptsProgress,
} from "./attempts.js"
import {
  adoptAttemptGroup,
  closeAttemptGroupsForEnvironment,
  listAttemptGroupRecords,
  pruneAttemptGroups,
  readAttemptGroupRecord,
  settleAttemptGroup,
} from "./attempt-groups.js"
import {
  createPendingMemoryStore,
  readAttemptMarker,
  readPendingMemory,
  retainedPendingPath,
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
  test("the first verified finisher wins; with several passers, distillation defers and settles on the winner by default", async () => {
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
    expect(byIndex.get(2)).toMatchObject({ winner: true, verification: "passed", promoted: 0, distillation: "deferred", removed: false })
    expect(byIndex.get(1)).toMatchObject({ winner: false, alsoVerified: true, verification: "passed", distillation: "deferred", removed: true })
    expect(byIndex.get(3)).toMatchObject({ winner: false, verification: "failed", removed: true })
    // D-AVR5: with two passers, nothing has been promoted yet. Both
    // passers' captures are retained in the group store; the failed
    // attempt's is not (it stays in its own directory, discarded
    // with the worktree in the CLI).
    expect(summary.distillationDeferred).toBe(true)
    expect(((await createFileStore({ cwd: targetDir }).list?.()) ?? [])).toHaveLength(0)
    const group = readAttemptGroupRecord(targetDir, "grp_test")
    expect(group).toMatchObject({ winnerIndex: 2, distilled: false })
    expect(group?.passers.map((passer) => passer.index).toSorted()).toEqual([1, 2])
    expect(fs.existsSync(retainedPendingPath(targetDir, "grp_test", 1))).toBe(true)
    expect(fs.existsSync(retainedPendingPath(targetDir, "grp_test", 2))).toBe(true)
    expect(fs.existsSync(retainedPendingPath(targetDir, "grp_test", 3))).toBe(false)
    expect(readPendingMemory(attemptDir(3))).toHaveLength(1)
    // The winner's marker is off (future sessions capture normally);
    // its own pending store is drained into the retained copy.
    expect(readAttemptMarker(attemptDir(2))).toBeUndefined()
    expect(readPendingMemory(attemptDir(2))).toHaveLength(0)
    // Settling with no adoption promotes exactly the winner's record,
    // attributed to the winner's session, under the target container.
    const settled = await settleAttemptGroup({ targetDirectory: targetDir, groupID: "grp_test" })
    expect(settled?.promotion.promoted).toHaveLength(1)
    const records = (await createFileStore({ cwd: targetDir }).list?.()) ?? []
    expect(records).toHaveLength(1)
    expect(records[0]?.sessionID).toBe("ses_2")
    expect(records[0]?.container).toBe("main")
    expect(records[0]?.outcome).toBe("tests_passed")
    // The un-adopted passer's retained capture was discarded.
    expect(fs.existsSync(retainedPendingPath(targetDir, "grp_test", 1))).toBe(false)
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

/**
 * S-ENV4 against a real git repository: attempts are real worktrees
 * on real branches, removal is `git worktree remove`, and every
 * diffstat is checked against git's own numbers for the same range.
 */
describe("runAttempts with real git worktrees (S-ENV4)", () => {
  const GROUP = "grp_git"
  // These tests spawn real git processes throughout (worktree add /
  // commit / diff / remove / clone) — tens of spawns per test — so
  // they get a budget sized to that work instead of bun's 5s default.
  const gitTest = (name: string, fn: () => Promise<void>) => test(name, fn, 60_000)

  function git(cwd: string, args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  }

  function makeRepo(): { repo: string; base: string } {
    const repo = path.join(root, "repo")
    fs.mkdirSync(repo, { recursive: true })
    git(repo, ["init", "-b", "main"])
    git(repo, ["config", "user.email", "attempts@test"])
    git(repo, ["config", "user.name", "Attempts Test"])
    fs.writeFileSync(path.join(repo, "calc.py"), "def add(a, b):\n    return a + b\n")
    fs.writeFileSync(path.join(repo, "test_calc.py"), "import unittest\n\n\nclass TestCalc(unittest.TestCase):\n    def test_add(self):\n        pass\n")
    git(repo, ["add", "-A"])
    git(repo, ["commit", "-m", "base"])
    return { repo, base: git(repo, ["rev-parse", "HEAD"]) }
  }

  function makeWorktrees(repo: string, base: string, count: number): AttemptEnv[] {
    return Array.from({ length: count }, (_, i) => {
      const index = i + 1
      const directory = path.join(root, `wt-${index}`)
      const branch = `grist/attempt-git-${index}`
      git(repo, ["worktree", "add", "-b", branch, directory, base])
      writeAttemptMarker(directory, { groupID: GROUP, index })
      return { index, name: `attempt-git-${index}`, directory, branch }
    })
  }

  /** The attempts' work, written into their worktrees by execRun:
   * attempt 1 is a small fix; attempt 2 is a bigger change that adds
   * a regression test file and modifies the existing test file;
   * attempt 3 changes code but fails verification. */
  function writeWork(attempt: AttemptEnv): void {
    if (attempt.index === 1) {
      fs.appendFileSync(path.join(attempt.directory, "calc.py"), "\n\ndef subtract(a, b):\n    return a - b\n")
    }
    if (attempt.index === 2) {
      fs.appendFileSync(
        path.join(attempt.directory, "calc.py"),
        "\n\ndef subtract(a, b):\n    return a - b\n\n\ndef multiply(a, b):\n    return a * b\n\n\ndef divide(a, b):\n    return a / b\n",
      )
      fs.appendFileSync(path.join(attempt.directory, "test_calc.py"), "\n    def test_subtract(self):\n        pass\n")
      fs.writeFileSync(
        path.join(attempt.directory, "test_regression.py"),
        "import unittest\n\n\nclass TestRegression(unittest.TestCase):\n    def test_multiply(self):\n        pass\n",
      )
    }
    if (attempt.index === 3) {
      fs.appendFileSync(path.join(attempt.directory, "calc.py"), "\n\ndef broken(:\n")
    }
  }

  async function seedPending(attempts: AttemptEnv[]): Promise<void> {
    for (const attempt of attempts) {
      await createPendingMemoryStore(attempt.directory).remember({
        content: `Attempt ${attempt.index} verified fix notes.`,
        container: path.basename(attempt.directory),
        outcome: "tests_passed",
        sessionID: `ses_${attempt.index}`,
        metadata: { signature: `sig-git-${attempt.index}` },
      })
    }
  }

  function gitDeps(repo: string, overrides: Partial<AttemptsDeps>): AttemptsDeps {
    return baseDeps({
      execRun: async (attempt) => {
        // Staggered finishes keep the verdict order deterministic: 1, 2, 3.
        await new Promise((resolve) => setTimeout(resolve, (attempt.index - 1) * 20))
        writeWork(attempt)
        return { sessionID: `ses_${attempt.index}`, ok: true }
      },
      verify: async (attempt) => ({ status: attempt.index === 3 ? "failed" : "passed" }),
      removeAttempt: async (attempt) => {
        try {
          git(repo, ["worktree", "remove", "--force", attempt.directory])
          return { removed: true }
        } catch (error) {
          return { removed: false, error: error instanceof Error ? error.message : "worktree remove failed" }
        }
      },
      ...overrides,
    })
  }

  async function runGitAttempts(repo: string, base: string, overrides: Partial<AttemptsDeps> = {}) {
    const attempts = makeWorktrees(repo, base, 3)
    await seedPending(attempts)
    const summary = await runAttempts(
      { groupID: GROUP, attempts, verifyCommand: "python3 -m unittest", targetDirectory: repo, base },
      gitDeps(repo, overrides),
    )
    return { attempts, summary }
  }

  function expectedDiffstat(repo: string, base: string, branch: string) {
    let files = 0
    let additions = 0
    let deletions = 0
    for (const line of git(repo, ["diff", "--numstat", `${base}...${branch}`]).split("\n")) {
      if (!line.trim()) continue
      const [added, deleted] = line.split("\t")
      files++
      if (added !== "-") additions += Number(added) || 0
      if (deleted !== "-") deletions += Number(deleted) || 0
    }
    return { files, additions, deletions }
  }

  gitTest("two passers: the alsoVerified branch survives its worktree, with git's own diffstat and a working adopt", async () => {
    const { repo, base } = makeRepo()
    const { summary } = await runGitAttempts(repo, base)
    expect(summary.winnerIndex).toBe(1)
    expect(summary.distillationDeferred).toBe(true)
    const loser = summary.attempts.find((attempt) => attempt.index === 2)
    expect(loser).toMatchObject({ alsoVerified: true, branchKept: true, removed: true, verification: "passed" })

    // Done-when 1: the branch resolves; the worktree is gone.
    expect(git(repo, ["rev-parse", "--verify", "refs/heads/grist/attempt-git-2"])).toHaveLength(40)
    expect(fs.existsSync(path.join(root, "wt-2"))).toBe(false)
    expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain("wt-2")

    // Done-when 2: the recorded diffstat matches git's own numbers
    // for the same range, and the test annotation names the truth:
    // attempt 2 added test_regression.py and modified test_calc.py,
    // while the winner's smaller diff touched no tests.
    const expected = expectedDiffstat(repo, base, "grist/attempt-git-2")
    expect(loser?.diffstat).toMatchObject(expected)
    expect(expected.files).toBe(3)
    expect(loser?.diffstat?.testsAdded).toEqual(["test_regression.py"])
    expect(loser?.diffstat?.testsModified).toEqual(["test_calc.py"])
    const winner = summary.attempts.find((attempt) => attempt.index === 1)
    expect(winner?.diffstat).toMatchObject(expectedDiffstat(repo, base, "grist/attempt-git-1"))
    expect(winner?.diffstat?.testsAdded).toEqual([])
    expect(winner?.diffstat?.testsModified).toEqual([])

    // The summary carries the comparison block: both passers, the
    // kept branches, and the adopt command.
    const rendered = formatAttemptsSummary(summary)
    expect(rendered).toContain("Passing attempts, for review (winner first)")
    expect(rendered).toContain("adopt: git merge grist/attempt-git-2")
    expect(rendered).toContain("Kept branches: grist/attempt-git-1, grist/attempt-git-2")
    expect(rendered).toContain(`grist attempts adopt ${GROUP} <index>`)
    expect(rendered).toContain("test_regression.py")

    // Adopting the alsoVerified branch in a scratch clone yields
    // exactly that attempt's tree.
    const scratch = path.join(root, "scratch")
    git(root, ["clone", repo, scratch])
    git(scratch, ["config", "user.email", "attempts@test"])
    git(scratch, ["config", "user.name", "Attempts Test"])
    git(scratch, ["merge", "origin/grist/attempt-git-2"])
    expect(fs.readFileSync(path.join(scratch, "calc.py"), "utf8").trimEnd()).toBe(
      git(repo, ["show", "grist/attempt-git-2:calc.py"]),
    )
    expect(fs.existsSync(path.join(scratch, "test_regression.py"))).toBe(true)

    // Done-when 3: nothing at all has been promoted yet — in
    // particular, zero records from the alsoVerified attempt.
    expect(((await createFileStore({ cwd: repo }).list?.()) ?? [])).toHaveLength(0)
  })

  gitTest("adopting the alsoVerified attempt promotes exactly its records and discards the winner's (D-AVR5)", async () => {
    const { repo, base } = makeRepo()
    await runGitAttempts(repo, base)
    // A non-passer cannot be adopted.
    await expect(adoptAttemptGroup({ targetDirectory: repo, groupID: GROUP, index: 3 })).rejects.toThrow("did not pass")
    const adopted = await adoptAttemptGroup({ targetDirectory: repo, groupID: GROUP, index: 2 })
    expect(adopted.record).toMatchObject({ adoptedIndex: 2, distilled: true })
    expect(adopted.promotion.promoted).toHaveLength(1)
    const records = (await createFileStore({ cwd: repo }).list?.()) ?? []
    expect(records).toHaveLength(1)
    expect(records[0]?.sessionID).toBe("ses_2")
    expect(records[0]?.container).toBe("repo")
    // The winner's retained capture was discarded, never promoted.
    expect(fs.existsSync(retainedPendingPath(repo, GROUP, 1))).toBe(false)
    // Adoption is settled: it cannot be switched after the fact.
    await expect(adoptAttemptGroup({ targetDirectory: repo, groupID: GROUP, index: 1 })).rejects.toThrow("already distilled")
  })

  gitTest("prune settles distillation on the winner and removes the kept alsoVerified branches (D-AVR4)", async () => {
    const { repo, base } = makeRepo()
    await runGitAttempts(repo, base)
    const results = await pruneAttemptGroups({ targetDirectory: repo, repoDirectory: repo })
    expect(results).toHaveLength(1)
    expect(results[0]?.deletedBranches).toEqual(["grist/attempt-git-2"])
    expect(results[0]?.closed).toBe(true)
    expect(results[0]?.promotion.promoted).toHaveLength(1)
    // Done-when 8 (default path): adopting nothing promotes the winner's.
    const records = (await createFileStore({ cwd: repo }).list?.()) ?? []
    expect(records).toHaveLength(1)
    expect(records[0]?.sessionID).toBe("ses_1")
    // Done-when 4: no orphan attempt branches remain from the group;
    // the winner's own branch is untouched (its environment is kept).
    expect(() => git(repo, ["rev-parse", "--verify", "refs/heads/grist/attempt-git-2"])).toThrow()
    expect(git(repo, ["rev-parse", "--verify", "refs/heads/grist/attempt-git-1"])).toHaveLength(40)
    expect(listAttemptGroupRecords(repo)).toHaveLength(0)
  })

  gitTest("winner-environment cleanup closes the group the same way (D-AVR4)", async () => {
    const { repo, base } = makeRepo()
    await runGitAttempts(repo, base)
    // A different environment's removal closes nothing.
    const untouched = await closeAttemptGroupsForEnvironment({
      targetDirectory: repo,
      repoDirectory: repo,
      environmentName: "attempt-git-2",
    })
    expect(untouched).toHaveLength(0)
    expect(git(repo, ["rev-parse", "--verify", "refs/heads/grist/attempt-git-2"])).toHaveLength(40)
    expect(((await createFileStore({ cwd: repo }).list?.()) ?? [])).toHaveLength(0)
    const closed = await closeAttemptGroupsForEnvironment({
      targetDirectory: repo,
      repoDirectory: repo,
      environmentName: "attempt-git-1",
    })
    expect(closed).toHaveLength(1)
    expect(closed[0]?.deletedBranches).toEqual(["grist/attempt-git-2"])
    expect(() => git(repo, ["rev-parse", "--verify", "refs/heads/grist/attempt-git-2"])).toThrow()
    const records = (await createFileStore({ cwd: repo }).list?.()) ?? []
    expect(records).toHaveLength(1)
    expect(records[0]?.sessionID).toBe("ses_1")
    expect(listAttemptGroupRecords(repo)).toHaveLength(0)
  })

  gitTest("a single passer promotes at the verdict and keeps nothing (regression)", async () => {
    const { repo, base } = makeRepo()
    const attempts = makeWorktrees(repo, base, 3)
    await seedPending(attempts)
    const summary = await runAttempts(
      { groupID: GROUP, attempts, verifyCommand: "python3 -m unittest", targetDirectory: repo, base },
      gitDeps(repo, { verify: async (attempt) => ({ status: attempt.index === 1 ? "passed" : "failed" }) }),
    )
    expect(summary.winnerIndex).toBe(1)
    expect(summary.distillationDeferred).toBe(false)
    expect(summary.attempts.find((attempt) => attempt.index === 1)).toMatchObject({ promoted: 1, distillation: "promoted" })
    const records = (await createFileStore({ cwd: repo }).list?.()) ?? []
    expect(records).toHaveLength(1)
    expect(records[0]?.sessionID).toBe("ses_1")
    // No group is retained, the summary has no comparison block, and
    // the losers kept nothing: no diffstat, no kept branch content
    // (their branches still point at the base from creation).
    expect(listAttemptGroupRecords(repo)).toHaveLength(0)
    expect(formatAttemptsSummary(summary)).not.toContain("Passing attempts")
    const loser = summary.attempts.find((attempt) => attempt.index === 2)
    expect(loser?.branchKept).toBe(false)
    expect(loser?.diffstat).toBeUndefined()
    expect(git(repo, ["rev-parse", "grist/attempt-git-2"])).toBe(base)
    expect(fs.existsSync(path.join(root, "wt-2"))).toBe(false)
  })

  gitTest("no passer: nothing is kept and nothing distills (regression)", async () => {
    const { repo, base } = makeRepo()
    const attempts = makeWorktrees(repo, base, 3)
    await seedPending(attempts)
    const summary = await runAttempts(
      { groupID: GROUP, attempts, verifyCommand: "python3 -m unittest", targetDirectory: repo, base },
      gitDeps(repo, { verify: async () => ({ status: "failed" }) }),
    )
    expect(summary.winnerIndex).toBeUndefined()
    expect(summary.distillationDeferred).toBe(false)
    expect(listAttemptGroupRecords(repo)).toHaveLength(0)
    expect(((await createFileStore({ cwd: repo }).list?.()) ?? [])).toHaveLength(0)
    expect(summary.attempts.every((attempt) => attempt.removed && !attempt.branchKept && attempt.diffstat === undefined)).toBe(true)
  })

  gitTest("the winner is reviewable before the slowest attempt finishes (incremental review)", async () => {
    const { repo, base } = makeRepo()
    const attempts = makeWorktrees(repo, base, 3)
    await seedPending(attempts)
    const events: AttemptsProgress[] = []
    let slowestFinished = false
    const passingBeforeSlowest: number[] = []
    const summary = await runAttempts(
      { groupID: GROUP, attempts, verifyCommand: "python3 -m unittest", targetDirectory: repo, base },
      gitDeps(repo, {
        execRun: async (attempt) => {
          // Finish order 1, 2, 3 with the slowest far behind.
          await new Promise((resolve) => setTimeout(resolve, attempt.index === 3 ? 400 : (attempt.index - 1) * 50))
          writeWork(attempt)
          if (attempt.index === 3) slowestFinished = true
          return { sessionID: `ses_${attempt.index}`, ok: true }
        },
        onProgress: (event) => {
          events.push(event)
          if (event.type === "attempt_passing" && !slowestFinished) passingBeforeSlowest.push(event.index)
        },
      }),
    )
    expect(summary.winnerIndex).toBe(1)
    // Both passers were declared (with diffstats) while attempt 3
    // was still running.
    expect(passingBeforeSlowest).toEqual([1, 2])
    const winnerEvent = events.find((event) => event.type === "attempt_passing" && event.index === 1)
    expect(winnerEvent?.type === "attempt_passing" && winnerEvent.diffstat?.files).toBe(1)
    const finishedSlowestAt = events.findIndex((event) => event.type === "attempt_finished" && event.index === 3)
    const winnerDeclaredAt = events.findIndex((event) => event.type === "winner")
    expect(winnerDeclaredAt).toBeGreaterThanOrEqual(0)
    expect(winnerDeclaredAt).toBeLessThan(finishedSlowestAt)
  })
})
