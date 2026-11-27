import { describe, expect } from "bun:test"
import { $ } from "bun"
import fs from "fs/promises"
import { chmodSync, existsSync, mkdtempSync, symlinkSync, writeFileSync } from "fs"
import os from "os"
import path from "path"
import { Cause, Effect, Exit, Option } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/core/schema"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { Worktree } from "@opencode/core/worktree"
import { WorktreeTable } from "@opencode/core/worktree/sql"
import { EnvironmentRegistry } from "@opencode/core/environment/registry"
import { EnvironmentCheckpoint } from "@opencode/core/environment/checkpoint"
import { Environment } from "@opencode/schema/environment"
import { CheckpointID } from "@opencode/schema/environment-id"
import { initRepo } from "./fixture/git"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const data = mkdtempSync(path.join(os.tmpdir(), "opencode-env-checkpoint-"))

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, Project.node, Worktree.node, EnvironmentRegistry.node, EnvironmentCheckpoint.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(Global.layerWith({ data })),
      offlineModels,
    ],
  ),
)

const setup = Effect.fnUntraced(function* () {
  const tmp = yield* tmpdirScoped()
  yield* Effect.promise(() => initRepo(tmp.path))
  const directory = AbsolutePath.make(yield* Effect.promise(() => fs.realpath(tmp.path)))
  const projects = yield* Project.Service
  const resolved = yield* projects.resolve(directory)
  const { db } = yield* Database.Service
  yield* db
    .insert(WorktreeTable)
    .values({ project_id: resolved.id, directory })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  return { directory, projectID: resolved.id }
})

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return undefined
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  if (!error) return undefined
  return (error as { _tag: string })._tag
}

const failure = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return undefined
  return Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as { _tag: string } | undefined
}

const write = (file: string, content: string) =>
  Effect.promise(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
  })

const read = (file: string) => Effect.promise(() => fs.readFile(file, "utf8"))

const MEMORY = JSON.stringify([{ id: "mem_1", content: "the fix that worked", outcome: "tests_passed" }])

/** Create a worktree environment with two tracked files and one memory journal entry in its `.grist` state. */
const setupEnv = Effect.fnUntraced(function* (name: string) {
  const base = yield* setup()
  const registry = yield* EnvironmentRegistry.Service
  const created = yield* registry.create({ projectID: base.projectID, name: Environment.Name.make(name), kind: "worktree" })
  if (!created.directory) throw new Error("worktree environment must record a directory")
  const envDirectory = created.directory
  yield* write(path.join(envDirectory, "a.txt"), "alpha\n")
  yield* write(path.join(envDirectory, "sub", "b.txt"), "bravo\n")
  yield* write(path.join(envDirectory, ".grist", "memory.json"), MEMORY)
  return { ...base, created, envDirectory }
})

describe("EnvironmentCheckpoint", () => {
  it.live("checkpoint commits the working tree to the environment branch and records a hash manifest", () =>
    Effect.gen(function* () {
      const { directory: projectDir, projectID, created, envDirectory: directory } = yield* setupEnv("alpha")
      const checkpoints = yield* EnvironmentCheckpoint.Service
      const headBefore = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(directory).text())).trim()
      const checkpoint = yield* checkpoints.create({
        projectID,
        name: Environment.Name.make("alpha"),
        message: "mid-task state",
        sessionID: "ses_test",
      })
      expect(checkpoint.id.startsWith("chk_")).toBe(true)
      expect(checkpoint.environmentID).toBe(created.id)
      expect(checkpoint.kind).toBe("worktree")
      expect(checkpoint.branch).toBe(created.branch)
      expect(checkpoint.checkpointCommit).toBe(true)
      expect(checkpoint.commit).not.toBe(headBefore)
      expect(checkpoint.message).toBe("mid-task state")
      expect(checkpoint.sessionID).toBe("ses_test")
      expect(checkpoint.backendSnapshotID).toBeNull()
      expect(checkpoint.files.map((file) => file.path).toSorted()).toEqual(["a.txt", "sub/b.txt"])
      for (const file of checkpoint.files) expect(file.hash).toMatch(/^[0-9a-f]{40}$/)
      expect(checkpoint.stateFiles.map((file) => file.path)).toEqual(["memory.json"])
      // The checkpoint commit is on the environment branch, distinguishable, and excludes .grist state.
      const subject = (yield* Effect.promise(() => $`git log -1 --format=%s`.cwd(directory).text())).trim()
      expect(subject).toBe("grist checkpoint: mid-task state")
      const trailer = (yield* Effect.promise(() => $`git log -1 --format=%b`.cwd(directory).text())).trim()
      expect(trailer).toBe(`Grist-Checkpoint: ${checkpoint.id}`)
      const tree = (yield* Effect.promise(() => $`git ls-tree -r --name-only HEAD`.cwd(directory).text())).trim()
      expect(tree).not.toContain(".grist")
      // The manifest artifact lives in the project's checkpoint store with the journal head recorded.
      const manifest = JSON.parse(
        yield* read(path.join(projectDir, ".grist", "checkpoints", "alpha", checkpoint.id, "manifest.json")),
      ) as { journalHeads: Record<string, { entries: number; lastEntryID?: string }>; backendSnapshotID: null }
      expect(manifest.journalHeads["memory.json"]).toEqual({ entries: 1, lastEntryID: "mem_1" })
      expect(manifest.backendSnapshotID).toBeNull()
      const snapshot = yield* read(path.join(projectDir, ".grist", "checkpoints", "alpha", checkpoint.id, "state", "memory.json"))
      expect(snapshot).toBe(MEMORY)
    }),
  )

  it.live("checkpoint with no changes records HEAD without a new commit", () =>
    Effect.gen(function* () {
      const { projectID, envDirectory: directory } = yield* setupEnv("beta")
      const checkpoints = yield* EnvironmentCheckpoint.Service
      const first = yield* checkpoints.create({ projectID, name: Environment.Name.make("beta") })
      expect(first.checkpointCommit).toBe(true)
      const second = yield* checkpoints.create({ projectID, name: Environment.Name.make("beta") })
      expect(second.checkpointCommit).toBe(false)
      expect(second.commit).toBe(first.commit!)
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(directory).text())).trim()
      expect(head).toBe(first.commit!)
      const list = yield* checkpoints.list({ projectID, name: Environment.Name.make("beta") })
      expect(list.map((entry) => entry.id)).toEqual([second.id, first.id])
    }),
  )

  it.live("restore refuses a dirty worktree, then with force reproduces the checkpoint byte-for-byte", () =>
    Effect.gen(function* () {
      const { projectID, envDirectory: directory } = yield* setupEnv("gamma")
      const checkpoints = yield* EnvironmentCheckpoint.Service
      const checkpoint = yield* checkpoints.create({ projectID, name: Environment.Name.make("gamma") })
      // More work after the checkpoint: a modification, a deletion, a new untracked file, a new memory entry.
      yield* write(path.join(directory, "a.txt"), "alpha CHANGED\n")
      yield* Effect.promise(() => fs.rm(path.join(directory, "sub", "b.txt")))
      yield* write(path.join(directory, "c.txt"), "charlie\n")
      yield* write(path.join(directory, ".grist", "memory.json"), "[]")

      const refused = yield* Effect.exit(
        checkpoints.restore({ projectID, name: Environment.Name.make("gamma"), checkpointID: checkpoint.id, force: false }),
      )
      expect(failureTag(refused)).toBe("Environment.DirtyTreeError")
      const dirty = failure(refused) as unknown as { paths: string[] }
      expect(dirty.paths.toSorted()).toEqual(["a.txt", "c.txt", "sub/b.txt"])
      // The refusal changed nothing.
      expect(yield* read(path.join(directory, "a.txt"))).toBe("alpha CHANGED\n")

      const result = yield* checkpoints.restore({
        projectID,
        name: Environment.Name.make("gamma"),
        checkpointID: checkpoint.id,
        force: true,
      })
      expect(result.verified).toBe(true)
      expect(result.filesChecked).toBe(2)
      expect(result.stateFilesChecked).toBe(1)
      expect(yield* read(path.join(directory, "a.txt"))).toBe("alpha\n")
      expect(yield* read(path.join(directory, "sub", "b.txt"))).toBe("bravo\n")
      expect(yield* Effect.promise(() => fs.stat(path.join(directory, "c.txt")).then(() => true, () => false))).toBe(false)
      expect(yield* read(path.join(directory, ".grist", "memory.json"))).toBe(MEMORY)
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(directory).text())).trim()
      expect(head).toBe(checkpoint.commit!)
    }),
  )

  it.live("a checkpoint survives deleting the worktree; restore recreates it with state intact", () =>
    Effect.gen(function* () {
      const { projectID, created, envDirectory: directory } = yield* setupEnv("delta")
      const checkpoints = yield* EnvironmentCheckpoint.Service
      const registry = yield* EnvironmentRegistry.Service
      const checkpoint = yield* checkpoints.create({ projectID, name: Environment.Name.make("delta") })
      yield* Effect.promise(() => fs.rm(directory, { recursive: true, force: true }))
      const missing = yield* registry.resolve({ projectID, name: "delta" })
      expect(missing.status).toBe("missing")

      const result = yield* checkpoints.restore({
        projectID,
        name: Environment.Name.make("delta"),
        checkpointID: checkpoint.id,
        force: false,
      })
      expect(result.verified).toBe(true)
      expect(result.note).toContain("recreated")
      expect(yield* read(path.join(directory, "a.txt"))).toBe("alpha\n")
      // The memory entry captured before the checkpoint is back in the journal, byte-for-byte.
      expect(yield* read(path.join(directory, ".grist", "memory.json"))).toBe(MEMORY)
      const current = yield* Effect.promise(() => $`git branch --show-current`.cwd(directory).text())
      expect(current.trim()).toBe(created.branch!)
      const restored = yield* registry.resolve({ projectID, name: "delta" })
      expect(restored.status).toBe("active")
    }),
  )

  it.live("a tampered state snapshot fails restore verification loudly", () =>
    Effect.gen(function* () {
      const { directory: projectDir, projectID } = yield* setupEnv("epsilon")
      const checkpoints = yield* EnvironmentCheckpoint.Service
      const checkpoint = yield* checkpoints.create({ projectID, name: Environment.Name.make("epsilon") })
      const snapshotFile = path.join(projectDir, ".grist", "checkpoints", "epsilon", checkpoint.id, "state", "memory.json")
      yield* write(snapshotFile, "tampered")
      const exit = yield* Effect.exit(
        checkpoints.restore({ projectID, name: Environment.Name.make("epsilon"), checkpointID: checkpoint.id, force: false }),
      )
      expect(failureTag(exit)).toBe("Environment.VerificationError")
      const verification = failure(exit) as unknown as { differences: string[] }
      expect(verification.differences).toContain("state differs: .grist/memory.json")
    }),
  )

  it.live("restore of an unknown checkpoint fails with CheckpointNotFoundError", () =>
    Effect.gen(function* () {
      const { projectID } = yield* setupEnv("zeta")
      const checkpoints = yield* EnvironmentCheckpoint.Service
      const exit = yield* Effect.exit(
        checkpoints.restore({
          projectID,
          name: Environment.Name.make("zeta"),
          checkpointID: CheckpointID.make("chk_missing000"),
          force: false,
        }),
      )
      expect(failureTag(exit)).toBe("Environment.CheckpointNotFoundError")
      const list = yield* checkpoints.list({ projectID, name: Environment.Name.make("zeta") })
      expect(list).toEqual([])
    }),
  )

  it.live("local checkpoints record state without committing, and local restore is best-effort", () =>
    Effect.gen(function* () {
      const { directory, projectID } = yield* setup()
      const checkpoints = yield* EnvironmentCheckpoint.Service
      yield* write(path.join(directory, "tracked.txt"), "version one\n")
      yield* Effect.promise(async () => {
        await $`git add tracked.txt`.cwd(directory).quiet()
        await $`git commit -m one`.cwd(directory).quiet()
      })
      yield* write(path.join(directory, ".grist", "memory.json"), MEMORY)
      const headBefore = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(directory).text())).trim()
      const checkpoint = yield* checkpoints.create({ projectID, name: Environment.Name.make("local"), message: "local state" })
      expect(checkpoint.kind).toBe("local")
      expect(checkpoint.checkpointCommit).toBe(false)
      expect(checkpoint.commit).toBe(headBefore)
      expect(checkpoint.branch).toBeTruthy()
      expect(checkpoint.files.map((file) => file.path)).toEqual(["tracked.txt"])
      // The checkpoint store itself is never part of the captured state.
      expect(checkpoint.stateFiles.map((file) => file.path)).toEqual(["memory.json"])
      const headAfter = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(directory).text())).trim()
      expect(headAfter).toBe(headBefore)

      // Move the checkout forward and change the journal.
      yield* write(path.join(directory, "tracked.txt"), "version two\n")
      yield* Effect.promise(async () => {
        await $`git add tracked.txt`.cwd(directory).quiet()
        await $`git commit -m two`.cwd(directory).quiet()
      })
      yield* write(path.join(directory, ".grist", "memory.json"), "[]")

      const result = yield* checkpoints.restore({
        projectID,
        name: Environment.Name.make("local"),
        checkpointID: checkpoint.id,
        force: false,
      })
      expect(result.verified).toBe(true)
      expect(result.note).toContain("best-effort")
      expect(result.note).toContain("detached")
      expect(yield* read(path.join(directory, "tracked.txt"))).toBe("version one\n")
      expect(yield* read(path.join(directory, ".grist", "memory.json"))).toBe(MEMORY)
      const head = (yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(directory).text())).trim()
      expect(head).toBe(checkpoint.commit!)
    }),
  )
})

/** Run an effect with process.env.PATH replaced; restored on success and failure alike. */
const withPath = <A, E, R>(value: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const original = process.env.PATH
      process.env.PATH = value
      return original
    }),
    () => effect,
    (original) =>
      Effect.sync(() => {
        process.env.PATH = original
      }),
  )

/** A PATH directory whose bwrap/socat stubs exit 0 (tooling present, probe passes), with the real git linked in. */
const stubToolBin = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "opencode-stub-tools-"))
  for (const name of ["bwrap", "socat"]) {
    const file = path.join(dir, name)
    writeFileSync(file, "#!/bin/sh\nexit 0\n")
    chmodSync(file, 0o755)
  }
  for (const dirPath of (process.env.PATH ?? "").split(path.delimiter)) {
    const git = path.join(dirPath, "git")
    if (!existsSync(git)) continue
    symlinkSync(git, path.join(dir, "git"))
    break
  }
  return dir
}

describe("EnvironmentCheckpoint sandbox environments", () => {
  it.live("checkpoint and restore work through the same surface for a sandbox environment", () =>
    Effect.gen(function* () {
      const { projectID } = yield* setup()
      const registry = yield* EnvironmentRegistry.Service
      const checkpoints = yield* EnvironmentCheckpoint.Service
      // Sandbox creation probes the jail tooling; stub it the way the registry
      // tests do. The checkpoint machinery itself never enters the jail — the
      // state lives in the worktree either way.
      const created = yield* Effect.exit(
        withPath(
          process.platform === "linux" ? stubToolBin() : (process.env.PATH ?? ""),
          registry.create({ projectID, name: Environment.Name.make("jailed"), kind: "sandbox" }),
        ),
      )
      if (Exit.isFailure(created)) {
        expect(failureTag(created)).toBe("Environment.SandboxUnavailableError")
        return
      }
      const directory = created.value.directory!
      yield* write(path.join(directory, "jailed.txt"), "inside\n")
      const checkpoint = yield* checkpoints.create({ projectID, name: Environment.Name.make("jailed") })
      expect(checkpoint.kind).toBe("sandbox")
      expect(checkpoint.backendSnapshotID).toBeNull()
      expect(checkpoint.files.map((file) => file.path)).toEqual(["jailed.txt"])
      // Sandbox scratch (recorded policy) is not checkpointed state.
      expect(checkpoint.stateFiles.map((file) => file.path)).not.toContain("sandbox/policy.json")
      yield* write(path.join(directory, "jailed.txt"), "changed\n")
      const refused = yield* Effect.exit(
        checkpoints.restore({ projectID, name: Environment.Name.make("jailed"), checkpointID: checkpoint.id, force: false }),
      )
      expect(failureTag(refused)).toBe("Environment.DirtyTreeError")
      const result = yield* checkpoints.restore({
        projectID,
        name: Environment.Name.make("jailed"),
        checkpointID: checkpoint.id,
        force: true,
      })
      expect(result.verified).toBe(true)
      expect(yield* read(path.join(directory, "jailed.txt"))).toBe("inside\n")
    }),
  )
})
