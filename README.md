<p align="center">
  <strong>Grist</strong>
</p>

<p align="center">
  <strong>A complete coding-agent harness.</strong><br />
  Verified memory, graded outcomes, and fan-out for the coding agents you
  already pay for, driven from Rune on the desktop or the CLI.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/grist-ai"><img src="https://img.shields.io/npm/v/grist-ai" alt="npm version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-blue" alt="PolyForm Noncommercial license" /></a>
  <img src="https://img.shields.io/badge/BYOK-your%20key%2C%20zero%20markup-blue" alt="BYOK" />
</p>

```bash
npm install -g grist-ai
```

Grist is a coding-agent harness built on [OpenCode v2](https://github.com/anomalyco/opencode)
(MIT). The agent loop *is* the upstream codebase — Grist ships as a first-class
OpenCode plugin (`@grist-ai/plugin`) baked into the `grist` binary, so every
session loads the Jev confidence gate, the doctrine injector, and the
control-plane hooks with zero user config.

What makes it different is what's wrapped around that loop: a **verified
memory** that stores only outcomes proven by your repo's own checks and
recalls them in every later session, so failed approaches are never retried;
a **grade for every run** (verified, attested, or failed, each recorded at
full strength); **fan-out** to parallel subagents whose combined work is
graded before it lands; and a **code map** that briefs the agent on your
codebase. When Grist runs a model itself, a **Jev confidence gate** routes
the task to the cheapest capable rung, **doctrine** is injected into session
context, **escalate-only model switching** applies mid-run, and **SoL-Pi**
cuts token waste (packed tool output, fused edit+verify). Those native runs
bill to your own provider key with zero markup through the hosted gateway,
which is also the fallback for users with no agent subscription and the
enterprise path for teams that need policy, caps, and audit.

Grist is also a layer under the coding agents you already use, and its
desktop app **Rune** is where you drive them. Register
Claude Code, Codex, OpenCode, Hermes, OpenClaw, Cursor, Grok Build, or
Antigravity as an **actor**, or any agent that speaks the Agent Client
Protocol (ACP) by command alone, and Grist
drives it in the same conversations, then grades its work itself: an outcome
is **verified** only when Grist re-runs the repo's checks over a real diff,
**attested** when the agent merely reported it (kept in a separate store,
never served as verified), and a **failed** outcome is recorded at full
strength so no actor retries it. When work switches actors, a handoff packet
travels with it: the goal, the decisions, the artifacts, the code map, the
recalled memory, and the failed approaches to avoid. The same memory and
skills are served to any MCP client through `grist mcp serve`, locally or
from the team endpoint on the gateway, under run-scoped tokens that die when
the run ends.

**Docs:** [gristcode.tech/docs](https://gristcode.tech/docs) — every concept explained:
the [gate](https://gristcode.tech/docs/gate), the
[ladder](https://gristcode.tech/docs/ladder),
[specialists](https://gristcode.tech/docs/specialists),
[SoL-Pi](https://gristcode.tech/docs/solpi),
[memory](https://gristcode.tech/docs/memory),
[Dreaming](https://gristcode.tech/docs/dreaming), the
[code map](https://gristcode.tech/docs/codemap), the
[desktop app](https://gristcode.tech/docs/desktop), and
[enterprise](https://gristcode.tech/docs/enterprise), the
[actors](https://gristcode.tech/docs/actors), and the
[MCP gateway](https://gristcode.tech/docs/mcp).

## New in v2

Grist moved from a surgical fork of OpenCode v1 to a first-class OpenCode v2
plugin (now tracking upstream v2.0.32). What changed:

- **Zero-config plugin** — `@grist-ai/plugin` is baked into the `grist`
  binary. Every session loads the Jev gate, doctrine injector, and control
  plane with no user setup. The only upstream edit is one additive registry
  function, so there is no fork diff to carry — upstream syncs land as tree
  overlays.
- **Full CLI surface** — the v2 move brings the whole OpenCode command set:
  `grist auth`, `grist models`, `grist debug`, `grist service`,
  `grist upgrade`, `grist stats`, `grist session`, `grist mcp`, `grist pair`,
  `grist reload`, and `grist serve` (API + web UI). The utility commands
  arrive as upstream features, not Grist code.
- **Managed background service** — `grist serve --service` elects a single
  server; `grist run` is a thin client over it. No more ad-hoc servers.
- **Grist identity** — config discovery prefers `grist.json`/`grist.jsonc`
  and `.grist/`, and global state lives under `~/.grist`, `~/.config/grist`,
  `~/.cache/grist`, `~/.local/state/grist`, and `~/.local/share/grist`.

## What's new

Latest release: **0.1.27** (CLI + desktop, November 2026).

- **Universal interface**: the coding agents you already use
  (Claude Code, Codex, OpenCode, Hermes, OpenClaw, Cursor, Grok Build,
  Antigravity, and any ACP-speaking agent registered by command) register as actors,
  agent definitions that run under Grist: `grist actors detect`, `grist run
  --actor <name>`. Their runs land in the same conversations, and Grist
  grades every outcome itself: verified (its own re-run of the repo's
  checks passed over a real diff), attested (agent-reported, stored
  separately, never served as verified), or failed (recorded at full
  strength). A handoff packet carries the goal, decisions, artifacts,
  code map, recalled memory, and failed approaches when work switches
  actors. Gate v2 routes between actors as well as rungs, by eligibility,
  verified track record, then cost class, and records each decision with
  a one-line reason. Team actor policy can deny an actor outright and
  cap metered spend.
- **MCP gateway**: `grist mcp serve` exposes skills (at pinned,
  access-filtered versions), verified memory recall, failed approaches,
  the code map, filesystem reads, outcome proposals (graded by Grist,
  never self-certified), and inbox parking over MCP, from a local
  endpoint and from a team endpoint on the gateway. Callers authenticate
  with run-scoped tokens scoped to one container and one run, dead when
  the run ends. Upstream MCP servers are brokered under the same
  surface: registrations hold credential names only, undeclared tools
  are classified conservatively, a changed tool description pauses that
  tool until a human acknowledges it, and cross-boundary calls park in
  the approvals inbox instead of executing.
- **Team memory**: verified outcomes sync across the team: one person's
  proven fix is recalled by everyone's agent, with attribution (who
  verified it, when). Sync is opt-in per repo.
- **The agent filesystem, governed**: skills, agent definitions, and
  artifacts live in a versioned team filesystem, now with per-container
  access control (grants narrow, never widen), a full audit export
  (`grist team-objects export`), code maps shared as team objects, and
  version branching for skills, definitions, and artifacts, so a variant
  can be pinned per repo while the main line moves on.
- **Workflows, listeners, and bots**: team objects that start work:
  workflows chain runs, listeners fire runs from signed webhooks (CI
  failures, repo events) inside hard spend envelopes, and bots bind an
  agent to standing instructions and triggers.
- **Conversations and the approvals inbox**: work is a thread of
  sessions, not a pile of transcripts. Actions that cross a boundary
  (sending, deploying, spending past an envelope, writing outside the
  environment) park in the inbox for a human decision instead of
  executing, and undecided parks expire closed.
- **Environment checkpoints and parallel attempts**: runs can snapshot
  their environment and restore it hash-verified, and `grist run
  --attempts` tries a task several ways at once: only the attempt whose
  checks pass lands, and the losers' failed approaches are remembered.
- **Context compression**: long sessions compress by content type, so
  useful context survives and bulk shrinks; small error reports stay
  exempt, because they are often the part that matters.

Earlier improvements:

- **Verified memory**: sessions record only verified outcomes (tests
  passed, you approved, you corrected, observed check failures) and recall
  them in later sessions, so the agent starts briefed instead of blank.
  File-backed store with an optional Supermemory backend, Agent Memory Repo
  interchange, and a memory browser in the desktop app.
- **Code map**: a Graphify-backed graph of your repository (files, symbols,
  routes, ownership) the agent navigates by structure instead of grepping
  blind. Subgraph queries are token-capped; the desktop app surfaces the
  landmarks.
- **Failure mining + Dreaming**: repeated failure signatures are distilled
  into negative memories deterministically (no LLM in the loop); a Dreaming
  pass curates memory, merging near-duplicates, archiving decayed records,
  and retiring traps superseded by newer successes, with every change a Git
  commit on an audit trail. Gate calibration proposes bounded threshold
  steps from joined run evidence.
- **Desktop app**: a supervision sidebar with per-thread cost and status,
  a worktree per thread on its own auto-named branch, a review pane with
  per-hunk accept/revert and commit, scheduled automations whose output
  lands in a review queue (nothing merges itself), and the memory browser
  and code-map card built in. Settings is a Grist sign-in, with no provider
  or model pickers anywhere. [Download for macOS](https://gristcode.tech/download/grist-desktop-mac-arm64.dmg).
- **Specialist subagents**: the gate delegates to named specialists
  (`grist-explore`, `grist-plan`, `grist-review`, `grist-verify`) that run
  *within* the assigned rung. Decomposition happens inside the rung, so
  subagents can only shed cost, never gain it. Each specialist ships with
  doctrine for its role.
- **Effort dial**: within a rung, the gate dials exploratory effort
  (`low` / `standard` / `high`) from the Jev confidence score: trivial tasks
  get a tight exploration budget, ambiguous ones get room to investigate.
  Set `GRIST_EFFORT` to pin it, or let the gate decide.
- **Warm subagent resume**: repeat subagent calls resume the previous
  session instead of starting cold, so context compounds across calls
  (cap 3 resumes per parent session; `GRIST_WARM_SUBAGENTS=0` to disable).
- **Honest spend metering**: the gateway bills from the provider's own
  reported cost when available, and cached tokens are priced at cached
  rates. What your dashboard shows is what your provider charged.
- **`grist doctor`** now validates your gateway credential with a live
  authenticated call, not just a presence check.

## The ladder

Four cost-tiered rungs. The gate picks per task: never pin one with `-m`
unless you're deliberately testing.

| Rung | What it runs |
| --- | --- |
| `cheapest` | High-volume, well-understood work: boilerplate, simple edits, extraction |
| `medium` | Everyday multi-file work that needs real reasoning |
| `frontier` | Hard problems: tricky debugging, architecture, long-horizon tasks |
| `premium` | The top tier, reserved for the hardest work the gate can throw at it |

Which model sits behind each rung is a gateway-side detail, and it changes
as models improve. The client only ever speaks rung names; the gateway
resolves them, and inference bills to your own provider key at zero markup.

## Benchmarks

Internal Pareto benchmark (Sep 2026): 49 coding tasks across 6 routing
configs, 294 runs. The confidence gate solved every task — routing simple
work to `cheapest`, harder multi-file work to `medium` — and never needed
`frontier`.

| | Gate (cheapest → medium) | Raw frontier rung |
|---|---|---|
| Single-file tasks (35) | 100% solved · $0.0064/solved task | 29% solved · $0.1513/solved task |
| Multi-file tasks (14) | 100% solved · $0.0067/solved task | 100% solved · $0.4202/solved task |

Raw frontier only matches the gate's accuracy by dispatching ~11 subagents
per task — the cost structure the gate exists to avoid.

Full methodology, configs, and limitations: [`docs/benchmarks.md`](docs/benchmarks.md).
Repro bundle: [`benchmarks/`](benchmarks/).

## Quickstart

```bash
npm install -g grist-ai

# Sign in (opens your browser; account is created on the spot):
grist auth login --provider grist

cd /path/to/your-repo

# See which agent CLIs Grist can drive on this machine:
grist actors detect

# Run a task through one of them, on your own subscription:
grist run --actor codex "Add a retry with backoff to the webhook sender, with tests." < /dev/null

# Or a native Grist run (graded either way, with verified memory):
grist run "Add a retry with backoff to the webhook sender, with tests." < /dev/null
```

No agent subscription? Native runs go through the Grist gateway, and your
sign-in covers them against your account's spend cap. For scripts, other
agents, or a self-hosted gateway, authenticate with a key instead (or put
the key and gateway URL in ~/.grist/config.json):

```bash
export GRIST_API_KEY=grist_sk_...  # a key from the dashboard
export GRIST_GATEWAY_URL="https://gristcode.tech"  # default; override for self-hosted
```


Headless notes: there is no `--dir` flag — `cd` into the checkout first. Each
stdout line with `--format json` is one event (`sessionID` on the first);
resume with `grist run --session <id>`. `< /dev/null` matters: `grist run`
waits for stdin EOF even with a message argument.

Check spend any time:

```bash
curl -s -H "X-Grist-Api-Key: $GRIST_API_KEY" "$GRIST_GATEWAY_URL/v1/usage"
```

## Desktop app

Prefer supervising over typing? The macOS app wraps the same harness:
threads grouped by project with unread and pending-request badges, a
worktree per thread, per-hunk review (accept, revert, commit), automations
on a schedule with a review queue, and built-in memory and code-map
panels. Sign in with your Grist account or paste an API key — providers
and models stay hidden; the gate decides.

[Download for macOS](https://gristcode.tech/download/grist-desktop-mac-arm64.dmg) ·
[Desktop docs](https://gristcode.tech/docs/desktop)

## How it works

```
┌──────────┐  task            ┌──────────────┐  grist_sk auth   ┌──────────┐
│ grist    │ ───────────────▶ │ @grist-ai/   │ ───────────────▶ │ Jev gate │
│ (v2 CLI  │                  │ gateway      │  cap check (402) │  1×/run  │
│ +plugin) │                  │              │                  └────┬─────┘
└──────────┘                  └──────┬───────┘                       │ rung
                                     │ rung                         ▼
                                     ▼                        ┌──────────────┐
                              ┌────────────┐   model id       │  Provider    │
                              │  Ladder    │ ───────────────▶ │  (your key)  │
                              │ rung→model │                  └──────────────┘
                              └────────────┘
```

- **Plugin** (`packages/grist`): registers the `grist` provider (4 ladder
  rungs as OpenAI-compatible models) and the hooks — `session.prompt` runs
  the Jev gate and switches to the chosen rung, `session.context` injects
  doctrine, `session.model.request` only ever escalates (never downgrades),
  `tool.execute.before/after` enforce budgets and collect stats,
  `permission.evaluate` auto-allows. `GRIST_CTRL=off` kills the control plane.
- **Gateway** (`packages/grist-gateway`): admits the request, enforces hard
  spend caps (402 at the cap), holds the ladder config and per-user provider
  keys (AES-256-GCM, never logged). Ships as a Docker image
  (`packages/grist-gateway/Dockerfile`) for Railway.
- **Shared logic** (`packages/grist-logic`): rung/mode/thresholds, Jev client,
  gate, control plane, doctrine, invite config, plus the memory store,
  failure mining, Dreaming planner, calibration, and code-map algebra —
  imported by the plugin, the gateway, and the server.
- **Skill** (`skills/grist`, published as `@grist-ai/grist-skills`): teaches
  any personal AI agent to delegate multi-step coding tasks to the CLI.

## Repo layout

```
packages/grist/            @grist-ai/plugin — provider, hooks, CLI build/publish scripts
packages/grist-gateway/    @grist-ai/gateway — BYOK gateway + the gristcode.tech site (Bun.serve + bun:sqlite)
packages/grist-logic/      @grist-ai/logic — shared rung/gate/control-plane logic, memory, code map
packages/route-graph/      route graph extraction for the code map
skills/grist/              @grist-ai/grist-skills — agent skill for delegating to Grist
docs/v2-migration-plan.md  the v2 migration plan (7 phases)
```

Everything else is upstream OpenCode v2. The only upstream edit is an additive
`registerInstancePlugin()` registry in `packages/core/src/location-services.ts`
(no behavior change when empty) — the `grist` binary registers the plugin at
startup behind the `GRIST_BINARY` build define.

## Developing

```bash
export TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
# requires bun ^1.4.2

bun install --os="*" --cpu="*"   # full-platform install (builds need every pty binary)
bun typecheck                    # per package: bun typecheck from the package dir
bun test                         # per package, never from the repo root

# Dev binary (current platform):
bun run --cwd packages/grist build
# All publish targets:
bun run --cwd packages/grist build:all
```

## Upstream

Forked from [anomalyco/opencode](https://github.com/anomalyco/opencode)
(upstream `v2` branch), currently synced to **v2.0.32**. The two trees share
no git ancestry, so upstream syncs land as tree overlays, never merges.
Strategy: keep the Grist surface to `packages/grist*`, `packages/route-graph`,
`skills/grist`, and the additive instance-plugin registry — everything else
stays pristine upstream.

## License

PolyForm Noncommercial 1.0.0 — free for personal and other noncommercial use; commercial use is not permitted. See [LICENSE](LICENSE). Portions derived from OpenCode remain under the MIT License — see [NOTICE](NOTICE).
