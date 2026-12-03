import { optional } from "@opencode/schema/schema"
import { Conversation } from "@opencode/schema/conversation"
import { Environment } from "@opencode/schema/environment"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { LocationQuery, locationQueryOpenApi } from "./location.js"
import { InvalidRequestError } from "../errors.js"

/**
 * Grist-owned surfaces (D5): the per-project memory store and code map,
 * exposed read/write over the same location-scoped API as everything
 * else. Memory records mirror @grist-ai/logic's MemoryRecord — the
 * file store under `<directory>/.grist/memory.json` is the source of
 * truth for the local backend.
 */
export const GristMemoryRecord = Schema.Struct({
  id: Schema.String,
  content: Schema.String,
  container: Schema.String,
  outcome: Schema.Literals(["tests_passed", "user_approved", "user_corrected", "check_failed"]),
  weight: Schema.Number,
  createdAt: Schema.Number,
  sessionID: optional(Schema.String),
  metadata: optional(Schema.Record(Schema.String, Schema.String)),
}).annotate({ identifier: "Grist.MemoryRecord" })

export const GristMemoryList = Schema.Struct({
  backend: Schema.String,
  records: Schema.Array(GristMemoryRecord),
}).annotate({ identifier: "Grist.MemoryList" })

export const GristCodeMapSummary = Schema.Struct({
  available: Schema.Boolean,
  detail: Schema.String,
  nodes: Schema.Number,
  edges: Schema.Number,
  top: Schema.Array(
    Schema.Struct({ id: Schema.String, label: Schema.String, degree: Schema.Number }),
  ),
}).annotate({ identifier: "Grist.CodeMapSummary" })

/**
 * The drawable slice of the code map: the most-connected nodes
 * (bounded, 300 by default) with the edges among them, each node's
 * community, and a deterministic server-side layout normalized to
 * the unit square — positions are a pure function of the graph, so
 * every client draws the same map.
 */
/**
 * The outcome of a code map build: the fresh graph's counts, so the
 * app can confirm what was built before it re-reads the map.
 */
export const GristCodeMapBuildResult = Schema.Struct({
  nodes: Schema.Number,
  edges: Schema.Number,
  communities: Schema.Number,
}).annotate({ identifier: "Grist.CodeMapBuildResult" })

export const GristCodeMapGraph = Schema.Struct({
  available: Schema.Boolean,
  detail: Schema.String,
  totalNodes: Schema.Number,
  totalEdges: Schema.Number,
  communities: Schema.Number,
  nodes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      degree: Schema.Number,
      community: Schema.Number,
      x: Schema.Number,
      y: Schema.Number,
    }),
  ),
  edges: Schema.Array(Schema.Struct({ source: Schema.String, target: Schema.String })),
}).annotate({ identifier: "Grist.CodeMapGraph" })

const ForgetPayload = Schema.Struct({
  id: Schema.String,
})

export const GristEnvironmentList = Schema.Struct({
  environments: Schema.Array(Environment.Info),
}).annotate({ identifier: "Grist.EnvironmentList" })

const EnvironmentCreatePayload = Schema.Struct({
  name: Environment.Name,
  kind: Environment.Kind,
})

const EnvironmentRemovePayload = Schema.Struct({
  name: Environment.Name,
  force: optional(Schema.Boolean),
})

export const GristEnvironmentCheckpointList = Schema.Struct({
  checkpoints: Schema.Array(Environment.Checkpoint),
}).annotate({ identifier: "Grist.EnvironmentCheckpointList" })

const EnvironmentCheckpointCreatePayload = Schema.Struct({
  name: Environment.Name,
  message: optional(Schema.String),
  sessionID: optional(Schema.String),
})

const EnvironmentCheckpointListParams = Schema.Struct({
  name: Environment.Name,
}).annotate({ identifier: "Grist.EnvironmentCheckpointListParams" })

const EnvironmentCheckpointRestorePayload = Schema.Struct({
  name: Environment.Name,
  checkpointID: Schema.String,
  force: optional(Schema.Boolean),
})

export const GristConversationList = Schema.Struct({
  conversations: Schema.Array(Conversation.Info),
}).annotate({ identifier: "Grist.ConversationList" })

const ActorRunPayload = Schema.Struct({
  actor: Schema.String,
  message: Schema.String,
  conversationID: optional(Schema.String),
  title: optional(Schema.String),
})

export const GristActorRunResult = Schema.Struct({
  sessionID: Schema.String,
  conversationID: Schema.String,
  actor: Schema.String,
  driver: Schema.String,
  status: Schema.Literals(["succeeded", "failed", "interrupted"]),
  grade: Schema.Literals(["verified", "attested", "failed"]),
  text: optional(Schema.String),
  error: optional(Schema.String),
}).annotate({ identifier: "Grist.ActorRunResult" })

/**
 * One actor the app can offer for a location (S-FAN1): a registration
 * or a built-in, with whether it can actually run on this machine
 * right now. Availability is presence-only — an installed CLI says
 * nothing about whether it is logged in.
 */
export const GristActor = Schema.Struct({
  name: Schema.String,
  driver: Schema.String,
  tier: Schema.String,
  costClass: Schema.String,
  builtin: Schema.Boolean,
  command: optional(Schema.String),
  available: Schema.Boolean,
}).annotate({ identifier: "Grist.Actor" })

export const GristActorList = Schema.Struct({
  actors: Schema.Array(GristActor),
}).annotate({ identifier: "Grist.ActorList" })

const RunStopPayload = Schema.Struct({
  conversationID: Schema.String,
})

/**
 * How many in-flight runs a stop request actually interrupted.
 * Zero is a normal answer: the run may have settled just before
 * the stop arrived, and its result is already on its way back.
 */
export const GristRunStopResult = Schema.Struct({
  stopped: Schema.Number,
}).annotate({ identifier: "Grist.RunStopResult" })

/**
 * The effective team actor policy for a location (S-UNI5), resolved
 * the way the run spine resolves it — the project's own container
 * first, the team-global policy as fallback — plus the metered
 * spend recorded against the project's container, so a cap can be
 * read next to what it has already consumed. `own` is false when
 * the effective policy is the team-global one; saving always writes
 * the project's own container.
 */
export const GristActorPolicy = Schema.Struct({
  present: Schema.Boolean,
  container: Schema.String,
  own: Schema.Boolean,
  deny: Schema.Array(Schema.String),
  allow: Schema.Array(Schema.String),
  meteredCapUsd: Schema.optional(Schema.Number),
  denyMcpServers: Schema.Array(Schema.String),
  denyMcpTools: Schema.Array(Schema.String),
  denyMcpEffects: Schema.Array(Schema.String),
  meteredSpendUsd: Schema.Number,
  meteredRuns: Schema.Number,
  unpricedRuns: Schema.Number,
}).annotate({ identifier: "Grist.ActorPolicy" })

/** The full policy document, as saved. Fields the caller does not
 * govern (the brokered-MCP denies) ride along so a save never
 * silently drops them. */
const ActorPolicySetPayload = Schema.Struct({
  deny: Schema.Array(Schema.String),
  allow: Schema.Array(Schema.String),
  meteredCapUsd: Schema.optional(Schema.Number),
  denyMcpServers: Schema.Array(Schema.String),
  denyMcpTools: Schema.Array(Schema.String),
  denyMcpEffects: Schema.Array(Schema.String),
})

/** `stored` is true when the gateway accepted the save at once;
 * false means it is queued locally (it governs locally immediately
 * and pushes on the next sync). */
export const GristActorPolicySaveResult = Schema.Struct({
  stored: Schema.Boolean,
  container: Schema.String,
}).annotate({ identifier: "Grist.ActorPolicySaveResult" })

/**
 * The machine's Grist account state (D-ONB2): whether a credential
 * is stored, which kind, and which gateway it belongs to. The
 * credential itself never crosses this API. Account state is
 * machine-global, so these endpoints take no location.
 */
export const GristAccount = Schema.Struct({
  signedIn: Schema.Boolean,
  kind: Schema.optional(Schema.String),
  gatewayUrl: Schema.String,
}).annotate({ identifier: "Grist.Account" })

/** A started device-code login: the page to approve on, the code
 * to confirm there, and the seconds before it expires. */
export const GristLoginStart = Schema.Struct({
  verificationUri: Schema.String,
  userCode: Schema.String,
  expiresIn: Schema.Number,
}).annotate({ identifier: "Grist.LoginStart" })

/** One poll of the in-flight device login: `none` when no login is
 * in flight on this server. On `approved` the credential is already
 * saved — the poll that reports it performs the save. */
export const GristLoginPoll = Schema.Struct({
  status: Schema.Union([
    Schema.Literal("pending"),
    Schema.Literal("approved"),
    Schema.Literal("expired"),
    Schema.Literal("none"),
  ]),
}).annotate({ identifier: "Grist.LoginPoll" })

export const GristFanoutSubtask = Schema.Struct({
  title: Schema.String,
  message: Schema.String,
  actor: Schema.String,
}).annotate({ identifier: "Grist.FanoutSubtask" })

const FanoutRunPayload = Schema.Struct({
  message: Schema.String,
  conversationID: optional(Schema.String),
  title: optional(Schema.String),
  subtasks: Schema.Array(GristFanoutSubtask),
})

const FanoutProposePayload = Schema.Struct({
  message: Schema.String,
  conversationID: optional(Schema.String),
  title: optional(Schema.String),
})

/**
 * A drafted split (S-FAN2, D-FAN2): the native session's proposed
 * subtasks for one prompt, returned for the user to review and edit
 * before anything runs. Nothing has executed at this point.
 */
export const GristFanoutProposal = Schema.Struct({
  conversationID: Schema.String,
  sessionID: Schema.String,
  subtasks: Schema.Array(GristFanoutSubtask),
}).annotate({ identifier: "Grist.FanoutProposal" })

/**
 * One subtask of a fan-out's lineage (S-FAN2): who ran it, how Grist
 * graded it, and whether its work landed in the project checkout or
 * is held on its branch for review.
 */
export const GristFanoutSubtaskResult = Schema.Struct({
  index: Schema.Number,
  title: Schema.String,
  actor: Schema.String,
  driver: optional(Schema.String),
  branch: Schema.String,
  sessionID: optional(Schema.String),
  status: Schema.Literals(["succeeded", "failed", "interrupted", "refused"]),
  grade: optional(Schema.Literals(["verified", "attested", "failed"])),
  landed: Schema.Boolean,
  heldReason: optional(Schema.String),
  text: optional(Schema.String),
  error: optional(Schema.String),
  startedAt: Schema.Number,
  endedAt: Schema.Number,
}).annotate({ identifier: "Grist.FanoutSubtaskResult" })

export const GristFanoutRunResult = Schema.Struct({
  fanoutID: Schema.String,
  conversationID: Schema.String,
  status: Schema.Literals(["succeeded", "partial", "failed", "interrupted"]),
  subtasks: Schema.Array(GristFanoutSubtaskResult),
}).annotate({ identifier: "Grist.FanoutRunResult" })

const ConversationCreatePayload = Schema.Struct({
  title: optional(Schema.String),
  createdBy: optional(Schema.String),
})

const ConversationShowParams = Schema.Struct({
  id: Conversation.ID,
}).annotate({ identifier: "Grist.ConversationShowParams" })

/**
 * One item of a conversation's posted stream (spec §5.1): the deliberate
 * subset of the linked sessions' thread items — user messages, assistant
 * results, outcomes, questions, file references, lifecycle notes. Raw tool
 * calls, reasoning, and shell detail never appear here; they stay in the
 * session inspect view.
 */
export const GristPostedItem = Schema.Struct({
  sessionID: Session.ID,
  /** The actor that ran the owning session (S-UNI1): an external agent definition's name; absent for native runs. */
  actor: optional(Schema.String),
  kind: Schema.Literals(["user", "message", "outcome", "question", "files", "lifecycle"]),
  text: optional(Schema.String),
  status: optional(Schema.Literals(["succeeded", "failed", "interrupted"])),
  /** The §4.4 trust grade of an external run's outcome (S-UNI2); only on outcome items of graded external sessions. */
  grade: optional(Schema.Literals(["verified", "attested", "failed"])),
  files: optional(Schema.Array(Schema.String)),
  event: optional(Schema.String),
  reason: optional(Schema.String),
  rung: optional(Schema.String),
}).annotate({ identifier: "Grist.PostedItem" })

export const GristConversationView = Schema.Struct({
  conversation: Conversation.Info,
  stream: Schema.Array(GristPostedItem),
  memory: Schema.Array(GristMemoryRecord),
}).annotate({ identifier: "Grist.ConversationView" })

export const GristGroup = HttpApiGroup.make("server.grist")
  .add(
    HttpApiEndpoint.get("grist.memory.list", "/api/grist/memory", {
      query: LocationQuery,
      success: GristMemoryList,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.memory.list",
          summary: "List memory records",
          description:
            "All verified-outcome memory records stored for the requested location's project, newest first (the D5 memory browser).",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.memory.forget", "/api/grist/memory/forget", {
      query: LocationQuery,
      payload: ForgetPayload,
      success: HttpApiSchema.NoContent,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.memory.forget",
          summary: "Forget a memory record",
          description: "Delete one memory record by id from the requested location's project store.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("grist.codeMap.get", "/api/grist/code-map", {
      query: LocationQuery,
      success: GristCodeMapSummary,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.codeMap.get",
          summary: "Code map summary",
          description:
            "Whole-graph summary of the requested location's code map (Graphify graph): availability, node/edge counts, and the most-connected landmark nodes.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("grist.codeMap.graph", "/api/grist/code-map/graph", {
      query: LocationQuery,
      success: GristCodeMapGraph,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.codeMap.graph",
          summary: "Code map display graph",
          description:
            "The drawable slice of the requested location's code map: the most-connected nodes (bounded) with the edges among them, community ids, and deterministic layout positions in the unit square, computed server-side from the Graphify graph.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.codeMap.build", "/api/grist/code-map/build", {
      query: LocationQuery,
      success: GristCodeMapBuildResult,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.codeMap.build",
          summary: "Build the code map",
          description:
            "Build (or rebuild) the requested location's code map in place: runs the graphify CLI's code pass over the project, a local AST extraction with no LLM and no API cost, and rewrites graphify-out/graph.json. The call blocks until the build finishes. A machine without the graphify CLI, a build already running for the project, and a failed extraction are returned as request errors with the reason. Semantic extraction of docs stays with the assistant-driven flow; this endpoint covers code.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("grist.environment.list", "/api/grist/environments", {
      query: LocationQuery,
      success: GristEnvironmentList,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.environment.list",
          summary: "List environments",
          description:
            "All environments for the requested location's project: the implicit local environment first, then stored worktree environments.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.environment.create", "/api/grist/environments/create", {
      query: LocationQuery,
      payload: EnvironmentCreatePayload,
      success: Environment.Info,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.environment.create",
          summary: "Create environment",
          description:
            "Create a worktree environment for the requested location's project: a git worktree on a grist/<name>-<id> branch with its own .grist state directory. The local environment is implicit and cannot be created; the sandbox kind is not yet available.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.environment.remove", "/api/grist/environments/remove", {
      query: LocationQuery,
      payload: EnvironmentRemovePayload,
      success: HttpApiSchema.NoContent,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.environment.remove",
          summary: "Remove environment",
          description:
            "Remove a worktree environment and its git worktree. The local environment cannot be removed.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.environment.checkpoint.create", "/api/grist/environments/checkpoint", {
      query: LocationQuery,
      payload: EnvironmentCheckpointCreatePayload,
      success: Environment.Checkpoint,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.environment.checkpoint.create",
          summary: "Checkpoint environment",
          description:
            "Take a checkpoint of an environment (spec §4.2): for worktree and sandbox kinds, commit the working tree to the environment's branch as a checkpoint commit and record a manifest of content hashes plus a snapshot of the environment's .grist state; for the local environment, record the manifest against the current checkout without committing.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("grist.environment.checkpoint.list", "/api/grist/environments/:name/checkpoints", {
      params: EnvironmentCheckpointListParams,
      query: LocationQuery,
      success: GristEnvironmentCheckpointList,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.environment.checkpoint.list",
          summary: "List environment checkpoints",
          description: "All checkpoints recorded for the named environment, most recent first.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.environment.checkpoint.restore", "/api/grist/environments/restore", {
      query: LocationQuery,
      payload: EnvironmentCheckpointRestorePayload,
      success: Environment.CheckpointRestoreResult,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.environment.checkpoint.restore",
          summary: "Restore environment checkpoint",
          description:
            "Restore an environment to a checkpoint: check out the checkpoint commit, restore the .grist state snapshot, and verify every file against the manifest hashes — a mismatch fails loudly. A worktree with changes that are not in the checkpoint is refused unless force is set; a deleted worktree is recreated. Restoring the local environment is best-effort and labeled in the result.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.actor.run", "/api/grist/actor-run", {
      query: LocationQuery,
      payload: ActorRunPayload,
      success: GristActorRunResult,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.actor.run",
          summary: "Run an external actor",
          description:
            "Execute one external actor run (S-FAN0) in the requested location's project through the same spine the CLI's run --actor funnels through: team policy, handoff packet, the run itself on the actor's own login, outcome grading by re-running the repo's check, and recording as a settled session in the target conversation (a new one, titled from the message, when no conversationID is given). The call blocks until the run finishes, like the native prompt. Actor availability, registration and policy refusals are returned as request errors with the spine's own message.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("grist.actor.list", "/api/grist/actors", {
      query: LocationQuery,
      success: GristActorList,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.actor.list",
          summary: "List available actors",
          description:
            "Every actor a run could name in the requested location (S-FAN1): the registrations (team sync journal first, then the materialized definition files — the CLI actors list composition) followed by the built-in Tier 1 actors they do not shadow, each with its availability on this machine. Uninstalled built-ins are included with available: false and the missing command named, so the app can show them greyed instead of failing a run to discover it.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("grist.actorPolicy.get", "/api/grist/actor-policy", {
      query: LocationQuery,
      success: GristActorPolicy,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.actorPolicy.get",
          summary: "Read the actor policy",
          description:
            "The effective team actor policy for the requested location (S-UNI5): deny list, allowlist, the metered spend cap, and the brokered-MCP denies, resolved from the local team mirror the way the run spine resolves them, with the metered spend recorded against the project's container alongside.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.actorPolicy.set", "/api/grist/actor-policy/set", {
      query: LocationQuery,
      payload: ActorPolicySetPayload,
      success: GristActorPolicySaveResult,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.actorPolicy.set",
          summary: "Save the actor policy",
          description:
            "Replace the requested location's own-container actor policy, through the same publish path the CLI uses: the document is validated the way the gateway will validate it, queued as a team object, and flushed — stored at once when the gateway accepts it, queued (and governing locally) when it cannot be reached. The gateway remains the authority and applies the account-holder check at push time. Team sync must be on for the project; with it off, the save is refused with that reason.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("grist.account.get", "/api/grist/account", {
      success: GristAccount,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "grist.account.get",
        summary: "Read the account state",
        description:
          "Whether this machine is signed in to a Grist account (D-ONB2), the credential kind, and the gateway it belongs to. The credential itself is never returned.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("grist.account.loginStart", "/api/grist/account/login/start", {
      success: GristLoginStart,
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "grist.account.loginStart",
        summary: "Start a device-code login",
        description:
          "Start the gateway's device-code sign-in (the same flow as `grist auth login --provider grist`): the gateway issues a user code and a verification page; the server holds the device code for the poll endpoint. Starting again replaces any login already in flight.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("grist.account.loginPoll", "/api/grist/account/login/poll", {
      success: GristLoginPoll,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "grist.account.loginPoll",
        summary: "Poll the device-code login",
        description:
          "One poll of the in-flight device login. On approval the credential is saved to the machine's Grist config before the answer returns, so an `approved` answer means the machine is signed in. A dropped poll is reported as `pending`, never as a denial.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("grist.runs.stop", "/api/grist/runs/stop", {
      query: LocationQuery,
      payload: RunStopPayload,
      success: GristRunStopResult,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.runs.stop",
          summary: "Stop in-flight runs in a conversation",
          description:
            "Interrupt every actor or fan-out run currently in flight in the named conversation (the app's stop control). In-flight actor processes are killed; a stopped fan-out lands nothing and keeps every subtask branch for review. The run calls themselves then return their settled interrupted results. The answer counts the runs the stop actually reached — zero when everything had already settled.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.fanout.run", "/api/grist/fanout-run", {
      query: LocationQuery,
      payload: FanoutRunPayload,
      success: GristFanoutRunResult,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.fanout.run",
          summary: "Run a split fan-out",
          description:
            "Execute an approved split (S-FAN2): each subtask runs through the actor-run spine in its own git worktree, in parallel, posting its settled session into the one conversation; Grist grades every subtask by re-running the repo's check in its worktree, then merges the verified (or attested) subtasks back in order. A subtask that fails, errors, or conflicts is held — its branch is kept for review — and the fan-out reads partial or failed rather than succeeded. The call blocks until every subtask settles, like the native prompt. A dirty working tree, a non-git project, and a split of fewer than two or more than five subtasks are refused up front.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.fanout.propose", "/api/grist/fanout-propose", {
      query: LocationQuery,
      payload: FanoutProposePayload,
      success: GristFanoutProposal,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.fanout.propose",
          summary: "Draft a fan-out split",
          description:
            "Draft a split for one prompt (S-FAN2, D-FAN2): a native session generates the proposed subtasks (title, self-contained instruction, and an actor chosen from the ones available on this machine) without running anything and without entering the conversation's history. The draft returns for the user to review and edit; only an approved split goes to the fan-out run endpoint. A reply that does not parse as a usable split is a request error, as is a machine with no actor available.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("grist.conversation.list", "/api/grist/conversations", {
      query: LocationQuery,
      success: GristConversationList,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.conversation.list",
          summary: "List conversations",
          description:
            "All conversations for the requested location's project, most recently created first, with their linked session ids composed from the sessions' conversation links. Sessions belonging to no stored conversation appear under auto-created one-session conversations, derived at read time (S-CONV2 grouping) — grouping never writes session or conversation rows.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("grist.conversation.create", "/api/grist/conversations/create", {
      query: LocationQuery,
      payload: ConversationCreatePayload,
      success: Conversation.Info,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.conversation.create",
          summary: "Create conversation",
          description:
            "Create a conversation (a durable human-facing thread of work) for the requested location's project. Sessions join it by recording its id at creation.",
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("grist.conversation.show", "/api/grist/conversations/:id", {
      params: ConversationShowParams,
      query: LocationQuery,
      success: GristConversationView,
      error: InvalidRequestError,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "grist.conversation.show",
          summary: "Show conversation",
          description:
            "One conversation with its posted stream — derived from the linked sessions via the thread-model classification, never stored — and the memory entries captured in those sessions. Auto-created (grouped) conversation ids resolve the same way.",
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "grist",
      description: "Grist-owned memory and code-map surfaces.",
    }),
  )
