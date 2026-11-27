import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { eq } from "drizzle-orm"
import { createHash } from "node:crypto"
import { lstat, mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { Node } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Environment } from "@opencode/schema/environment"
import { CheckpointID } from "@opencode/schema/environment-id"
import { Database } from "../database/database.js"
import { AbsolutePath } from "../schema.js"
import { Project } from "../project.js"
import { ProjectTable } from "../project/sql.js"
import { Git } from "../git.js"
import { gitExecutable } from "../util/git-executable.js"
import { EnvironmentRegistry } from "./registry.js"
import { Sandbox } from "./sandbox.js"

export const Checkpoint = Environment.Checkpoint
export type Checkpoint = typeof Checkpoint.Type

export const CreateInput = Environment.CheckpointCreateInput
export type CreateInput = typeof CreateInput.Type

export const ListInput = Environment.CheckpointListInput
export type ListInput = typeof ListInput.Type

export const RestoreInput = Environment.CheckpointRestoreInput
export type RestoreInput = typeof RestoreInput.Type

export const RestoreResult = Environment.CheckpointRestoreResult
export type RestoreResult = typeof RestoreResult.Type

export class CheckpointNotFoundError extends Schema.TaggedError<CheckpointNotFoundError>()(
  "Environment.CheckpointNotFoundError",
  {
    environmentName: Schema.String,
    checkpointID: Schema.String,
  },
) {}

export class MissingWorktreeError extends Schema.TaggedError<MissingWorktreeError>()(
  "Environment.MissingWorktreeError",
  {
    environmentName: Schema.String,
    directory: Schema.String,
  },
) {}

export class DirtyTreeError extends Schema.TaggedError<DirtyTreeError>()("Environment.DirtyTreeError", {
  environmentName: Schema.String,
  paths: Schema.Array(Schema.String),
}) {}

export class VerificationError extends Schema.TaggedError<VerificationError>()("Environment.VerificationError", {
  environmentName: Schema.String,
  checkpointID: Schema.String,
  differences: Schema.Array(Schema.String),
}) {}

export class OperationError extends Schema.TaggedError<OperationError>()("Environment.CheckpointOperationError", {
  message: Schema.String,
}) {}

export type Error =
  | Project.NotFoundError
  | EnvironmentRegistry.NotFoundError
  | CheckpointNotFoundError
  | MissingWorktreeError
  | DirtyTreeError
  | VerificationError
  | OperationError

export interface Interface {
  readonly create: (input: CreateInput) => Effect.Effect<Checkpoint, Error>
  readonly list: (input: ListInput) => Effect.Effect<Environment.CheckpointList, Error>
  readonly restore: (input: RestoreInput) => Effect.Effect<RestoreResult, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/EnvironmentCheckpoint") {}

/**
 * The stored checkpoint manifest (spec §4.2): the wire `Environment.Checkpoint`
 * fields plus the journal heads the spec asks the manifest to carry. Stored as
 * JSON in the project's checkpoint store — a local, provenance-linked artifact.
 * Environments are local objects and the gateway stores no environment records
 * in v1 (§4.3), so the manifest rides the local `.grist/` state, not the team
 * object store; its provenance fields (environment, session) mirror the
 * filesystem artifact shape so a later slice can publish it unchanged.
 */
const StoredManifest = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String,
  environmentID: Schema.String,
  environmentName: Schema.String,
  kind: Environment.Kind,
  branch: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
  checkpointCommit: Schema.Boolean,
  message: Schema.optional(Schema.String),
  sessionID: Schema.optional(Schema.String),
  backendSnapshotID: Schema.NullOr(Schema.String),
  files: Schema.Array(Environment.CheckpointFile),
  stateFiles: Schema.Array(Environment.CheckpointStateFile),
  journalHeads: Schema.Record(
    Schema.String,
    Schema.Struct({ entries: Schema.Number, lastEntryID: Schema.optional(Schema.String) }),
  ),
  createdAt: Schema.Number,
})
type StoredManifest = typeof StoredManifest.Type

/** `.grist/` subtrees that are never part of checkpointed state: the checkpoint store itself, and sandbox scratch (sockets, recorded policy — re-recorded on restore). */
const EXCLUDED_STATE_DIRS: ReadonlySet<string> = new Set(["checkpoints", "sandbox"])
const EXCLUDE_PATHSPEC = ":(exclude).grist"

interface StateCapture {
  files: { path: string; hash: string; size: number }[]
  journalHeads: Record<string, { entries: number; lastEntryID?: string }>
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const database = yield* Database.Service
    const db = database.db
    const registry = yield* EnvironmentRegistry.Service
    const gitService = yield* Git.Service
    const proc = yield* AppProcess.Service

    const project = Effect.fnUntraced(function* (projectID: Project.ID) {
      const row = yield* db.select().from(ProjectTable).where(eq(ProjectTable.id, projectID)).get().pipe(Effect.orDie)
      if (!row) return yield* new Project.NotFoundError({ projectID })
      return row
    })

    const git = Effect.fnUntraced(function* (cwd: string, args: readonly string[]) {
      return yield* proc
        .run(ChildProcess.make(gitExecutable, [...args], { cwd, extendEnv: true, stdin: "ignore" }))
        .pipe(
          Effect.map((result) => ({
            exitCode: result.exitCode,
            text: result.stdout.toString("utf8"),
            stderr: result.stderr.toString("utf8"),
          })),
          Effect.orElseSucceed(() => ({ exitCode: 1, text: "", stderr: "" })),
        )
    })

    const gitOrFail = Effect.fnUntraced(function* (cwd: string, args: readonly string[], what: string) {
      const result = yield* git(cwd, args)
      if (result.exitCode !== 0)
        return yield* new OperationError({
          message: `git ${args[0]} failed while ${what}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`,
        })
      return result.text
    })

    const head = Effect.fnUntraced(function* (cwd: string) {
      const result = yield* git(cwd, ["rev-parse", "HEAD"])
      return result.exitCode === 0 ? result.text.trim() : undefined
    })

    const objectFormat = Effect.fnUntraced(function* (cwd: string) {
      const result = yield* git(cwd, ["rev-parse", "--show-object-format"])
      return result.exitCode === 0 ? result.text.trim() : "sha1"
    })

    /** Tracked inventory of a commit: every tree entry outside `.grist/` (state is checkpointed separately, §4.2). */
    const inventory = Effect.fnUntraced(function* (cwd: string, commit: string) {
      const text = yield* gitOrFail(cwd, ["ls-tree", "-r", "-z", commit], "listing the checkpoint tree")
      return text
        .split("\0")
        .filter(Boolean)
        .flatMap((entry) => {
          const tab = entry.indexOf("\t")
          if (tab < 0) return []
          const [mode, , hash] = entry.slice(0, tab).split(" ")
          const file = entry.slice(tab + 1)
          if (!mode || !hash || file === ".grist" || file.startsWith(".grist/")) return []
          return [{ path: file, hash, mode }]
        })
    })

    /** Working-tree status records outside `.grist/`: `{ status, path }` for modified tracked files and untracked files alike. */
    const statusRecords = Effect.fnUntraced(function* (cwd: string) {
      const text = yield* gitOrFail(
        cwd,
        ["status", "--porcelain=v1", "-z", "--", ".", EXCLUDE_PATHSPEC],
        "checking the working tree",
      )
      const records = text.split("\0").filter(Boolean)
      const parsed: { status: string; path: string }[] = []
      for (let index = 0; index < records.length; index++) {
        const record = records[index]!
        parsed.push({ status: record.slice(0, 2), path: record.slice(3) })
        // Rename/copy entries carry a second record with the source path.
        if (record.startsWith("R") || record.startsWith("C")) index++
      }
      return parsed
    })

    const storeRoot = (projectWorktree: string, environmentName: string) =>
      path.join(projectWorktree, ".grist", "checkpoints", environmentName)

    const readStateFile = (full: string) =>
      Effect.tryPromise({
        try: () => readFile(full),
        catch: (cause) => new OperationError({ message: `Failed to read state file ${full}: ${String(cause)}` }),
      })

    /** Walk an environment's `.grist/` state dir, hashing every regular file into the capture and copying it into the snapshot dir. */
    const walkState: (input: {
      dir: string
      rel: string
      snapshotDir: string
      capture: StateCapture
    }) => Effect.Effect<void, OperationError> = Effect.fnUntraced(function* (input: {
      dir: string
      rel: string
      snapshotDir: string
      capture: StateCapture
    }) {
      const entries = yield* fs
        .readDirectoryEntries(AbsolutePath.make(input.dir))
        .pipe(
          Effect.mapError(
            (cause) => new OperationError({ message: `Failed to read state directory ${input.dir}: ${cause.message}` }),
          ),
        )
      for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
        const entryRel = input.rel ? `${input.rel}/${entry.name}` : entry.name
        if (!input.rel && entry.type === "directory" && EXCLUDED_STATE_DIRS.has(entry.name)) continue
        const full = path.join(input.dir, entry.name)
        if (entry.type === "directory") {
          yield* walkState({ dir: full, rel: entryRel, snapshotDir: input.snapshotDir, capture: input.capture })
          continue
        }
        // Only regular files (and symlinks to them) are state; sockets, fifos, and devices are runtime ephemera.
        if (entry.type !== "file" && entry.type !== "symlink") continue
        const bytes = yield* readStateFile(full)
        const target = path.join(input.snapshotDir, entryRel)
        yield* Effect.tryPromise({
          try: async () => {
            await mkdir(path.dirname(target), { recursive: true })
            await writeFile(target, bytes)
          },
          catch: (cause) => new OperationError({ message: `Failed to snapshot state file ${entryRel}: ${String(cause)}` }),
        })
        input.capture.files.push({
          path: entryRel,
          hash: createHash("sha256").update(bytes).digest("hex"),
          size: bytes.length,
        })
        if (entryRel.endsWith(".json")) {
          try {
            const parsed: unknown = JSON.parse(bytes.toString("utf8"))
            if (Array.isArray(parsed)) {
              const last: unknown = parsed[parsed.length - 1]
              const lastEntryID =
                typeof last === "object" && last !== null && "id" in last && typeof last.id === "string" ? last.id : undefined
              input.capture.journalHeads[entryRel] = { entries: parsed.length, ...(lastEntryID ? { lastEntryID } : {}) }
            }
          } catch {
            // Not a JSON journal; its content hash above is the record that matters.
          }
        }
      }
    })

    const captureState = Effect.fnUntraced(function* (stateDir: string, snapshotDir: string) {
      const capture: StateCapture = { files: [], journalHeads: {} }
      if (yield* fs.isDir(AbsolutePath.make(stateDir)))
        yield* walkState({ dir: stateDir, rel: "", snapshotDir, capture })
      capture.files.sort((a, b) => a.path.localeCompare(b.path))
      return capture
    })

    /** Delete state files (within the captured scope) that the manifest does not know about. */
    const pruneState: (input: {
      dir: string
      rel: string
      wanted: ReadonlySet<string>
    }) => Effect.Effect<void, OperationError> =
      Effect.fnUntraced(function* (input: { dir: string; rel: string; wanted: ReadonlySet<string> }) {
        const entries = yield* fs
          .readDirectoryEntries(AbsolutePath.make(input.dir))
          .pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (!entries) return
        for (const entry of entries) {
          const entryRel = input.rel ? `${input.rel}/${entry.name}` : entry.name
          if (!input.rel && entry.type === "directory" && EXCLUDED_STATE_DIRS.has(entry.name)) continue
          const full = path.join(input.dir, entry.name)
          if (entry.type === "directory") {
            yield* pruneState({ dir: full, rel: entryRel, wanted: input.wanted })
            continue
          }
          if (!input.wanted.has(entryRel))
            yield* Effect.tryPromise({
              try: () => rm(full, { force: true }),
              catch: (cause) => new OperationError({ message: `Failed to remove stale state file ${entryRel}: ${String(cause)}` }),
            })
        }
      })

    /** Make an environment's `.grist/` state dir match the snapshot exactly (within the captured scope), then re-record sandbox policy if the jail's scratch was not part of it. */
    const restoreState = Effect.fnUntraced(function* (
      environment: EnvironmentRegistry.Info,
      snapshotDir: string,
      manifest: StoredManifest,
    ) {
      const stateDir = path.join(environment.directory!, ".grist")
      yield* pruneState({ dir: stateDir, rel: "", wanted: new Set(manifest.stateFiles.map((file) => file.path)) })
      for (const file of manifest.stateFiles) {
        const target = path.join(stateDir, file.path)
        yield* Effect.tryPromise({
          try: async () => {
            await mkdir(path.dirname(target), { recursive: true })
            await writeFile(target, await readFile(path.join(snapshotDir, file.path)))
          },
          catch: (cause) => new OperationError({ message: `Failed to restore state file ${file.path}: ${String(cause)}` }),
        })
      }
      if (environment.kind === "sandbox") {
        const policyFile = path.join(stateDir, "sandbox", "policy.json")
        if (!(yield* fs.existsSafe(AbsolutePath.make(policyFile)))) {
          const policy = Sandbox.policyFor({ directory: environment.directory! })
          const summary = yield* Sandbox.summaryFor({ directory: environment.directory! })
          yield* Sandbox.recordPolicy(policy, summary).pipe(Effect.orDie)
        }
      }
    })

    /** Verify restored `.grist/` state against the manifest hashes. Returns the differences (empty = exact). */
    const verifyState = Effect.fnUntraced(function* (stateDir: string, manifest: StoredManifest) {
      const differences: string[] = []
      for (const file of manifest.stateFiles) {
        const bytes = yield* Effect.tryPromise({
          try: () => readFile(path.join(stateDir, file.path)),
          catch: () => new OperationError({ message: "unreadable" }),
        }).pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (!bytes) {
          differences.push(`state missing: .grist/${file.path}`)
          continue
        }
        if (createHash("sha256").update(bytes).digest("hex") !== file.hash) differences.push(`state differs: .grist/${file.path}`)
      }
      return differences
    })

    /**
     * Verify the working tree against the manifest: HEAD must be the checkpoint
     * commit, its tree must equal the manifest inventory, and every file's bytes
     * must hash to the recorded blob hash. Untracked files count as differences
     * only when `untracked` is "fail" (worktree kinds); `local` leaves them be.
     */
    const verifyFiles = Effect.fnUntraced(function* (
      cwd: string,
      manifest: StoredManifest,
      untracked: "fail" | "ignore",
    ) {
      const differences: string[] = []
      const format = yield* objectFormat(cwd)
      const commit = manifest.commit
      const currentHead = yield* head(cwd)
      if (commit && currentHead !== commit)
        differences.push(`HEAD is ${currentHead ?? "unborn"}, expected checkpoint commit ${commit}`)
      if (currentHead) {
        const current = yield* inventory(cwd, currentHead)
        const currentByPath = new Map(current.map((file) => [file.path, file]))
        for (const file of manifest.files) {
          const found = currentByPath.get(file.path)
          if (!found) differences.push(`missing from HEAD tree: ${file.path}`)
          else if (found.hash !== file.hash || found.mode !== file.mode) differences.push(`HEAD tree differs: ${file.path}`)
        }
        for (const file of current)
          if (!manifest.files.some((entry) => entry.path === file.path)) differences.push(`unexpected in HEAD tree: ${file.path}`)
      }
      for (const file of manifest.files) {
        if (file.mode === "160000") continue // gitlink: the recorded commit hash is the whole state
        const full = path.join(cwd, file.path)
        const info = yield* Effect.tryPromise({ try: () => lstat(full), catch: () => new OperationError({ message: "unreadable" }) }).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        )
        if (!info) {
          differences.push(`missing: ${file.path}`)
          continue
        }
        const bytes = yield* Effect.tryPromise({
          try: async () => (info.isSymbolicLink() ? Buffer.from(await readlink(full)) : await readFile(full)),
          catch: () => new OperationError({ message: "unreadable" }),
        }).pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (!bytes) {
          differences.push(`unreadable: ${file.path}`)
          continue
        }
        const hash = createHash(format === "sha256" ? "sha256" : "sha1")
          .update(Buffer.from(`blob ${bytes.length}\0`))
          .update(bytes)
          .digest("hex")
        if (hash !== file.hash) differences.push(`differs: ${file.path}`)
      }
      const records = yield* statusRecords(cwd)
      for (const record of records) {
        if (record.status === "??" && untracked === "ignore") continue
        differences.push(`working tree not clean: ${record.path}`)
      }
      return differences
    })

    const toCheckpoint = (manifest: StoredManifest): Checkpoint =>
      Environment.Checkpoint.make({
        id: CheckpointID.make(manifest.id),
        environmentID: Environment.ID.make(manifest.environmentID),
        environmentName: manifest.environmentName,
        kind: manifest.kind,
        branch: manifest.branch,
        commit: manifest.commit,
        checkpointCommit: manifest.checkpointCommit,
        message: manifest.message,
        sessionID: manifest.sessionID,
        backendSnapshotID: null,
        files: manifest.files,
        stateFiles: manifest.stateFiles,
        time: { created: DateTime.makeUnsafe(manifest.createdAt) },
      })

    const readManifest = Effect.fnUntraced(function* (projectWorktree: string, environmentName: string, checkpointID: string) {
      // Checkpoint ids are `chk_` + ascending-id characters; anything else can
      // never name a checkpoint and must not reach the filesystem path.
      if (!/^[A-Za-z0-9_-]+$/.test(checkpointID)) return undefined
      const file = path.join(storeRoot(projectWorktree, environmentName), checkpointID, "manifest.json")
      const raw = yield* fs.readFileStringSafe(AbsolutePath.make(file)).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (raw === undefined) return undefined
      return yield* Effect.tryPromise({
        try: async () => Schema.decodeUnknownSync(StoredManifest)(JSON.parse(raw) as unknown),
        catch: (cause) => cause,
      }).pipe(Effect.catch(() => Effect.succeed(undefined)))
    })

    const writeManifest = Effect.fnUntraced(function* (projectWorktree: string, manifest: StoredManifest) {
      const dir = path.join(storeRoot(projectWorktree, manifest.environmentName), manifest.id)
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(dir, { recursive: true })
          await writeFile(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
        },
        catch: (cause) => new OperationError({ message: `Failed to write checkpoint manifest: ${String(cause)}` }),
      })
    })

    return Service.of({
      create: Effect.fn("EnvironmentCheckpoint.create")(function* (input: CreateInput) {
        const row = yield* project(input.projectID)
        const environment = yield* registry.resolve({ projectID: input.projectID, name: input.name })
        const directory = environment.directory
        if (!directory) return yield* new OperationError({ message: `Environment ${input.name} has no directory` })
        if (environment.kind !== "local" && !(yield* fs.isDir(AbsolutePath.make(directory))))
          return yield* new MissingWorktreeError({ environmentName: input.name, directory })
        const id = CheckpointID.create()
        const createdAt = Date.now()
        const snapshotDir = path.join(storeRoot(row.worktree, input.name), id, "state")

        if (environment.kind === "local") {
          // §4.2: a local checkpoint records state against the user's current
          // checkout — no commit step, nothing freezes the working tree.
          const commit = yield* head(directory)
          if (!commit)
            return yield* new OperationError({
              message: "The local environment has no commits yet; make an initial commit before checkpointing it",
            })
          const branchResult = yield* git(directory, ["branch", "--show-current"])
          const branch = branchResult.exitCode === 0 && branchResult.text.trim() ? branchResult.text.trim() : undefined
          const files = yield* inventory(directory, commit)
          const capture = yield* captureState(path.join(directory, ".grist"), snapshotDir)
          const manifest: StoredManifest = {
            version: 1,
            id,
            environmentID: environment.id,
            environmentName: input.name,
            kind: "local",
            branch,
            commit,
            checkpointCommit: false,
            message: input.message,
            sessionID: input.sessionID,
            backendSnapshotID: null,
            files,
            stateFiles: capture.files,
            journalHeads: capture.journalHeads,
            createdAt,
          }
          yield* writeManifest(row.worktree, manifest)
          return toCheckpoint(manifest)
        }

        // Worktree/sandbox: commit the working tree to the environment's
        // branch (a checkpoint commit, distinguishable by its subject and
        // trailer), then inventory the resulting tree. `.grist/` is excluded
        // from the commit — state is captured separately, per §4.2.
        const headBefore = yield* head(directory)
        yield* gitOrFail(directory, ["add", "-A", "--", ".", EXCLUDE_PATHSPEC], "staging the checkpoint")
        const treeAfter = (yield* gitOrFail(directory, ["write-tree"], "writing the checkpoint tree")).trim()
        const headTree = headBefore
          ? (yield* gitOrFail(directory, ["rev-parse", `${headBefore}^{tree}`], "reading the current tree")).trim()
          : undefined
        const changed = treeAfter !== headTree
        if (changed) {
          const subject = `grist checkpoint: ${input.message ?? id}`
          yield* gitOrFail(
            directory,
            ["-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", subject, "-m", `Grist-Checkpoint: ${id}`],
            "committing the checkpoint",
          )
        }
        const commit = yield* head(directory)
        if (!commit) return yield* new OperationError({ message: `Checkpoint commit did not land for environment ${input.name}` })
        const files = yield* inventory(directory, commit)
        const capture = yield* captureState(path.join(directory, ".grist"), snapshotDir)
        const manifest: StoredManifest = {
          version: 1,
          id,
          environmentID: environment.id,
          environmentName: input.name,
          kind: environment.kind,
          branch: environment.branch,
          commit,
          checkpointCommit: changed,
          message: input.message,
          sessionID: input.sessionID,
          backendSnapshotID: null,
          files,
          stateFiles: capture.files,
          journalHeads: capture.journalHeads,
          createdAt,
        }
        yield* writeManifest(row.worktree, manifest)
        return toCheckpoint(manifest)
      }),
      list: Effect.fn("EnvironmentCheckpoint.list")(function* (input: ListInput) {
        const row = yield* project(input.projectID)
        yield* registry.resolve({ projectID: input.projectID, name: input.name })
        const root = storeRoot(row.worktree, input.name)
        if (!(yield* fs.isDir(AbsolutePath.make(root)))) return []
        const entries = yield* fs
          .readDirectoryEntries(AbsolutePath.make(root))
          .pipe(
            Effect.mapError(
              (cause) => new OperationError({ message: `Failed to list checkpoints: ${cause.message}` }),
            ),
          )
        const manifests: StoredManifest[] = []
        for (const entry of entries) {
          if (entry.type !== "directory") continue
          const manifest = yield* readManifest(row.worktree, input.name, entry.name)
          if (manifest) manifests.push(manifest)
        }
        return manifests.toSorted((a, b) => b.createdAt - a.createdAt).map(toCheckpoint)
      }),
      restore: Effect.fn("EnvironmentCheckpoint.restore")(function* (input: RestoreInput) {
        const row = yield* project(input.projectID)
        const environment = yield* registry.resolve({ projectID: input.projectID, name: input.name })
        const manifest = yield* readManifest(row.worktree, input.name, input.checkpointID)
        if (!manifest) return yield* new CheckpointNotFoundError({ environmentName: input.name, checkpointID: input.checkpointID })
        const directory = environment.directory
        if (!directory) return yield* new OperationError({ message: `Environment ${input.name} has no directory` })
        const snapshotDir = path.join(storeRoot(row.worktree, input.name), input.checkpointID, "state")
        const notes: string[] = []
        if (manifest.environmentID !== environment.id) notes.push(`checkpoint was taken from a previous environment named ${input.name}`)

        if (manifest.kind === "local") {
          // §4.2: restoring a local checkpoint is explicitly best-effort. The
          // `.grist/` state restores exactly (hash-verified below); the repo
          // side checks out the recorded commit — detached, labeled — and
          // untracked files are left as they are.
          const commit = manifest.commit
          if (!commit) return yield* new OperationError({ message: "Local checkpoint records no commit to restore" })
          const current = yield* head(directory)
          const dirty = (yield* statusRecords(directory)).map((record) => record.path)
          if (dirty.length > 0 && !input.force) return yield* new DirtyTreeError({ environmentName: input.name, paths: dirty })
          if (current !== commit || input.force) {
            yield* gitOrFail(
              directory,
              input.force ? ["checkout", "-f", "-q", commit] : ["checkout", "-q", commit],
              "checking out the checkpoint commit",
            )
            notes.push(
              `your checkout is now detached at ${commit.slice(0, 12)}` +
                (manifest.branch ? ` (return with: git checkout ${manifest.branch})` : ""),
            )
          }
          notes.push("local restore is best-effort: .grist state restored exactly; untracked files were left as they are")
          yield* restoreState(environment, snapshotDir, manifest)
          const differences = [
            ...(yield* verifyFiles(directory, manifest, "ignore")),
            ...(yield* verifyState(path.join(directory, ".grist"), manifest)),
          ]
          if (differences.length > 0)
            return yield* new VerificationError({
              environmentName: input.name,
              checkpointID: input.checkpointID,
              differences: differences.slice(0, 100),
            })
          return Environment.CheckpointRestoreResult.make({
            checkpointID: input.checkpointID,
            environmentName: input.name,
            commit,
            verified: true,
            filesChecked: manifest.files.length,
            stateFilesChecked: manifest.stateFiles.length,
            note: notes.join("; "),
          })
        }

        // Worktree/sandbox: recreate the worktree if it was deleted — the
        // checkpoint survives it by design (§4.6 done criterion).
        if (!(yield* fs.isDir(AbsolutePath.make(directory)))) {
          const repository = yield* gitService.repo.discover(AbsolutePath.make(row.worktree))
          if (!repository) return yield* new OperationError({ message: `Project at ${row.worktree} is not a git repository` })
          yield* git(row.worktree, ["worktree", "prune"])
          yield* Effect.tryPromise({
            try: () => mkdir(path.dirname(directory), { recursive: true }),
            catch: (cause) => new OperationError({ message: `Failed to prepare worktree parent: ${String(cause)}` }),
          })
          yield* gitService.worktree
            .create({ repository, directory: AbsolutePath.make(directory), ref: environment.branch })
            .pipe(
              Effect.mapError(
                (cause) => new OperationError({ message: `Failed to recreate worktree for ${input.name}: ${cause.message}` }),
              ),
            )
          // The Git service adds worktrees detached; an environment's worktree
          // lives on its branch (the registry invariant), so re-attach it —
          // the reset below then moves the branch to the checkpoint commit.
          if (environment.branch)
            yield* gitOrFail(directory, ["checkout", "-q", environment.branch], "re-attaching the environment branch")
          yield* fs.makeDirectory(AbsolutePath.make(path.join(directory, ".grist")), { recursive: true }).pipe(Effect.orDie)
          notes.push(`worktree was missing and has been recreated on branch ${environment.branch ?? ""}`)
        }
        const commit = manifest.commit
        if (!commit) return yield* new OperationError({ message: "Checkpoint records no commit to restore" })
        const headBeforeRestore = yield* head(directory)
        const dirty = (yield* statusRecords(directory)).map((record) => record.path)
        if (dirty.length > 0 && !input.force) return yield* new DirtyTreeError({ environmentName: input.name, paths: dirty })
        yield* gitOrFail(directory, ["reset", "--hard", "-q", commit], "resetting to the checkpoint commit")
        if (input.force) yield* gitOrFail(directory, ["clean", "-fd", "-e", ".grist", "--", "."], "removing untracked files")
        if (headBeforeRestore && headBeforeRestore !== commit)
          notes.push(
            `branch ${environment.branch ?? ""} moved back from ${headBeforeRestore.slice(0, 12)} to the checkpoint commit; the later commits remain in the reflog`,
          )
        yield* restoreState(environment, snapshotDir, manifest)
        const differences = [
          ...(yield* verifyFiles(directory, manifest, "fail")),
          ...(yield* verifyState(path.join(directory, ".grist"), manifest)),
        ]
        if (differences.length > 0)
          return yield* new VerificationError({
            environmentName: input.name,
            checkpointID: input.checkpointID,
            differences: differences.slice(0, 100),
          })
        return Environment.CheckpointRestoreResult.make({
          checkpointID: input.checkpointID,
          environmentName: input.name,
          commit,
          verified: true,
          filesChecked: manifest.files.length,
          stateFilesChecked: manifest.stateFiles.length,
          note: notes.length > 0 ? notes.join("; ") : undefined,
        })
      }),
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Database.node, Git.node, EnvironmentRegistry.node, AppProcess.node],
})

export * as EnvironmentCheckpoint from "./checkpoint.js"
