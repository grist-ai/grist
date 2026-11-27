export * as Environment from "./environment.js"

import { Schema } from "effect"
import { CheckpointID, EnvironmentID, LOCAL_ENVIRONMENT_ID } from "./environment-id.js"
import { Project } from "./project.js"
import { AbsolutePath, DateTimeUtcFromMillis, optional } from "./schema.js"

export const ID = EnvironmentID
export type ID = EnvironmentID

export { LOCAL_ENVIRONMENT_ID }

/**
 * Environment names are slugs: they double as the worktree directory name
 * and the tail of the environment's branch (`grist/<name>-<short id>`), so
 * they stay lowercase, hyphenated, and short. `local` is reserved for
 * environment zero and can never name a stored environment.
 */
export const Name = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u),
  Schema.isMaxLength(48),
).pipe(Schema.brand("Environment.Name"), Schema.annotate({ identifier: "Environment.Name" }))
export type Name = typeof Name.Type

export const Kind = Schema.Literals(["local", "worktree", "sandbox"]).annotate({ identifier: "Environment.Kind" })
export type Kind = typeof Kind.Type

export const Status = Schema.Literals(["active", "missing"]).annotate({ identifier: "Environment.Status" })
export type Status = typeof Status.Type

/**
 * One sandbox policy surface as actually enforced on this machine. `full`
 * means the surface is enforced as specified; `degraded` means it is
 * enforced with a disclosed gap (the note says which); `unavailable` means
 * the surface cannot be enforced here at all. A degraded surface is always
 * disclosed, never silently presented as full.
 */
export const PolicySurface = Schema.Struct({
  status: Schema.Literals(["full", "degraded", "unavailable"]),
  note: optional(Schema.String),
}).annotate({ identifier: "Environment.PolicySurface" })
export interface PolicySurface extends Schema.Schema.Type<typeof PolicySurface> {}

/**
 * The sandbox policy summary carried by `sandbox` environment records:
 * which backend enforces the jail on this machine, the per-surface honesty
 * matrix for it, and the egress allowlist in force. Computed from the
 * record and the machine, never stored.
 */
export const PolicySummary = Schema.Struct({
  backend: Schema.Literals(["bwrap", "sandbox-exec", "none"]),
  filesystem: PolicySurface,
  network: PolicySurface,
  environment: PolicySurface,
  limits: PolicySurface,
  egressAllowlist: Schema.Array(Schema.String),
}).annotate({ identifier: "Environment.PolicySummary" })
export interface PolicySummary extends Schema.Schema.Type<typeof PolicySummary> {}

export const Info = Schema.Struct({
  id: ID,
  projectID: Project.ID,
  name: Schema.String,
  kind: Kind,
  /** Root path runs execute in: the project checkout for `local`, the worktree directory for `worktree`/`sandbox`. */
  directory: optional(AbsolutePath),
  /** The worktree environment's branch (`grist/<name>-<short id>`). */
  branch: optional(Schema.String),
  /** Machine identity for environments on this machine (OS hostname). */
  machine: optional(Schema.String),
  /** Account that created the environment, when known. Local records are single-user in v1 and leave it unset. */
  owner: optional(Schema.String),
  /** Sandbox policy summary; present only on `sandbox` records. */
  policy: optional(PolicySummary),
  status: Status,
  time: Schema.Struct({
    created: DateTimeUtcFromMillis,
    updated: DateTimeUtcFromMillis,
    used: optional(DateTimeUtcFromMillis),
  }),
}).annotate({ identifier: "Environment.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const CreateInput = Schema.Struct({
  projectID: Project.ID,
  name: Name,
  kind: Kind,
}).annotate({ identifier: "Environment.CreateInput" })
export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}

export const RemoveInput = Schema.Struct({
  projectID: Project.ID,
  name: Name,
  force: Schema.Boolean,
}).annotate({ identifier: "Environment.RemoveInput" })
export interface RemoveInput extends Schema.Schema.Type<typeof RemoveInput> {}

export const List = Schema.Array(Info).annotate({ identifier: "Environment.List" })
export type List = typeof List.Type

/** One tracked file in a checkpoint's inventory: its path in the repo and the git blob hash of its content. */
export const CheckpointFile = Schema.Struct({
  path: Schema.String,
  /** Git blob hash of the file's content at checkpoint time. Gitlinks (submodules) record the commit hash. */
  hash: Schema.String,
  /** Git tree mode (e.g. `100644`, `100755`, `120000` for a symlink, `160000` for a gitlink). */
  mode: Schema.String,
}).annotate({ identifier: "Environment.CheckpointFile" })
export interface CheckpointFile extends Schema.Schema.Type<typeof CheckpointFile> {}

/** One file of `.grist/` state captured by a checkpoint, hashed so restore can verify byte-for-byte. */
export const CheckpointStateFile = Schema.Struct({
  /** Path relative to the environment's `.grist/` directory. */
  path: Schema.String,
  /** SHA-256 of the file's bytes. */
  hash: Schema.String,
  size: Schema.Number,
}).annotate({ identifier: "Environment.CheckpointStateFile" })
export interface CheckpointStateFile extends Schema.Schema.Type<typeof CheckpointStateFile> {}

/**
 * A checkpoint of an environment (spec §4.2, D10): a git commit on the
 * environment's branch plus a manifest of content hashes. Never a filesystem
 * image. The manifest itself is stored locally as a provenance-linked artifact
 * under the project's `.grist/checkpoints/`; the gateway stores no environment
 * records in v1 (§4.3), so this summary is what the API returns.
 */
export const Checkpoint = Schema.Struct({
  id: CheckpointID,
  environmentID: ID,
  environmentName: Schema.String,
  kind: Kind,
  /** The environment's branch (worktree/sandbox kinds); the checkout's current branch for `local`, when on one. */
  branch: optional(Schema.String),
  /** The commit the checkpoint restores to: the checkpoint commit, or HEAD for `local` (which never commits). */
  commit: optional(Schema.String),
  /** True when taking this checkpoint created a commit on the environment's branch. Always false for `local`. */
  checkpointCommit: Schema.Boolean,
  message: optional(Schema.String),
  /** The session the checkpoint was taken from, when taken inside one. */
  sessionID: optional(Schema.String),
  /**
   * Reserved for a future remote sandbox backend's snapshot id (§4.4). The
   * local backend holds no state of its own, so this is always null in v1.
   */
  backendSnapshotID: Schema.NullOr(Schema.String),
  files: Schema.Array(CheckpointFile),
  stateFiles: Schema.Array(CheckpointStateFile),
  time: Schema.Struct({
    created: DateTimeUtcFromMillis,
  }),
}).annotate({ identifier: "Environment.Checkpoint" })
export interface Checkpoint extends Schema.Schema.Type<typeof Checkpoint> {}

export const CheckpointCreateInput = Schema.Struct({
  projectID: Project.ID,
  name: Name,
  message: optional(Schema.String),
  sessionID: optional(Schema.String),
}).annotate({ identifier: "Environment.CheckpointCreateInput" })
export interface CheckpointCreateInput extends Schema.Schema.Type<typeof CheckpointCreateInput> {}

export const CheckpointListInput = Schema.Struct({
  projectID: Project.ID,
  name: Name,
}).annotate({ identifier: "Environment.CheckpointListInput" })
export interface CheckpointListInput extends Schema.Schema.Type<typeof CheckpointListInput> {}

export const CheckpointRestoreInput = Schema.Struct({
  projectID: Project.ID,
  name: Name,
  checkpointID: CheckpointID,
  force: Schema.Boolean,
}).annotate({ identifier: "Environment.CheckpointRestoreInput" })
export interface CheckpointRestoreInput extends Schema.Schema.Type<typeof CheckpointRestoreInput> {}

/** The outcome of a verified restore: what was checked, and any honesty note the caller must surface. */
export const CheckpointRestoreResult = Schema.Struct({
  checkpointID: CheckpointID,
  environmentName: Schema.String,
  commit: optional(Schema.String),
  /** Hash verification ran over every manifest entry and passed; a failed verification is an error, never a result. */
  verified: Schema.Boolean,
  filesChecked: Schema.Number,
  stateFilesChecked: Schema.Number,
  /** Present when the restore carries a caveat the user must see (e.g. `local` restores are best-effort). */
  note: optional(Schema.String),
}).annotate({ identifier: "Environment.CheckpointRestoreResult" })
export interface CheckpointRestoreResult extends Schema.Schema.Type<typeof CheckpointRestoreResult> {}

export const CheckpointList = Schema.Array(Checkpoint).annotate({ identifier: "Environment.CheckpointList" })
export type CheckpointList = typeof CheckpointList.Type
