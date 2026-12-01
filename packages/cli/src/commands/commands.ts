import { Argument, Flag, GlobalFlag } from "effect/cli"
import { Schema } from "effect"
import { Spec } from "../framework/spec"
import { Updater } from "../services/updater"

export const PrintLogs = GlobalFlag.Setting("print-logs")({
  flag: Flag.Boolean("print-logs").pipe(
    Flag.withDescription("Print logs to stderr (server logs require --standalone)"),
    Flag.withDefault(false),
  ),
})

declare const OPENCODE_CLI_NAME: string | undefined

const ServerParams = {
  standalone: Flag.Boolean("standalone").pipe(
    Flag.withDescription("Run with a private server instead of the background service"),
    Flag.withDefault(false),
  ),
  server: Flag.String("server").pipe(
    Flag.withDescription("Connect to a server URL instead of the background service"),
    Flag.optional,
  ),
}

const PermissionParams = {
  auto: Flag.Boolean("auto").pipe(
    Flag.withDescription("Auto-approve permissions that are not explicitly denied"),
    Flag.withDefault(false),
  ),
  yolo: Flag.Boolean("yolo").pipe(Flag.withDefault(false), Flag.withHidden),
  dangerouslySkipPermissions: Flag.Boolean("dangerously-skip-permissions").pipe(
    Flag.withDefault(false),
    Flag.withHidden,
  ),
}

const Root = Spec.make(typeof OPENCODE_CLI_NAME === "string" ? OPENCODE_CLI_NAME : "opencode", {
  description: "Grist command line interface",
  params: {
    ...ServerParams,
    ...PermissionParams,
    directory: Argument.String("directory").pipe(
      Argument.withDescription("Directory to start OpenCode in"),
      Argument.optional,
    ),
    continue: Flag.Boolean("continue").pipe(
      Flag.withAlias("c"),
      Flag.withDescription("Continue the last session"),
      Flag.withDefault(false),
    ),
    session: Flag.String("session").pipe(
      Flag.withAlias("s"),
      Flag.withDescription("Session ID to continue, or to create if it does not exist"),
      Flag.optional,
    ),
    prompt: Flag.String("prompt").pipe(Flag.withDescription("Prompt to use"), Flag.optional),
  },
  commands: [
    Spec.make("upgrade", {
      description: "Upgrade Grist to the latest or a specific version",
      aliases: ["update"],
      params: {
        target: Argument.String("target").pipe(
          Argument.withDescription("Version to upgrade to (with or without a leading v)"),
          Argument.optional,
        ),
        method: Flag.Literals("method", Updater.methods).pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Installation method to use"),
          Flag.optional,
        ),
      },
    }),
    Spec.make("uninstall", {
      description: "Uninstall Grist and remove all related files",
      params: {
        dryRun: Flag.Boolean("dry-run").pipe(
          Flag.withDescription("Show what would be removed without removing"),
          Flag.withDefault(false),
        ),
        force: Flag.Boolean("force").pipe(
          Flag.withAlias("f"),
          Flag.withDescription("Skip confirmation prompts"),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("acp", {
      description: "Start an Agent Client Protocol server",
      params: {
        login: Flag.Boolean("login").pipe(
          Flag.withDescription("Run auth login instead of starting the server"),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("api", {
      description: "Make a request to the running server",
      params: {
        ...ServerParams,
        request: Argument.String("operation | method path").pipe(
          Argument.withDescription("OpenAPI operation ID, or an HTTP method followed by a path"),
          Argument.variadic({ min: 1, max: 2 }),
        ),
        data: Flag.String("data").pipe(Flag.withAlias("d"), Flag.withDescription("Request body"), Flag.optional),
        header: Flag.String("header").pipe(
          Flag.withAlias("H"),
          Flag.withDescription("Request header in name:value form"),
          Flag.atMost(100),
        ),
        param: Flag.KeyValuePair("param").pipe(Flag.withDescription("OpenAPI path or query parameter"), Flag.optional),
      },
    }),
    Spec.make("debug", {
      description: "Debugging and troubleshooting tools",
      commands: [
        Spec.make("agents", { description: "List all agents" }),
        Spec.make("config", { description: "List configuration sources" }),
        Spec.make("paths", {
          description: "Show global paths (data, config, cache, state)",
          params: {
            name: Argument.Literals("name", [
              "db",
              "home",
              "data",
              "config",
              "cache",
              "state",
              "tmp",
              "bin",
              "log",
              "repos",
            ]).pipe(
              Argument.withDescription(
                "Print only one path: db, home, data, config, cache, state, tmp, bin, log, repos",
              ),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("auth", {
      description: "manage integrations and credentials",
      commands: [
        Spec.make("list", {
          description: "list integrations and credentials",
          params: {
            ...ServerParams,
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("status", {
          description: "show Grist account sign-in status",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("login", {
          description: "connect an integration",
          params: {
            ...ServerParams,
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID, name, or well-known provider URL"),
              Argument.optional,
            ),
            provider: Flag.String("provider").pipe(
              Flag.withDescription("Provider to log in to (grist)"),
              Flag.optional,
            ),
            apiKey: Flag.String("api-key").pipe(
              Flag.withDescription("Grist API key (grist_sk_…) from the dashboard; skips the browser step"),
              Flag.optional,
            ),
            gatewayUrl: Flag.String("gateway-url").pipe(
              Flag.withDescription("Grist gateway URL (defaults to GRIST_GATEWAY_URL or https://grist.lol)"),
              Flag.optional,
            ),
            method: Flag.String("method").pipe(Flag.withDescription("Authentication method ID"), Flag.optional),
            answer: Flag.String("answer").pipe(
              Flag.withDescription("Provider form answer (key=value; repeat for multiple fields)"),
              Flag.atMost(100),
            ),
          },
        }),
        Spec.make("logout", {
          description: "log out of a saved account",
          params: {
            ...ServerParams,
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name (grist signs out of your Grist account)"),
              Argument.optional,
            ),
            credential: Argument.String("credential").pipe(
              Argument.withDescription("Credential ID or label (opens an account picker when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("export", {
          description: "print stored credentials, including secrets, as JSON",
          params: {
            ...ServerParams,
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name (exports every integration when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("import", {
          description: "import credentials exported by auth export",
          params: {
            ...ServerParams,
            file: Argument.String("file").pipe(
              Argument.withDescription("JSON file to import (reads stdin when omitted)"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("switch", {
          description: "switch the active account for an integration",
          params: {
            ...ServerParams,
            target: Argument.String("target").pipe(
              Argument.withDescription("Integration ID or name"),
              Argument.optional,
            ),
            credential: Argument.String("credential").pipe(
              Argument.withDescription("Credential ID or label (opens an account picker when omitted)"),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("team-memory", {
      description: "Manage team memory sync for this repository (opt-in, per repo)",
      commands: [
        Spec.make("enable", {
          description: "Opt this repository into team memory sync",
        }),
        Spec.make("disable", {
          description: "Stop team memory sync for this repository",
        }),
        Spec.make("status", {
          description: "Show team memory sync status for this repository",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
      ],
    }),
    Spec.make("team-objects", {
      description: "Share team skills, agent definitions, workflows and code maps from this repository (rides the team sync opt-in)",
      commands: [
        Spec.make("publish", {
          description: "Publish a local skill, agent definition, listener, workflow, code map or bot to your team",
          params: {
            path: Argument.String("path").pipe(
              Argument.withDescription("A SKILL.md file or skill directory, an agent definition .md file, a listener, workflow or bot .json file, or a code map graph .json file"),
            ),
            kind: Flag.Literals("kind", [
              "skill",
              "agent_definition",
              "listener",
              "workflow",
              "code_map",
              "bot",
              "actor_policy",
              "mcp_server",
            ]).pipe(
              Flag.withDescription("Object kind (inferred from the path when omitted)"),
              Flag.optional,
            ),
            description: Flag.String("description").pipe(
              Flag.withDescription("Skill description, for files whose frontmatter has none"),
              Flag.optional,
            ),
            branch: Flag.String("branch").pipe(
              Flag.withDescription(
                "Publish on a branch line with this label (skills and agent definitions): the first publish forks from the current head, later ones continue the branch",
              ),
              Flag.optional,
            ),
            global: Flag.Boolean("global").pipe(
              Flag.withDescription("Publish to the team-global container instead of this repo's"),
              Flag.withDefault(false),
            ),
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("status", {
          description: "Show team object sync status for this repository",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("export", {
          description: "Export the team's agent filesystem (memory, objects, history, audit trail) as a deterministic, git-friendly tree",
          params: {
            kind: Flag.Literals("kind", ["memory", "skill", "agent_definition", "artifact", "listener", "workflow"]).pipe(
              Flag.withDescription("Export only this kind (default: everything)"),
              Flag.optional,
            ),
            out: Flag.String("out").pipe(
              Flag.withDescription("Output directory (default: ./grist-export)"),
              Flag.optional,
            ),
            force: Flag.Boolean("force").pipe(
              Flag.withDescription("Write into a non-empty directory that is not a previous export"),
              Flag.withDefault(false),
            ),
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("acl", {
          description:
            "Per-container access control: an access list narrows which members can read and publish in a container (team owner or a container admin can change it)",
          commands: [
            Spec.make("list", {
              description: "Show a container's access grants and your effective access",
              params: {
                container: Argument.String("container").pipe(
                  Argument.withDescription("Container (defaults to this repo's)"),
                  Argument.optional,
                ),
                global: Flag.Boolean("global").pipe(
                  Flag.withDescription("Show the team-global container instead"),
                  Flag.withDefault(false),
                ),
                format: Flag.Literals("format", ["default", "json"]).pipe(
                  Flag.withDescription("Output format"),
                  Flag.withDefault("default"),
                ),
              },
            }),
            Spec.make("grant", {
              description:
                "Grant a team member read, write or admin access to a container — account sign-in only; a delegated API key cannot change access",
              params: {
                user: Argument.String("user-id").pipe(
                  Argument.withDescription("The member's public user ID (gu_…)"),
                ),
                access: Argument.String("access").pipe(
                  Argument.withDescription("read | write | admin"),
                ),
                container: Flag.String("container").pipe(
                  Flag.withDescription("Container (defaults to this repo's)"),
                  Flag.optional,
                ),
                global: Flag.Boolean("global").pipe(
                  Flag.withDescription("Grant in the team-global container instead"),
                  Flag.withDefault(false),
                ),
                format: Flag.Literals("format", ["default", "json"]).pipe(
                  Flag.withDescription("Output format"),
                  Flag.withDefault("default"),
                ),
              },
            }),
            Spec.make("revoke", {
              description:
                "Revoke a team member's grant in a container — revoking the last grant returns the container to the membership baseline",
              params: {
                user: Argument.String("user-id").pipe(
                  Argument.withDescription("The member's public user ID (gu_…)"),
                ),
                container: Flag.String("container").pipe(
                  Flag.withDescription("Container (defaults to this repo's)"),
                  Flag.optional,
                ),
                global: Flag.Boolean("global").pipe(
                  Flag.withDescription("Revoke in the team-global container instead"),
                  Flag.withDefault(false),
                ),
                format: Flag.Literals("format", ["default", "json"]).pipe(
                  Flag.withDescription("Output format"),
                  Flag.withDefault("default"),
                ),
              },
            }),
          ],
        }),
      ],
    }),
    Spec.make("listener", {
      description: "Run queued listener requests for this repository (opt-in, per repo and per machine)",
      commands: [
        Spec.make("enable", {
          description: "Opt this machine into running listener requests for this repository",
        }),
        Spec.make("disable", {
          description: "Stop this machine from running listener requests for this repository",
        }),
        Spec.make("status", {
          description: "Show listener runner status for this repository on this machine",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("run-once", {
          description: "Claim and execute at most one queued listener request for this repository",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("watch", {
          description: "Poll for queued listener requests and execute them as they arrive (Ctrl-C to stop)",
        }),
        Spec.make("ask", {
          description:
            "Post a question to the approvals inbox from inside an unattended run — a human decides, and the answer resumes the session",
          params: {
            boundary: Argument.String("boundary").pipe(
              Argument.withDescription(
                "The cross-boundary action needing a decision: send | deploy | spend-beyond-envelope | write-outside-environment",
              ),
            ),
            question: Argument.String("question").pipe(
              Argument.withDescription("The question for the human"),
            ),
            session: Flag.String("session").pipe(
              Flag.withDescription("Session id the answer should resume (defaults to $GRIST_LISTENER_SESSION_ID)"),
              Flag.optional,
            ),
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
      ],
    }),
    Spec.make("inbox", {
      description: "The approvals inbox: cross-boundary decisions from unattended runs, waiting on a human",
      commands: [
        Spec.make("list", {
          description: "List your team's inbox items, newest first",
          params: {
            state: Flag.Literals("state", ["pending", "approved", "denied", "expired"]).pipe(
              Flag.withDescription("Only show items in this state"),
              Flag.optional,
            ),
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("decide", {
          description:
            "Approve or deny an inbox item — account sign-in only; a delegated API key cannot decide",
          params: {
            item: Argument.String("item-id").pipe(
              Argument.withDescription("The inbox item id (gi_…)"),
            ),
            decision: Argument.String("decision").pipe(
              Argument.withDescription("approve | deny"),
            ),
            answer: Flag.String("answer").pipe(
              Flag.withDescription("For question items: the human's answer — it resumes the run's session"),
              Flag.optional,
            ),
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
      ],
    }),
    Spec.make("env", {
      description: "Manage environments for this repository (local and git worktrees)",
      commands: [
        Spec.make("list", {
          description: "List environments for the current project",
          params: {
            ...ServerParams,
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
        Spec.make("create", {
          description: "Create a worktree environment (a named git worktree of this repository)",
          params: {
            ...ServerParams,
            name: Argument.String("name").pipe(
              Argument.withDescription("Environment name (lowercase letters, digits, dashes)"),
            ),
            kind: Flag.Literals("kind", ["worktree", "sandbox"]).pipe(
              Flag.withDescription("Environment kind (sandbox runs in a local OS jail; see the spec's policy summary)"),
              Flag.withDefault("worktree"),
            ),
          },
        }),
        Spec.make("remove", {
          description: "Remove a worktree environment and its git worktree",
          params: {
            ...ServerParams,
            name: Argument.String("name").pipe(Argument.withDescription("Environment name to remove")),
            force: Flag.Boolean("force").pipe(
              Flag.withDescription("Remove even if the worktree has uncommitted changes"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("checkpoint", {
          description:
            "Checkpoint an environment: commit its working tree to its branch and record a hash manifest of the repo and its .grist state (the local environment records state without committing)",
          params: {
            ...ServerParams,
            name: Argument.String("name").pipe(Argument.withDescription("Environment name to checkpoint")),
            message: Flag.String("message").pipe(
              Flag.withDescription("Checkpoint message (becomes the checkpoint commit's subject)"),
              Flag.optional,
            ),
            session: Flag.String("session").pipe(
              Flag.withDescription("Session id to link the checkpoint to (defaults to $OPENCODE_SESSION_ID)"),
              Flag.optional,
            ),
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("checkpoints", {
          description: "List an environment's checkpoints, most recent first",
          params: {
            ...ServerParams,
            name: Argument.String("name").pipe(Argument.withDescription("Environment name")),
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
        Spec.make("restore", {
          description:
            "Restore an environment to a checkpoint, verified against the manifest hashes; refuses when the worktree holds changes that are not in the checkpoint unless --force is given",
          params: {
            ...ServerParams,
            name: Argument.String("name").pipe(Argument.withDescription("Environment name to restore")),
            checkpoint: Flag.String("checkpoint").pipe(
              Flag.withDescription("Checkpoint id to restore (see: grist env checkpoints <name>)"),
            ),
            force: Flag.Boolean("force").pipe(
              Flag.withDescription("Discard worktree changes that are not in the checkpoint"),
              Flag.withDefault(false),
            ),
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
      ],
    }),
    Spec.make("attempts", {
      description:
        "Review parallel-attempt groups (S-ENV4): when several attempts of one task verify, their branches are kept for comparison and distillation is deferred until adoption settles",
      commands: [
        Spec.make("adopt", {
          description:
            "Choose which passing attempt of a group distills into memory — the winner by default; adopting another passer promotes its retained capture and discards the winner's. This settles distillation only: adopting the attempt's code stays the manual `git merge <branch>` from the run summary",
          params: {
            group: Argument.String("group").pipe(
              Argument.withDescription("Attempt group id (grp_…, printed by the attempts run summary)"),
            ),
            index: Argument.String("index").pipe(
              Argument.withDescription("The passing attempt's number within the group (see the run summary's comparison block)"),
            ),
          },
        }),
        Spec.make("prune", {
          description:
            "Close every retained attempt group in this checkout: settle distillation on the winner (or the adopted attempt), delete the kept alsoVerified branches, and drop the group records. The winner's own branch and environment are untouched",
          params: {},
        }),
      ],
    }),
    Spec.make("conversation", {
      description: "Inspect conversations (durable threads of work spanning sessions)",
      commands: [
        Spec.make("list", {
          description: "List conversations for the current project, most recently created first",
          params: {
            ...ServerParams,
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
        Spec.make("show", {
          description: "Show one conversation: its sessions, posted stream, and captured memory",
          params: {
            ...ServerParams,
            id: Argument.String("id").pipe(Argument.withDescription("Conversation id (see: grist conversation list)")),
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
        Spec.make("pin", {
          description:
            "Show, set, or clear a conversation's actor pin (Gate v2). With --actor <name>, Auto runs in this conversation use that actor (or 'native' for the native loop) until the pin is cleared; a pin is never overridden by the gate, and --actor on a single run still overrides the pin for that run only",
          params: {
            ...ServerParams,
            id: Argument.String("id").pipe(Argument.withDescription("Conversation id (see: grist conversation list)")),
            actor: Flag.String("actor").pipe(
              Flag.withDescription("Actor to pin the conversation to, by agent definition name (see: grist actors list), or 'native'"),
              Flag.optional,
            ),
            clear: Flag.Boolean("clear").pipe(
              Flag.withDescription("Clear the conversation's pin, returning it to Auto"),
              Flag.withDefault(false),
            ),
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
      ],
    }),
    Spec.make("actors", {
      description: "External actors: agents you already use, registered as agent definitions (S-UNI1)",
      commands: [
        Spec.make("detect", {
          description: "Detect known agent CLIs installed on this machine (presence and version only; login state is never read)",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("list", {
          description: "List registered external actors from the local team-objects mirror",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
        Spec.make("decisions", {
          description:
            "Show Gate v2's recorded actor decisions for this project, newest first: which actor was picked (Auto, pin, or explicit), why, and what was considered",
          params: {
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
      ],
    }),
    Spec.make("mcp", {
      description: "Manage MCP (Model Context Protocol) servers",
      commands: [
        Spec.make("list", { description: "List configured MCP servers and their status" }),
        Spec.make("add", {
          description: "Add an MCP server to your configuration",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server")),
            command: Argument.String("command").pipe(
              Argument.withDescription("Command and arguments for a local server, passed after --"),
              Argument.variadic({ min: 0 }),
            ),
            url: Flag.String("url").pipe(Flag.withDescription("URL for a remote MCP server"), Flag.optional),
            header: Flag.KeyValuePair("header").pipe(
              Flag.withDescription("HTTP header for a remote server, as name=value"),
              Flag.optional,
            ),
            env: Flag.KeyValuePair("env").pipe(
              Flag.withDescription("Environment variable for a local server, as name=value"),
              Flag.optional,
            ),
            global: Flag.Boolean("global").pipe(
              Flag.withDescription("Write to the global config instead of the project config"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("auth", {
          description: "Authenticate with an OAuth-capable remote MCP server",
          params: {
            name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server"), Argument.optional),
          },
        }),
        Spec.make("logout", {
          description: "Remove stored OAuth credentials for an MCP server",
          params: { name: Argument.String("name").pipe(Argument.withDescription("Name of the MCP server")) },
        }),
        Spec.make("serve", {
          description:
            "Serve this project's team skills and Grist tools over MCP from the local endpoint (S-MCPG1, S-MCPG2): skills from the local team sync state at the versions materialization serves, plus memory recall, failed approaches, code maps, filesystem reads, outcome proposals and inbox parking. Callers are the machine owner, or a run-scoped token (grist mcp token mint) that narrows the view to one container, one conversation, one run. Stdio for local CLI agents, or streamable HTTP on loopback for local apps",
          params: {
            transport: Flag.Literals("transport", ["stdio", "http"]).pipe(
              Flag.withDescription("Transport to serve: stdio (default) or streamable HTTP on 127.0.0.1"),
              Flag.withDefault("stdio"),
            ),
            port: Flag.Int("port").pipe(
              Flag.withDescription("Loopback port for the http transport"),
              Flag.withDefault(8931),
            ),
          },
        }),
        Spec.make("token", {
          description:
            "Run-scoped tokens for the local MCP endpoint (S-MCPG2): a token scopes one MCP caller to one container, one conversation and one run, with the gateway tool set, and expires at run end or after a short TTL. It is never a standing team key",
          commands: [
            Spec.make("mint", {
              description:
                "Mint a run-scoped token for an MCP caller you are about to run (an external agent with no adapter, a hosted agent, a brokered run). The token is shown exactly once; only its hash is stored",
              params: {
                container: Flag.String("container").pipe(
                  Flag.withDescription("Container the token may read and propose into (defaults to this repository's)"),
                  Flag.optional,
                ),
                conversation: Flag.String("conversation").pipe(
                  Flag.withDescription("Conversation the token belongs to"),
                  Flag.optional,
                ),
                session: Flag.String("session").pipe(
                  Flag.withDescription("Run (session) id the token is minted for"),
                  Flag.optional,
                ),
                actor: Flag.String("actor").pipe(
                  Flag.withDescription("Actor name the token's calls and outcomes are attributed to"),
                  Flag.optional,
                ),
                ttl: Flag.Int("ttl-minutes").pipe(
                  Flag.withDescription("Token lifetime in minutes (default 60); run end closes it sooner"),
                  Flag.optional,
                ),
                tools: Flag.String("tools").pipe(
                  Flag.withDescription("Comma-separated subset of the gateway tools the token may call (default: all six)"),
                  Flag.optional,
                ),
                gateway: Flag.Boolean("gateway").pipe(
                  Flag.withDescription("Mint at the team endpoint (gateway) instead of locally, for a hosted run on another machine (S-MCPG4)"),
                  Flag.withDefault(false),
                ),
                format: Flag.Literals("format", ["default", "json"]).pipe(
                  Flag.withDescription("Output format"),
                  Flag.withDefault("default"),
                ),
              },
            }),
            Spec.make("list", {
              description: "List this repository's run-scoped tokens: scope, expiry, and whether each is live, expired or ended",
              params: {
                gateway: Flag.Boolean("gateway").pipe(
                  Flag.withDescription("List the team endpoint's (gateway) run tokens instead of this repository's local ones (S-MCPG4)"),
                  Flag.withDefault(false),
                ),
                format: Flag.Literals("format", ["default", "json"]).pipe(
                  Flag.withDescription("Output format"),
                  Flag.withDefault("default"),
                ),
              },
            }),
            Spec.make("end", {
              description: "End a run-scoped token now (run end or revocation); it is dead from this moment even inside its TTL",
              params: {
                id: Argument.String("id").pipe(Argument.withDescription("Token id, from grist mcp token list")),
                gateway: Flag.Boolean("gateway").pipe(
                  Flag.withDescription("End a team endpoint (gateway) run token instead of a local one (S-MCPG4)"),
                  Flag.withDefault(false),
                ),
                format: Flag.Literals("format", ["default", "json"]).pipe(
                  Flag.withDescription("Output format"),
                  Flag.withDefault("default"),
                ),
              },
            }),
          ],
        }),
        Spec.make("upstream", {
          description:
            "Upstream MCP servers the local endpoint brokers (S-MCPG3): registered once as team filesystem objects (kind mcp_server, environment variable names only, never values), their tools served namespaced beside the Grist tools. A tool whose description changed since it was first seen is paused until a human acknowledges the change here",
          commands: [
            Spec.make("list", {
              description:
                "List the registered upstream servers this endpoint brokers, with the description state the endpoint has recorded for their tools (current, or changed and paused)",
              params: {
                format: Flag.Literals("format", ["default", "json"]).pipe(
                  Flag.withDescription("Output format"),
                  Flag.withDefault("default"),
                ),
              },
            }),
            Spec.make("ack", {
              description:
                "Acknowledge one upstream tool's changed description: the seen description becomes the baseline and its calls resume. Recorded in the MCP audit trail and reported to the gateway for the dashboard",
              params: {
                server: Argument.String("server").pipe(
                  Argument.withDescription("Registered server name, from grist mcp upstream list"),
                ),
                tool: Argument.String("tool").pipe(
                  Argument.withDescription("The upstream tool's own name (not the namespaced one)"),
                ),
                container: Flag.String("container").pipe(
                  Flag.withDescription("Container the registration lives in (defaults to this repository's)"),
                  Flag.optional,
                ),
                format: Flag.Literals("format", ["default", "json"]).pipe(
                  Flag.withDescription("Output format"),
                  Flag.withDefault("default"),
                ),
              },
            }),
          ],
        }),
        Spec.make("skills", {
          description:
            "Load team skills from a local MCP endpoint (the grist mcp serve endpoint): list what it serves, or read one skill in full",
          params: {
            url: Flag.String("url").pipe(
              Flag.withDescription("Endpoint URL"),
              Flag.withDefault("http://127.0.0.1:8931/mcp"),
            ),
            read: Flag.String("read").pipe(
              Flag.withDescription("Skill name to read in full instead of listing"),
              Flag.optional,
            ),
            format: Flag.Literals("format", ["default", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("default"),
            ),
          },
        }),
      ],
    }),
    Spec.make("plugin", {
      description: "Manage plugins",
      commands: [
        Spec.make("list", {
          description: "List plugins",
          params: {
            builtin: Flag.Boolean("builtin").pipe(
              Flag.withDescription("Include built-in server plugins"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("add", {
          description: "Install a plugin and add it to the global configuration",
          params: {
            package: Argument.String("package").pipe(Argument.withDescription("npm registry or Git package specifier")),
          },
        }),
        Spec.make("check", {
          description: "Check package plugins for updates",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Configured package target"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("update", {
          description: "Update package plugins",
          params: {
            target: Argument.String("target").pipe(
              Argument.withDescription("Configured package target; omit to update all outdated plugins"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("remove", {
          description: "Remove a plugin from global configuration",
          params: {
            package: Argument.String("package").pipe(Argument.withDescription("configured package specifier")),
          },
        }),
      ],
    }),
    Spec.make("models", {
      description: "List all available models",
      params: ServerParams,
    }),
    Spec.make("doctor", {
      description: "Check Grist installation health",
      params: {
        json: Flag.Boolean("json").pipe(
          Flag.withDescription("Emit machine-readable JSON instead of the checklist"),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("stats", {
      description: "Show shareable usage statistics",
      params: {
        ...ServerParams,
        days: Flag.Int("days").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          Flag.withDescription("Show the last N days; 0 means today"),
          Flag.optional,
        ),
        year: Flag.Int("year").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1970, maximum: 9_999 }))),
          Flag.withDescription("Show a calendar year"),
          Flag.optional,
        ),
        all: Flag.Boolean("all").pipe(Flag.withDescription("Show lifetime statistics"), Flag.withDefault(false)),
        project: Flag.String("project").pipe(
          Flag.withDescription('Filter by project ID, or use "." for the current project'),
          Flag.optional,
        ),
        models: Flag.Boolean("models").pipe(Flag.withDescription("Show model usage"), Flag.withDefault(false)),
        tools: Flag.Boolean("tools").pipe(Flag.withDescription("Show tool reliability"), Flag.withDefault(false)),
        cost: Flag.Boolean("cost").pipe(Flag.withDescription("Show cost and token details"), Flag.withDefault(false)),
        full: Flag.Boolean("full").pipe(Flag.withDescription("Show every detailed section"), Flag.withDefault(false)),
        limit: Flag.Int("limit").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
          Flag.withDescription("Number of rows in detailed sections"),
          Flag.withDefault(5),
        ),
        json: Flag.Boolean("json").pipe(Flag.withDescription("Output statistics as JSON"), Flag.withDefault(false)),
      },
    }),
    Spec.make("mini", {
      description: "Start the minimal interactive interface",
      params: {
        ...ServerParams,
        continue: Flag.Boolean("continue").pipe(
          Flag.withAlias("c"),
          Flag.withDescription("Continue the last session"),
          Flag.withDefault(false),
        ),
        session: Flag.String("session").pipe(
          Flag.withAlias("s"),
          Flag.withDescription("Session ID to continue, or to create if it does not exist"),
          Flag.optional,
        ),
        fork: Flag.Boolean("fork").pipe(
          Flag.withDescription("Fork the session when continuing"),
          Flag.withDefault(false),
        ),
        replay: Flag.Boolean("replay").pipe(
          Flag.withDescription("Restore session history on resume and resize (disable with --no-replay)"),
          Flag.optional,
        ),
        replayLimit: Flag.Int("replay-limit").pipe(
          Flag.withDescription("Limit replay to the newest N messages (default: 200)"),
          Flag.optional,
        ),
        model: Flag.String("model").pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Model to use in the format provider/model"),
          Flag.optional,
        ),
        agent: Flag.String("agent").pipe(Flag.withDescription("Agent to use"), Flag.optional),
        prompt: Flag.String("prompt").pipe(Flag.withDescription("Prompt to use"), Flag.optional),
        demo: Flag.Boolean("demo").pipe(Flag.withDefault(false), Flag.withHidden),
      },
    }),
    Spec.make("run", {
      description: "Run Grist with a message",
      params: {
        ...ServerParams,
        message: Argument.String("message").pipe(
          Argument.withDescription("Message to send"),
          Argument.variadic({ min: 0 }),
        ),
        continue: Flag.Boolean("continue").pipe(
          Flag.withAlias("c"),
          Flag.withDescription("Continue the last session"),
          Flag.withDefault(false),
        ),
        session: Flag.String("session").pipe(
          Flag.withAlias("s"),
          Flag.withDescription("Session ID to continue, or to create if it does not exist"),
          Flag.optional,
        ),
        fork: Flag.Boolean("fork").pipe(
          Flag.withDescription("Fork the session before continuing"),
          Flag.withDefault(false),
        ),
        model: Flag.String("model").pipe(
          Flag.withAlias("m"),
          Flag.withDescription("Model to use in the format provider/model#variant"),
          Flag.optional,
        ),
        agent: Flag.String("agent").pipe(Flag.withDescription("Agent to use"), Flag.optional),
        actor: Flag.String("actor").pipe(
          Flag.withDescription(
            "Run with a registered external actor instead of the native loop, by agent definition name (see: grist actors list); new sessions only. Without it, Gate v2 decides (Auto): a conversation pin wins, else the gate scores the registered actors and the native actor, shows its pick and reason, and logs the decision (see: grist actors decisions)",
          ),
          Flag.optional,
        ),
        needs: Flag.String("needs").pipe(
          Flag.withDescription(
            "Comma-separated capability tags this task requires (see: grist actors list for what actors declare); the gate only picks an actor declaring all of them. The native actor can take any task",
          ),
          Flag.optional,
        ),
        format: Flag.Literals("format", ["default", "json"]).pipe(
          Flag.withDescription("Output format"),
          Flag.withDefault("default"),
        ),
        file: Flag.String("file").pipe(
          Flag.withAlias("f"),
          Flag.withDescription("File to attach to the message"),
          Flag.atMost(100),
        ),
        title: Flag.String("title").pipe(Flag.withDescription("Session title"), Flag.optional),
        env: Flag.String("env").pipe(
          Flag.withDescription("Environment to run in, by name (see: grist env list); new sessions only"),
          Flag.optional,
        ),
        conversation: Flag.String("conversation").pipe(
          Flag.withDescription(
            "Conversation to join, by id (see: grist conversation list); new sessions only. Without it, a new conversation is created for the run",
          ),
          Flag.optional,
        ),
        attempts: Flag.Int("attempts").pipe(
          Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
          Flag.withDescription(
            "Run the task as N parallel attempts (max 5), one per fresh environment, at roughly N× the cost of one run. The first attempt whose checks pass wins: its environment and branch are kept, and only its trajectory distills into memory",
          ),
          Flag.optional,
        ),
        attemptKind: Flag.Literals("attempt-kind", ["worktree", "sandbox"]).pipe(
          Flag.withDescription("Environment kind for --attempts (default: worktree)"),
          Flag.withDefault("worktree"),
        ),
        verify: Flag.String("verify").pipe(
          Flag.withDescription(
            "Verification command for --attempts, run fresh in each attempt's worktree after its run; exit 0 wins. Default: the repo's test script, else its check script",
          ),
          Flag.optional,
        ),
        checkpoint: Flag.String("checkpoint").pipe(
          Flag.withDescription(
            "For --attempts: start every attempt from this checkpoint's commit (a checkpoint of the --env environment, or of local when --env is absent)",
          ),
          Flag.optional,
        ),
        thinking: Flag.Boolean("thinking").pipe(Flag.withDescription("Show thinking blocks"), Flag.withDefault(false)),
        ...PermissionParams,
      },
    }),
    Spec.make("session", {
      description: "Manage sessions",
      commands: [
        Spec.make("list", {
          description: "List top-level sessions in the current project, newest first",
          params: {
            ...ServerParams,
            maxCount: Flag.Int("max-count").pipe(
              Flag.withAlias("n"),
              Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
              Flag.withDescription("Limit to N most recent sessions (default: 100)"),
              Flag.optional,
            ),
            format: Flag.Literals("format", ["table", "json"]).pipe(
              Flag.withDescription("Output format"),
              Flag.withDefault("table"),
            ),
          },
        }),
        Spec.make("delete", {
          description: "Delete a session and its child sessions",
          params: {
            ...ServerParams,
            sessionID: Argument.String("sessionID").pipe(Argument.withDescription("Session ID to delete")),
          },
        }),
        Spec.make("export", {
          description: "Export session data as JSON",
          params: {
            ...ServerParams,
            session: Argument.String("session").pipe(
              Argument.withDescription("Session ID to export"),
              Argument.optional,
            ),
            sanitize: Flag.Boolean("sanitize").pipe(
              Flag.withDescription("Redact sensitive transcript and file data"),
              Flag.withDefault(false),
            ),
          },
        }),
        Spec.make("import", {
          description: "Import session data from a JSON file or URL",
          params: {
            ...ServerParams,
            file: Argument.String("file").pipe(Argument.withDescription("JSON file or URL to import")),
            directory: Flag.String("directory").pipe(
              Flag.withDescription("Directory in which to import the session"),
              Flag.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("service", {
      description: "Manage the background server",
      commands: [
        Spec.make("start", { description: "Start the background server" }),
        Spec.make("restart", { description: "Restart the background server" }),
        Spec.make("status", { description: "Show background server status" }),
        Spec.make("stop", { description: "Stop the background server" }),
        Spec.make("get", {
          description: "Get service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env"), Argument.optional),
            name: Argument.String("name").pipe(
              Argument.withDescription("Environment variable name"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("set", {
          description: "Set service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env")),
            value: Argument.String("value").pipe(
              Argument.withDescription("Setting value or environment variable name"),
            ),
            nestedValue: Argument.String("env-value").pipe(
              Argument.withDescription("Environment variable value"),
              Argument.optional,
            ),
          },
        }),
        Spec.make("unset", {
          description: "Unset service configuration",
          params: {
            key: Argument.String("key").pipe(Argument.withDescription("Service setting or env")),
            name: Argument.String("name").pipe(
              Argument.withDescription("Environment variable name"),
              Argument.optional,
            ),
          },
        }),
      ],
    }),
    Spec.make("reload", {
      description: "Reload configuration",
      params: {
        ...ServerParams,
      },
    }),
    Spec.make("pair", {
      description: "Print one-time links to connect a browser or app",
      params: {
        url: Flag.String("url").pipe(
          Flag.withDescription("Use an external HTTP(S) server URL in pairing links"),
          Flag.mapTryCatch(
            (value) => {
              const url = new URL(value)
              if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
                throw new Error("Invalid pairing URL")
              return url.href.replace(/\/+$/, "")
            },
            () => "Expected an HTTP(S) server URL without credentials, query parameters, or a fragment",
          ),
          Flag.optional,
        ),
        remote: Flag.Boolean("remote").pipe(
          Flag.withDescription(
            "Pair through the OpenTunnel remote address, enabling remote access if needed (exposes the server to the internet)",
          ),
          Flag.withDefault(false),
        ),
        yes: Flag.Boolean("yes").pipe(
          Flag.withAlias("y"),
          Flag.withDescription(
            "Accept exposing the server to the internet when --remote enables remote access for the first time (required without an interactive terminal)",
          ),
          Flag.withDefault(false),
        ),
      },
    }),
    Spec.make("serve", {
      description: "Start the v2 API and web server",
      params: {
        hostname: Flag.String("hostname").pipe(Flag.optional),
        port: Flag.Int("port").pipe(Flag.optional),
        cors: Flag.String("cors").pipe(
          Flag.withSchema(Schema.NonEmptyString),
          Flag.withDescription("Additional allowed CORS origin (repeat for multiple origins)"),
          Flag.atLeast(0),
        ),
        service: Flag.Boolean("service").pipe(Flag.withDefault(false)),
        stdio: Flag.Boolean("stdio").pipe(Flag.withDefault(false)),
      },
    }),
  ],
})

export const Commands = Root
