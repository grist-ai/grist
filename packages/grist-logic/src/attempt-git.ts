/**
 * Git operations for parallel-attempt retention (S-ENV4).
 *
 * When an attempt verifies, its branch must carry the attempt's work
 * or there is nothing to review: attempt runs leave their changes in
 * the worktree, uncommitted, and a worktree removal would take them
 * with it. So at verdict time the worktree's changes are committed to
 * the attempt's branch (checkpoint-style, `.grist` state excluded —
 * the marker and pending capture are bookkeeping, not work), and the
 * diffstat against the shared attempt base is read back from git.
 * These helpers are the only place the attempts policy shells out to
 * git; they run against real repositories in tests, never mocks.
 */
import { spawnSync } from "node:child_process"

export type AttemptDiffstat = {
  files: number
  additions: number
  deletions: number
  /** Test files the diff adds (git status A) — the "adds a regression
   * test the smaller change skipped" signal, called out on purpose. */
  testsAdded: string[]
  /** Test files the diff modifies (git status M). */
  testsModified: string[]
}

function git(directory: string, args: string[]): { status: number; stdout: string } {
  const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" })
  return { status: result.status ?? 1, stdout: result.stdout ?? "" }
}

function gitOrThrow(directory: string, args: string[]): string {
  const result = git(directory, args)
  if (result.status !== 0) throw new Error(`git ${args[0]} failed in ${directory}`)
  return result.stdout
}

const TEST_DIRECTORIES = new Set(["test", "tests", "__tests__", "spec", "specs"])

/** A path counts as a test when it lives under a test directory or
 * its file name follows a test naming convention (test_*.py,
 * *_test.go, *.test.ts, *.spec.tsx, …). Deliberately name-based: the
 * annotation is a review signal, not a coverage claim. */
export function isTestPath(file: string): boolean {
  const segments = file.split("/")
  if (segments.slice(0, -1).some((segment) => TEST_DIRECTORIES.has(segment))) return true
  const name = segments[segments.length - 1] ?? ""
  return /^test[_.-]/.test(name) || /[_.-](test|spec)\.[^.]+$/.test(name)
}

/**
 * Commit a worktree's outstanding changes to its checked-out branch,
 * excluding `.grist` state exactly the way checkpoints do. A clean
 * tree (the run committed its own work) is not an error: the branch
 * already carries the commits and `committed` is false.
 */
export function commitAttemptWorktree(directory: string, message: string): { committed: boolean } {
  gitOrThrow(directory, ["add", "-A", "--", ".", ":(exclude).grist"])
  if (git(directory, ["diff", "--cached", "--quiet"]).status === 0) return { committed: false }
  gitOrThrow(directory, ["commit", "-m", message])
  return { committed: true }
}

/** Diffstat of a branch against the attempt base, from git itself —
 * the same numbers `git diff --stat <base>...<branch>` reports, plus
 * the test-change annotation from the name-status listing. */
export function attemptDiffstat(input: { directory: string; base: string; branch: string }): AttemptDiffstat {
  const range = `${input.base}...${input.branch}`
  const numstat = gitOrThrow(input.directory, ["diff", "--numstat", range])
  const nameStatus = gitOrThrow(input.directory, ["diff", "--name-status", range])
  const statuses = new Map<string, string>()
  for (const line of nameStatus.split("\n")) {
    if (!line.trim()) continue
    const fields = line.split("\t")
    const file = fields[fields.length - 1]
    if (file) statuses.set(file, fields[0] ?? "")
  }
  let files = 0
  let additions = 0
  let deletions = 0
  for (const line of numstat.split("\n")) {
    if (!line.trim()) continue
    const [added, deleted] = line.split("\t")
    files++
    if (added !== "-") additions += Number(added) || 0
    if (deleted !== "-") deletions += Number(deleted) || 0
  }
  const testsAdded: string[] = []
  const testsModified: string[] = []
  for (const [file, status] of statuses) {
    if (!isTestPath(file)) continue
    if (status.startsWith("A")) testsAdded.push(file)
    else if (status.startsWith("M")) testsModified.push(file)
  }
  return { files, additions, deletions, testsAdded: testsAdded.toSorted(), testsModified: testsModified.toSorted() }
}

export function attemptBranchExists(directory: string, branch: string): boolean {
  return git(directory, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0
}

/** Delete a branch ref. Returns false when the branch is already gone
 * (or git refused, e.g. it is checked out somewhere) — callers report
 * rather than throw, because branch cleanup runs after the verdict. */
export function deleteAttemptBranch(directory: string, branch: string): boolean {
  return git(directory, ["branch", "-D", branch]).status === 0
}
