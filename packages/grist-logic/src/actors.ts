import { spawn, execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

/**
 * External actors (UNI spec v1 §§4.2, 5, 11 / S-UNI1): an external
 * agent is registered as data on an agent_definition via an adapter
 * block naming its tier, driver, cost class and capability tags. A
 * registration is not a credential — it records how to invoke an
 * agent on a given machine, never the credential itself.
 */

export type AdapterTier = "local_cli" | "remote_api" | "mcp"
export type AdapterDriver =
  | "grist_native"
  | "claude_code"
  | "codex"
  | "opencode"
  | "hermes"
  | "openclaw"
  | "cursor"
  | "grok_build"
  | "antigravity"
  | "acp"
  | "custom"
export type AdapterCostClass = "subscription_sunk" | "metered_api" | "local_free"

export type AgentAdapter = {
  tier: AdapterTier
  driver: AdapterDriver
  command?: string
  cost_class: AdapterCostClass
  capabilities: string[]
}

const ADAPTER_TIERS: readonly AdapterTier[] = ["local_cli", "remote_api", "mcp"]
const ADAPTER_DRIVERS: readonly AdapterDriver[] = [
  "grist_native",
  "claude_code",
  "codex",
  "opencode",
  "hermes",
  "openclaw",
  "cursor",
  "grok_build",
  "antigravity",
  "acp",
  "custom",
]
const ADAPTER_COST_CLASSES: readonly AdapterCostClass[] = ["subscription_sunk", "metered_api", "local_free"]
const CAPABILITY_TAG = /^[a-z][a-z0-9_.]*$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

function recordValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function commandValid(value: unknown): boolean {
  if (typeof value !== "string") return false
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 256 && !CONTROL_CHARS.test(trimmed)
}

function capabilitiesValid(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) return false
  if (value.some((tag) => typeof tag !== "string" || tag.length > 64 || !CAPABILITY_TAG.test(tag))) return false
  return new Set(value).size === value.length
}

/**
 * Parse an unknown value into an AgentAdapter, or undefined when it
 * does not satisfy the registration rules (UNI spec §4.2). Unknown
 * keys are ignored — the block may grow without breaking parsers.
 */
export function parseAgentAdapter(value: unknown): AgentAdapter | undefined {
  const record = recordValue(value)
  if (!record) return undefined
  if (!(ADAPTER_TIERS as readonly string[]).includes(record.tier as string)) return undefined
  if (!(ADAPTER_DRIVERS as readonly string[]).includes(record.driver as string)) return undefined
  if (!(ADAPTER_COST_CLASSES as readonly string[]).includes(record.cost_class as string)) return undefined
  if (record.command !== undefined && !commandValid(record.command)) return undefined
  if (!capabilitiesValid(record.capabilities)) return undefined
  return {
    tier: record.tier as AdapterTier,
    driver: record.driver as AdapterDriver,
    ...(record.command !== undefined ? { command: (record.command as string).trim() } : {}),
    cost_class: record.cost_class as AdapterCostClass,
    capabilities: [...record.capabilities],
  }
}

export function agentAdapterValid(value: unknown): boolean {
  return parseAgentAdapter(value) !== undefined
}

/**
 * Tier 1 CLI actors Grist knows how to detect and drive, by driver.
 * The command is the executable the driver's runner actually spawns:
 * for Cursor that is the standalone agent CLI (`cursor-agent`), not
 * the editor binary (`cursor`), whose presence says nothing about
 * the agent CLI; for Antigravity it is `agy`, whose `acp` subcommand
 * the runner drives. The generic `acp` driver has no fixed binary —
 * its registration supplies the command — so it is not listed here.
 */
export const ACTOR_CLIS: readonly { driver: AdapterDriver; command: string }[] = [
  { driver: "claude_code", command: "claude" },
  { driver: "codex", command: "codex" },
  { driver: "opencode", command: "opencode" },
  { driver: "hermes", command: "hermes" },
  { driver: "openclaw", command: "openclaw" },
  { driver: "cursor", command: "cursor-agent" },
  { driver: "grok_build", command: "grok" },
  { driver: "antigravity", command: "agy" },
]

export type ActorCliDetection = {
  driver: AdapterDriver
  command: string
  installed: boolean
  version?: string
  login: "not_checked"
}

function findExecutable(command: string, dirs: string[]): string | undefined {
  return dirs
    .filter((dir) => dir.length > 0)
    .map((dir) => path.join(dir, command))
    .find((candidate) => {
      try {
        if (!fs.existsSync(candidate)) return false
        fs.accessSync(candidate, fs.constants.X_OK)
        return true
      } catch {
        return false
      }
    })
}

function probeVersion(command: string, pathEnv: string | undefined): string | undefined {
  try {
    const output = execFileSync(command, ["--version"], {
      timeout: 5000,
      encoding: "utf-8",
      env: pathEnv !== undefined ? { ...process.env, PATH: pathEnv } : process.env,
    })
    const first = String(output)
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0)
    return first ? first.slice(0, 128) : undefined
  } catch {
    return undefined
  }
}

/**
 * Detect Tier 1 CLI installations on this machine (UNI spec §11,
 * S-UNI1). Detection is presence-only: it searches PATH for the
 * executable and passively probes `--version`. It NEVER reads
 * credential files, config files, or login state on disk, so
 * `login` is always the literal "not_checked" — a CLI being
 * installed says nothing here about whether it is logged in.
 */
export function detectActorClis(pathEnv?: string): ActorCliDetection[] {
  const effectivePath = pathEnv ?? process.env.PATH ?? ""
  const dirs = effectivePath.split(path.delimiter)
  return ACTOR_CLIS.map((entry) => {
    const found = findExecutable(entry.command, dirs)
    const version = found ? probeVersion(entry.command, pathEnv) : undefined
    return {
      driver: entry.driver,
      command: entry.command,
      installed: found !== undefined,
      ...(version !== undefined ? { version } : {}),
      login: "not_checked" as const,
    }
  })
}

/**
 * Built-in actor defaults (out of the box): the Tier 1 CLIs resolve
 * by name with no registration at all, so `grist run --actor codex`
 * works on any machine that has the CLI installed. A journal or
 * materialized registration under the same name always wins over the
 * built-in — the built-in is the floor, not an override — and team
 * policy still governs built-ins exactly like registrations. Cost
 * classes record how each CLI is normally paid for: the subscription
 * CLIs are sunk, the bring-your-own-key harnesses are metered.
 */
export type BuiltinActor = { name: string; adapter: AgentAdapter }

const BUILTIN_ACTOR_TABLE: readonly { name: string; driver: AdapterDriver; cost_class: AdapterCostClass }[] = [
  { name: "claude", driver: "claude_code", cost_class: "subscription_sunk" },
  { name: "codex", driver: "codex", cost_class: "subscription_sunk" },
  { name: "opencode", driver: "opencode", cost_class: "metered_api" },
  { name: "hermes", driver: "hermes", cost_class: "metered_api" },
  { name: "openclaw", driver: "openclaw", cost_class: "metered_api" },
  { name: "cursor", driver: "cursor", cost_class: "subscription_sunk" },
  { name: "grok", driver: "grok_build", cost_class: "subscription_sunk" },
  { name: "antigravity", driver: "antigravity", cost_class: "subscription_sunk" },
]

const BUILTIN_ACTOR_ALIASES: Readonly<Record<string, string>> = {
  claude_code: "claude",
  grok_build: "grok",
  agy: "antigravity",
}

export const BUILTIN_ACTORS: readonly BuiltinActor[] = BUILTIN_ACTOR_TABLE.map((entry) => ({
  name: entry.name,
  adapter: {
    tier: "local_cli",
    driver: entry.driver,
    cost_class: entry.cost_class,
    capabilities: ["code.edit"],
  },
}))

/** The built-in adapter for an actor name (aliases included), or undefined when the name is not a built-in. */
export function builtinActorAdapter(name: string): AgentAdapter | undefined {
  const canonical = BUILTIN_ACTOR_ALIASES[name] ?? name
  return BUILTIN_ACTORS.find((actor) => actor.name === canonical)?.adapter
}

/** The executable a built-in actor needs on PATH, from the detection table. */
export function builtinActorCommand(name: string): string | undefined {
  const adapter = builtinActorAdapter(name)
  if (!adapter) return undefined
  return ACTOR_CLIS.find((entry) => entry.driver === adapter.driver)?.command
}

/** Built-in actors whose CLI is actually installed on this machine. */
export function installedBuiltinActors(pathEnv?: string): BuiltinActor[] {
  const detections = detectActorClis(pathEnv)
  return BUILTIN_ACTORS.filter((actor) =>
    detections.some((detection) => detection.driver === actor.adapter.driver && detection.installed),
  )
}

export type ClaudeResult = {
  text: string
  externalSessionID?: string
  isError: boolean
  costUSD?: number
  inputTokens?: number
  outputTokens?: number
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/**
 * Parse `claude -p --output-format json` output. When stdout is not
 * that JSON shape, fall back honestly to the plain text itself —
 * never invent structure the CLI did not report.
 */
export function parseClaudeResult(stdout: string): ClaudeResult {
  const fallback: ClaudeResult = { text: stdout.trim(), isError: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    return fallback
  }
  const record = recordValue(parsed)
  if (!record) return fallback
  if (record.type !== "result") return fallback
  if (typeof record.result !== "string") return fallback
  if (record.is_error !== undefined && typeof record.is_error !== "boolean") return fallback
  const usage = recordValue(record.usage)
  const inputTokens = usage ? finiteNumber(usage.input_tokens) : undefined
  const outputTokens = usage ? finiteNumber(usage.output_tokens) : undefined
  const costUSD = finiteNumber(record.total_cost_usd)
  return {
    text: record.result,
    ...(typeof record.session_id === "string" && record.session_id.length > 0
      ? { externalSessionID: record.session_id }
      : {}),
    isError: record.is_error === true,
    ...(costUSD !== undefined ? { costUSD } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  }
}

/**
 * The settled outcome of one external actor run, shared by every
 * driver runner: the CLI spine records this shape as a session, so
 * all drivers report through it identically.
 */
export type ActorRun = {
  status: "succeeded" | "failed" | "unavailable" | "interrupted"
  text: string
  externalSessionID?: string
  costUSD?: number
  inputTokens?: number
  outputTokens?: number
  error?: string
}

export type ClaudeActorRun = ActorRun

type ActorProcessOutcome = {
  code: number | null
  stdout: string
  stderr: string
  aborted: boolean
  spawnError?: Error
}

/**
 * Spawn one driver CLI and collect its output under the adapter
 * contract's process discipline: the child runs in the target
 * directory in its own process group, an abort sends SIGTERM to
 * the whole group (the contract's Cancel operation) and escalates
 * to SIGKILL if the tree does not die, and a spawn failure is
 * reported back rather than thrown, so the runner can grade it as
 * "unavailable". The group discipline is load-bearing: several
 * CLIs spawn their own server child (opencode's standalone server)
 * which inherits the CLI's stdout pipe, so killing only the CLI
 * leaves the grandchild holding the pipe open — and this promise
 * settles on the child's close event, which waits for the pipes,
 * so the run would hang long after a stop.
 */
function spawnActorProcess(input: {
  command: string
  args: string[]
  directory: string
  signal?: AbortSignal
  /** Extra environment for the child, merged over the parent's. Most runners need none; opencode's instruction channel is one. */
  env?: Record<string, string>
}): Promise<ActorProcessOutcome> {
  return new Promise<ActorProcessOutcome>((resolve) => {
    const child = spawn(input.command, input.args, {
      cwd: input.directory,
      // No stdin for actor CLIs: the driver never writes to it, and
      // several CLIs (codex exec among them) read a piped stdin to EOF
      // before starting work, so the default open pipe blocks the
      // child forever. "ignore" hands it /dev/null instead.
      stdio: ["ignore", "pipe", "pipe"],
      ...(process.platform !== "win32" ? { detached: true } : {}),
      ...(input.env ? { env: { ...process.env, ...input.env } } : {}),
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    let aborted = false
    let spawnError: Error | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const signalTree = (signal: NodeJS.Signals) => {
      if (process.platform !== "win32" && child.pid) {
        try {
          process.kill(-child.pid, signal)
          return
        } catch {
          // The group is already gone; fall through to the child.
        }
      }
      child.kill(signal)
    }
    const onAbort = () => {
      aborted = true
      signalTree("SIGTERM")
      graceTimer = setTimeout(() => {
        // The tree ignored SIGTERM, or something outside the group
        // still holds a pipe: force the streams shut so the close
        // event fires and the run settles as interrupted.
        signalTree("SIGKILL")
        child.stdout?.destroy()
        child.stderr?.destroy()
      }, 2500)
    }
    input.signal?.addEventListener("abort", onAbort, { once: true })
    const settle = (outcome: ActorProcessOutcome) => {
      if (settled) return
      settled = true
      if (graceTimer) clearTimeout(graceTimer)
      input.signal?.removeEventListener("abort", onAbort)
      resolve(outcome)
    }
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk))
    child.on("error", (error) => {
      spawnError = error
    })
    child.on("close", (code) => {
      settle({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        aborted,
        ...(spawnError ? { spawnError } : {}),
      })
    })
  })
}

/**
 * The claude_code adapter spine (UNI spec §5, local process
 * transport): spawn the Claude Code CLI non-interactively, parse its
 * structured result, and grade the exit honestly.
 */
export async function runClaudeActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
  /**
   * The rendered handoff packet (S-UNI2), delivered through the CLI's
   * own instruction channel: `--append-system-prompt`, the system
   * prompt flag Claude Code accepts. The worktree is never written to.
   */
  instructions?: string
}): Promise<ClaudeActorRun> {
  const command = input.adapter.command ?? "claude"
  if (input.signal?.aborted) {
    return { status: "interrupted", text: "", error: "aborted before start" }
  }
  const outcome = await spawnActorProcess({
    command,
    args: [
      "-p",
      input.prompt,
      "--output-format",
      "json",
      ...(input.instructions ? ["--append-system-prompt", input.instructions] : []),
    ],
    directory: input.directory,
    signal: input.signal,
  })
  if (outcome.aborted) {
    return { status: "interrupted", text: outcome.stdout.trim(), error: "interrupted" }
  }
  if (outcome.spawnError) {
    return { status: "unavailable", text: "", error: `${command}: ${outcome.spawnError.message}` }
  }
  const parsed = parseClaudeResult(outcome.stdout)
  if (outcome.code !== 0 || parsed.isError) {
    return {
      status: "failed",
      text: parsed.text ? parsed.text : outcome.stderr.trim().slice(-1000),
      ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
      ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
      ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
      ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
      error: parsed.isError ? "claude reported an error result" : `exit code ${outcome.code ?? "unknown"}`,
    }
  }
  return {
    status: "succeeded",
    text: parsed.text,
    ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
    ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
    ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
    ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
  }
}

export type CodexResult = {
  text: string
  externalSessionID?: string
  isError: boolean
  error?: string
  inputTokens?: number
  outputTokens?: number
}

/**
 * Parse the `codex exec --json` event stream (JSONL, one event per
 * line). The events that carry run facts:
 *
 * - `thread.started` names the thread in `thread_id`: the external
 *   session id.
 * - `item.completed` with an `agent_message` item carries agent
 *   output in `text`. A turn can report several (commentary, then
 *   the final answer); the last one is the turn's answer, matching
 *   what the CLI itself treats as the last message.
 * - `turn.completed` reports `usage` token counts.
 * - `error` (with `message`) and `turn.failed` (with
 *   `error.message`) mark the run failed.
 *
 * Unknown event types and malformed lines are skipped, never
 * thrown: the stream is another program's output, and a line this
 * parser does not understand must not sink the facts it does.
 */
export function parseCodexEvents(stdout: string): CodexResult {
  const result: CodexResult = { text: "", isError: false }
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const event = recordValue(parsed)
    if (!event) continue
    if (event.type === "thread.started") {
      if (typeof event.thread_id === "string" && event.thread_id.length > 0) {
        result.externalSessionID = event.thread_id
      }
      continue
    }
    if (event.type === "item.completed") {
      const item = recordValue(event.item)
      if (item?.type === "agent_message" && typeof item.text === "string") {
        result.text = item.text
      }
      continue
    }
    if (event.type === "turn.completed") {
      const usage = recordValue(event.usage)
      const inputTokens = usage ? finiteNumber(usage.input_tokens) : undefined
      const outputTokens = usage ? finiteNumber(usage.output_tokens) : undefined
      if (inputTokens !== undefined) result.inputTokens = inputTokens
      if (outputTokens !== undefined) result.outputTokens = outputTokens
      // A turn can also complete as failed: the completion then
      // carries the error (the shape T3 Code's adapter grades in
      // the app-server stream, where a usage-limit stop arrives as
      // a failed turn/completed repeating the error sentence).
      const turn = recordValue(event.turn)
      const failure = recordValue(event.error) ?? recordValue(turn?.error)
      if (failure || turn?.status === "failed") {
        result.isError = true
        if (typeof failure?.message === "string" && failure.message.length > 0) result.error = failure.message
      }
      continue
    }
    if (event.type === "error") {
      result.isError = true
      if (typeof event.message === "string" && event.message.length > 0) result.error = event.message
      continue
    }
    if (event.type === "turn.failed") {
      result.isError = true
      const error = recordValue(event.error)
      if (typeof error?.message === "string" && error.message.length > 0) result.error = error.message
      continue
    }
  }
  return result
}

export type CodexActorRun = ActorRun

/**
 * The codex adapter spine (UNI spec §5, local process transport):
 * spawn `codex exec --json`, fold its event stream into the shared
 * run shape, and grade the exit honestly. Codex reports token
 * counts, not a dollar cost, so cost stays absent rather than
 * invented. Process discipline is the shared one: target directory,
 * SIGTERM on abort, spawn failure graded "unavailable".
 */
export async function runCodexActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
  /**
   * The rendered handoff packet (S-UNI2), delivered through the CLI's
   * own instruction channel: the `developer_instructions` config
   * override, a field the installed CLI verifiably recognizes (it is
   * rejected as unknown under `--strict-config` when misspelled, and
   * accepted when correct). The value is a JSON string, which is also
   * a valid TOML basic string, the form `-c` parses. The worktree is
   * never written to.
   */
  instructions?: string
}): Promise<CodexActorRun> {
  const command = input.adapter.command ?? "codex"
  if (input.signal?.aborted) {
    return { status: "interrupted", text: "", error: "aborted before start" }
  }
  const outcome = await spawnActorProcess({
    command,
    args: [
      "exec",
      "--json",
      // `codex exec` defaults to a read-only sandbox, in which the actor
      // can produce code as text but never apply it — every run would end
      // with no checkable change and grade attested at best. An actor run
      // is a worktree task: it needs workspace write access, the same
      // posture the interactive CLI grants inside a project.
      "-s",
      "workspace-write",
      ...(input.instructions ? ["-c", `developer_instructions=${JSON.stringify(input.instructions)}`] : []),
      input.prompt,
    ],
    directory: input.directory,
    signal: input.signal,
  })
  if (outcome.aborted) {
    return { status: "interrupted", text: outcome.stdout.trim(), error: "interrupted" }
  }
  if (outcome.spawnError) {
    return { status: "unavailable", text: "", error: `${command}: ${outcome.spawnError.message}` }
  }
  const parsed = parseCodexEvents(outcome.stdout)
  if (outcome.code !== 0 || parsed.isError) {
    return {
      status: "failed",
      text: parsed.text ? parsed.text : outcome.stderr.trim().slice(-1000),
      ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
      ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
      ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
      error: parsed.error ?? `exit code ${outcome.code ?? "unknown"}`,
    }
  }
  return {
    status: "succeeded",
    text: parsed.text,
    ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
    ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
    ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
  }
}

export type OpencodeResult = {
  text: string
  externalSessionID?: string
  isError: boolean
  error?: string
  costUSD?: number
  inputTokens?: number
  outputTokens?: number
}

/**
 * Parse the `opencode run --format json` event stream (JSONL, one
 * event per line; the shape the CLI's own run command emits, read
 * from its source at v1.19.6). The events that carry run facts:
 *
 * - Every event names the session in top-level `sessionID`.
 * - `text` carries a completed text part in `part.text`. A turn can
 *   report several (commentary, then the final answer); the last one
 *   is the turn's answer, the same convention the Codex parser uses.
 * - `step_finish` carries the step's `part.tokens` and `part.cost`;
 *   usage and cost accumulate across steps, and both are figures the
 *   CLI itself reports, so they are carried through as reported.
 * - `error` carries the raw error object; its message lives at
 *   `error.data.message` for API-shaped errors.
 *
 * Unknown event types and malformed lines are skipped, never thrown.
 */
export function parseOpencodeEvents(stdout: string): OpencodeResult {
  const result: OpencodeResult = { text: "", isError: false }
  let costUSD: number | undefined
  let inputTokens: number | undefined
  let outputTokens: number | undefined
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const event = recordValue(parsed)
    if (!event) continue
    if (typeof event.sessionID === "string" && event.sessionID.length > 0) {
      result.externalSessionID = event.sessionID
    }
    if (event.type === "text") {
      const part = recordValue(event.part)
      if (typeof part?.text === "string" && part.text.length > 0) result.text = part.text
      continue
    }
    if (event.type === "step_finish") {
      const part = recordValue(event.part)
      const tokens = recordValue(part?.tokens)
      const input = tokens ? finiteNumber(tokens.input) : undefined
      const output = tokens ? finiteNumber(tokens.output) : undefined
      if (input !== undefined) inputTokens = (inputTokens ?? 0) + input
      if (output !== undefined) outputTokens = (outputTokens ?? 0) + output
      const cost = part ? finiteNumber(part.cost) : undefined
      if (cost !== undefined) costUSD = (costUSD ?? 0) + cost
      continue
    }
    if (event.type === "error") {
      result.isError = true
      const error = recordValue(event.error)
      const data = recordValue(error?.data)
      const message =
        typeof data?.message === "string" && data.message.length > 0
          ? data.message
          : typeof error?.message === "string" && error.message.length > 0
            ? error.message
            : typeof error?.name === "string" && error.name.length > 0
              ? error.name
              : undefined
      if (message) result.error = message
      continue
    }
  }
  return {
    ...result,
    ...(costUSD !== undefined ? { costUSD } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  }
}

export type OpencodeActorRun = ActorRun

/** The agent name the opencode instruction channel registers for one run. Deliberately Grist-specific so it cannot collide with a user's own agents by accident. */
const OPENCODE_HANDOFF_AGENT = "grist-handoff"

/**
 * The opencode instruction channel (S-UNI2 §5.3): OpenCode accepts
 * inline config content through OPENCODE_CONFIG_CONTENT, and an
 * agent defined there carries its system prompt in `prompt` (the
 * channel was verified against the installed CLI: `opencode debug
 * config` resolves an agent defined this way with its prompt
 * intact). The runner defines one primary agent named for Grist and
 * selects it with `--agent`; the worktree is never written to. A
 * config the user already supplied through the same variable is
 * merged, not replaced: their keys stand, the Grist agent is added
 * alongside. An unparseable existing value cannot be merged, so the
 * run's content stands alone for that one child process.
 */
function opencodeHandoffConfigContent(instructions: string): string {
  let base: Record<string, unknown> = {}
  const existing = process.env.OPENCODE_CONFIG_CONTENT
  if (existing) {
    try {
      base = recordValue(JSON.parse(existing)) ?? {}
    } catch {
      base = {}
    }
  }
  const agents = recordValue(base.agent) ?? {}
  return JSON.stringify({
    ...base,
    agent: {
      ...agents,
      [OPENCODE_HANDOFF_AGENT]: {
        description: "Grist handoff brief for this run",
        mode: "primary",
        prompt: instructions,
      },
    },
  })
}

/**
 * The opencode adapter spine (UNI spec §5, local process transport):
 * spawn `opencode run --format json`, fold its event stream into the
 * shared run shape, and grade the exit honestly. No `--auto` flag:
 * the run keeps the CLI's own permission posture (asks auto-reject
 * in non-interactive mode), never an emulated one (§14). Process
 * discipline is the shared one.
 *
 * `--standalone` is load-bearing: without it the v2 `run` elects the
 * user's background managed service, whose channel-default port is
 * shared with every other build of the same lineage on the machine.
 * When anything else holds that port without a healthy registration
 * (a stale service, a sibling product's daemon), the election can
 * never complete and the run dies minutes later with "Timed out
 * waiting for the background service to start" before doing any
 * work — the failure that made this actor look broken. A standalone
 * run gets a private server on an ephemeral port instead; sessions
 * still land in the same data directory, so nothing is lost.
 */
export async function runOpencodeActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
  /** The rendered handoff packet (S-UNI2), delivered through the inline-config agent channel described above. */
  instructions?: string
}): Promise<OpencodeActorRun> {
  const command = input.adapter.command ?? "opencode"
  if (input.signal?.aborted) {
    return { status: "interrupted", text: "", error: "aborted before start" }
  }
  const outcome = await spawnActorProcess({
    command,
    args: [
      "run",
      "--standalone",
      "--format",
      "json",
      ...(input.instructions ? ["--agent", OPENCODE_HANDOFF_AGENT] : []),
      input.prompt,
    ],
    directory: input.directory,
    signal: input.signal,
    ...(input.instructions ? { env: { OPENCODE_CONFIG_CONTENT: opencodeHandoffConfigContent(input.instructions) } } : {}),
  })
  if (outcome.aborted) {
    return { status: "interrupted", text: outcome.stdout.trim(), error: "interrupted" }
  }
  if (outcome.spawnError) {
    return { status: "unavailable", text: "", error: `${command}: ${outcome.spawnError.message}` }
  }
  const parsed = parseOpencodeEvents(outcome.stdout)
  if (outcome.code !== 0 || parsed.isError) {
    return {
      status: "failed",
      text: parsed.text ? parsed.text : outcome.stderr.trim().slice(-1000),
      ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
      ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
      ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
      ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
      error: parsed.error ?? `exit code ${outcome.code ?? "unknown"}`,
    }
  }
  return {
    status: "succeeded",
    text: parsed.text,
    ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
    ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
    ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
    ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
  }
}

export type HermesResult = {
  text: string
  externalSessionID?: string
  isError: boolean
  error?: string
  inputTokens?: number
  outputTokens?: number
}

/**
 * Parse the `hermes chat --format stream-json` event stream (JSONL,
 * one event per line; the event table is the CLI's documented
 * contract in its CLI Commands Reference). The events that carry run
 * facts:
 *
 * - `system` with subtype `init` names the session in `session_id`.
 * - `text` carries a streamed assistant text delta in `text`.
 * - `result` is the terminal record, always emitted once a
 *   conversation starts: `session_id`, the whole reply in `text`
 *   (authoritative over the deltas), `tokens` (`input`, `output`),
 *   `exit_code`, and `error` when the turn failed.
 *
 * The stream reports tokens but no cost, so cost stays absent rather
 * than invented. Unknown event types and malformed lines are
 * skipped, never thrown. Without a terminal record (the CLI died
 * before the conversation started), the folded deltas are the text
 * and the process exit code alone grades the run.
 */
export function parseHermesEvents(stdout: string): HermesResult {
  const result: HermesResult = { text: "", isError: false }
  let deltas = ""
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const event = recordValue(parsed)
    if (!event) continue
    if (event.type === "system") {
      if (typeof event.session_id === "string" && event.session_id.length > 0) {
        result.externalSessionID = event.session_id
      }
      continue
    }
    if (event.type === "text") {
      if (typeof event.text === "string") deltas += event.text
      continue
    }
    if (event.type === "result") {
      if (typeof event.session_id === "string" && event.session_id.length > 0) {
        result.externalSessionID = event.session_id
      }
      if (typeof event.text === "string") result.text = event.text
      const tokens = recordValue(event.tokens)
      const inputTokens = tokens ? finiteNumber(tokens.input) : undefined
      const outputTokens = tokens ? finiteNumber(tokens.output) : undefined
      if (inputTokens !== undefined) result.inputTokens = inputTokens
      if (outputTokens !== undefined) result.outputTokens = outputTokens
      if (typeof event.exit_code === "number" && event.exit_code !== 0) result.isError = true
      const errorRecord = recordValue(event.error)
      const message =
        typeof event.error === "string" && event.error.length > 0
          ? event.error
          : typeof errorRecord?.message === "string" && errorRecord.message.length > 0
            ? errorRecord.message
            : undefined
      if (message) {
        result.isError = true
        result.error = message
      }
      continue
    }
  }
  if (!result.text && deltas) result.text = deltas
  return result
}

export type HermesActorRun = ActorRun

/**
 * The hermes adapter spine (UNI spec §5, local process transport):
 * spawn `hermes chat -q <prompt> --format stream-json` (non-TTY
 * stdio makes the one-shot answer-and-exit behavior the documented
 * default), fold its event stream into the shared run shape, and
 * grade the exit honestly. Hermes has no instruction channel Grist
 * can honestly use (its rules files are the user's own), so the
 * handoff packet arrives through the prompt prefix (§5.3's last
 * resort, recorded as such by the rendering ladder); should an
 * instruction text ever be handed to this runner directly, it is
 * prefixed the same way rather than dropped. Process discipline is
 * the shared one.
 */
export async function runHermesActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
  instructions?: string
}): Promise<HermesActorRun> {
  const command = input.adapter.command ?? "hermes"
  if (input.signal?.aborted) {
    return { status: "interrupted", text: "", error: "aborted before start" }
  }
  const prompt = input.instructions ? `${input.instructions}\n\n${input.prompt}` : input.prompt
  const outcome = await spawnActorProcess({
    command,
    args: ["chat", "-q", prompt, "--format", "stream-json"],
    directory: input.directory,
    signal: input.signal,
  })
  if (outcome.aborted) {
    return { status: "interrupted", text: outcome.stdout.trim(), error: "interrupted" }
  }
  if (outcome.spawnError) {
    return { status: "unavailable", text: "", error: `${command}: ${outcome.spawnError.message}` }
  }
  const parsed = parseHermesEvents(outcome.stdout)
  if (outcome.code !== 0 || parsed.isError) {
    return {
      status: "failed",
      text: parsed.text ? parsed.text : outcome.stderr.trim().slice(-1000),
      ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
      ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
      ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
      error: parsed.error ?? `exit code ${outcome.code ?? "unknown"}`,
    }
  }
  return {
    status: "succeeded",
    text: parsed.text,
    ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
    ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
    ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
  }
}

export type OpenclawResult = {
  text: string
  externalSessionID?: string
  isError: boolean
  error?: string
  costUSD?: number
  inputTokens?: number
  outputTokens?: number
}

/**
 * Find the agent-exec envelope in stdout: the CLI prints exactly one
 * JSON document, but a wrapper or a future version may surround it,
 * so a whole-output parse is tried first and a line scan (last
 * envelope-shaped line wins) second. Envelope-shaped means the
 * exec contract's own markers: a string `status` plus a `final`
 * string or a `payloads` array.
 */
function openclawEnvelope(stdout: string): Record<string, unknown> | undefined {
  const shaped = (candidate: unknown): Record<string, unknown> | undefined => {
    const record = recordValue(candidate)
    if (!record) return undefined
    if (typeof record.status !== "string") return undefined
    if (typeof record.final === "string" || Array.isArray(record.payloads)) return record
    return undefined
  }
  try {
    const whole = shaped(JSON.parse(stdout.trim()))
    if (whole) return whole
  } catch {
    // Not a single JSON document; the line scan below still applies.
  }
  const lines = stdout.split("\n")
  for (let index = lines.length - 1; index >= 0; index--) {
    const trimmed = lines[index].trim()
    if (!trimmed.startsWith("{")) continue
    try {
      const found = shaped(JSON.parse(trimmed))
      if (found) return found
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Parse the `openclaw agent exec --json` envelope: the strict
 * process contract the CLI's own exec command documents in source.
 * The fields that carry run facts:
 *
 * - `status` is `ok`, `error`, or `timeout`, with `ok` its boolean
 *   mirror; anything but `ok` is a failed run.
 * - `final` is the reply text (the CLI's own projection of its
 *   payloads: non-error, non-reasoning, non-commentary texts joined).
 *   Without it, the same projection is applied to `payloads` here.
 * - `sessionId` names the embedded session the turn ran in; it is
 *   an empty string when the CLI has none to report, and stays
 *   absent here rather than becoming an invented id.
 * - `usage` carries token counts (`input`, `output`) and `costUsd`
 *   the dollar figure, each only when the CLI reports them.
 * - `error.message` is the failure, in the CLI's own words.
 *
 * Output that is not the envelope falls back honestly to the plain
 * text itself, the same posture as the Claude parser.
 */
export function parseOpenclawResult(stdout: string): OpenclawResult {
  const envelope = openclawEnvelope(stdout)
  if (!envelope) return { text: stdout.trim(), isError: false }
  const payloads = Array.isArray(envelope.payloads) ? envelope.payloads : []
  const payloadText = payloads
    .map((payload) => recordValue(payload))
    .flatMap((payload) =>
      payload !== undefined &&
      payload.isError !== true &&
      payload.isReasoning !== true &&
      payload.isCommentary !== true &&
      typeof payload.text === "string" &&
      payload.text.trim().length > 0
        ? [payload.text.trimEnd()]
        : [],
    )
    .join("\n")
  const text =
    typeof envelope.final === "string" && envelope.final.length > 0 ? envelope.final : payloadText
  const usage = recordValue(envelope.usage)
  const inputTokens = usage ? finiteNumber(usage.input) : undefined
  const outputTokens = usage ? finiteNumber(usage.output) : undefined
  const costUSD = finiteNumber(envelope.costUsd)
  const error = recordValue(envelope.error)
  const isError = envelope.status !== "ok" || envelope.ok === false
  return {
    text,
    ...(typeof envelope.sessionId === "string" && envelope.sessionId.length > 0
      ? { externalSessionID: envelope.sessionId }
      : {}),
    isError,
    ...(isError && typeof error?.message === "string" && error.message.length > 0 ? { error: error.message } : {}),
    ...(costUSD !== undefined ? { costUSD } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  }
}

export type OpenclawActorRun = ActorRun

/**
 * The openclaw adapter spine (UNI spec §5, local process transport):
 * spawn `openclaw agent exec --json` with `--cwd` pinning the agent
 * workspace and tool working directory to the target directory (the
 * exec surface is the CLI's isolated headless turn: no gateway
 * session is touched and no reply is delivered anywhere). Exit
 * codes are the contract's own: 0 ok, 1 error, 2 timeout, all graded
 * as the shared shape requires. OpenClaw has no instruction channel
 * Grist can honestly use (its workspace rules files are the user's
 * own), so the handoff packet arrives through the prompt prefix
 * (§5.3's last resort, recorded as such by the rendering ladder);
 * should an instruction text ever be handed to this runner directly,
 * it is prefixed the same way rather than dropped. Process
 * discipline is the shared one.
 */
export async function runOpenclawActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
  instructions?: string
}): Promise<OpenclawActorRun> {
  const command = input.adapter.command ?? "openclaw"
  if (input.signal?.aborted) {
    return { status: "interrupted", text: "", error: "aborted before start" }
  }
  const prompt = input.instructions ? `${input.instructions}\n\n${input.prompt}` : input.prompt
  const outcome = await spawnActorProcess({
    command,
    args: ["agent", "exec", "--cwd", input.directory, "--json", prompt],
    directory: input.directory,
    signal: input.signal,
  })
  if (outcome.aborted) {
    return { status: "interrupted", text: outcome.stdout.trim(), error: "interrupted" }
  }
  if (outcome.spawnError) {
    return { status: "unavailable", text: "", error: `${command}: ${outcome.spawnError.message}` }
  }
  const parsed = parseOpenclawResult(outcome.stdout)
  if (outcome.code !== 0 || parsed.isError) {
    return {
      status: "failed",
      text: parsed.text ? parsed.text : outcome.stderr.trim().slice(-1000),
      ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
      ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
      ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
      ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
      error: parsed.error ?? `exit code ${outcome.code ?? "unknown"}`,
    }
  }
  return {
    status: "succeeded",
    text: parsed.text,
    ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
    ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
    ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
    ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
  }
}

export type CursorResult = {
  text: string
  externalSessionID?: string
  isError: boolean
  error?: string
  inputTokens?: number
  outputTokens?: number
}

/**
 * Parse the Cursor agent CLI's `--output-format stream-json` event
 * stream (NDJSON, one event per line; the shape Cursor's headless
 * documentation describes and T3 Code's Cursor research records).
 * The events that carry run facts:
 *
 * - `system` with subtype `init` names the session in `session_id`
 *   (later events repeat it; any sighting is authoritative).
 * - `assistant` carries one message's content blocks; the text
 *   blocks fold into the reply. A later message replaces the fold
 *   only when the terminal record never lands (see below).
 * - `result` is the terminal record: `result` is the final answer
 *   text (authoritative over the folded messages, the convention the
 *   Hermes parser uses for its own terminal record), `is_error` /
 *   a non-`success` subtype mark failure, and `usage` reports token
 *   counts in camelCase (`inputTokens`, `outputTokens`). Cursor
 *   reports no dollar cost, so cost stays absent rather than
 *   invented.
 *
 * On failure the stream may end with no `result` event at all; the
 * folded assistant text is then the reply and the process exit code
 * alone grades the run, again the Hermes precedent. Unknown event
 * types and malformed lines are skipped, never thrown.
 */
export function parseCursorEvents(stdout: string): CursorResult {
  const result: CursorResult = { text: "", isError: false }
  let folded = ""
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const event = recordValue(parsed)
    if (!event) continue
    if (typeof event.session_id === "string" && event.session_id.length > 0) {
      result.externalSessionID = event.session_id
    }
    if (event.type === "assistant") {
      const message = recordValue(event.message)
      const content = Array.isArray(message?.content) ? message.content : Array.isArray(event.content) ? event.content : []
      const text = content
        .map((block) => recordValue(block))
        .flatMap((block) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : []))
        .join("")
      if (text) folded = text
      else if (typeof event.text === "string" && event.text.length > 0) folded = event.text
      continue
    }
    if (event.type === "result") {
      if (typeof event.result === "string") result.text = event.result
      const subtype = typeof event.subtype === "string" ? event.subtype : undefined
      if (event.is_error === true || (subtype !== undefined && subtype !== "success")) result.isError = true
      const usage = recordValue(event.usage)
      const inputTokens = usage ? finiteNumber(usage.inputTokens) : undefined
      const outputTokens = usage ? finiteNumber(usage.outputTokens) : undefined
      if (inputTokens !== undefined) result.inputTokens = inputTokens
      if (outputTokens !== undefined) result.outputTokens = outputTokens
      continue
    }
  }
  if (!result.text && folded) result.text = folded
  return result
}

export type CursorActorRun = ActorRun

/**
 * The cursor adapter spine (UNI spec §5, local process transport):
 * spawn the Cursor agent CLI in print mode, `cursor-agent -p
 * <prompt> --output-format stream-json --workspace <dir>`, and fold
 * its event stream into the shared run shape. T3 Code drives Cursor
 * through the `@cursor/sdk` library instead; Grist's contract is
 * the provider's own CLI in its documented headless mode (the same
 * judgment S-UNI4 made for Codex), which keeps the actor on its own
 * login on the user's machine with no library in the loop.
 *
 * No `--force` and no `--trust`: print mode's own documented
 * posture is that actions which run without approval run and the
 * rest are rejected, and a workspace Cursor does not trust fails
 * with Cursor's own error — the run keeps the CLI's permission
 * posture rather than widening it, the opencode precedent. Cursor
 * has no per-run system prompt flag Grist can honestly use (its
 * rules files are the user's own), so the handoff packet arrives
 * through the prompt prefix (§5.3's last resort, recorded as such);
 * should an instruction text ever be handed to this runner
 * directly, it is prefixed the same way rather than dropped.
 * Process discipline is the shared one.
 */
export async function runCursorActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
  instructions?: string
}): Promise<CursorActorRun> {
  const command = input.adapter.command ?? "cursor-agent"
  if (input.signal?.aborted) {
    return { status: "interrupted", text: "", error: "aborted before start" }
  }
  const prompt = input.instructions ? `${input.instructions}\n\n${input.prompt}` : input.prompt
  const outcome = await spawnActorProcess({
    command,
    args: ["-p", prompt, "--output-format", "stream-json", "--workspace", input.directory],
    directory: input.directory,
    signal: input.signal,
  })
  if (outcome.aborted) {
    return { status: "interrupted", text: outcome.stdout.trim(), error: "interrupted" }
  }
  if (outcome.spawnError) {
    return { status: "unavailable", text: "", error: `${command}: ${outcome.spawnError.message}` }
  }
  const parsed = parseCursorEvents(outcome.stdout)
  if (outcome.code !== 0 || parsed.isError) {
    return {
      status: "failed",
      text: parsed.text ? parsed.text : outcome.stderr.trim().slice(-1000),
      ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
      ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
      ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
      error: parsed.isError ? "cursor reported an error result" : `exit code ${outcome.code ?? "unknown"}`,
    }
  }
  return {
    status: "succeeded",
    text: parsed.text,
    ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
    ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
    ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
  }
}

export type GrokResult = {
  text: string
  externalSessionID?: string
  isError: boolean
  error?: string
  costUSD?: number
  inputTokens?: number
  outputTokens?: number
}

/**
 * Parse the Grok CLI's headless `--output-format json` document:
 * exactly one JSON object, printed when the run completes (the
 * shape xAI's own headless-mode guide specifies). The fields that
 * carry run facts:
 *
 * - `text` is the reply; `sessionId` names the session (the guide:
 *   "useful for resuming the conversation later").
 * - `stopReason` is the ACP stop token (`end_turn`, `max_tokens`,
 *   `max_turn_requests`, `refusal`, `cancelled`). Only `refusal` is
 *   graded an error here; the rest ride the process exit code,
 *   which the CLI itself sets non-zero for a max-turns stop.
 * - `usage` carries token counts (`input_tokens` is the uncached
 *   count, cache reads reported separately; the shared run shape
 *   has no cache fields, so the reported input/output counts are
 *   carried as named).
 * - `total_cost_usd` is present only when the server reported a
 *   complete cost (the guide: "Absence means unreported or
 *   incomplete, never free"), so it is carried only when present.
 * - A failure is an error object, `{"type":"error","message":…}`,
 *   with a non-zero exit; its message is the CLI's own words.
 *
 * Output that is not that object falls back honestly to the plain
 * text itself, the Claude parser's posture.
 */
export function parseGrokResult(stdout: string): GrokResult {
  const fallback: GrokResult = { text: stdout.trim(), isError: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    return fallback
  }
  const record = recordValue(parsed)
  if (!record) return fallback
  if (record.type === "error") {
    return {
      text: "",
      isError: true,
      ...(typeof record.message === "string" && record.message.length > 0
        ? { error: record.message }
        : {}),
      ...(typeof record.sessionId === "string" && record.sessionId.length > 0
        ? { externalSessionID: record.sessionId }
        : {}),
    }
  }
  if (typeof record.text !== "string") return fallback
  const usage = recordValue(record.usage)
  const inputTokens = usage ? finiteNumber(usage.input_tokens) : undefined
  const outputTokens = usage ? finiteNumber(usage.output_tokens) : undefined
  const costUSD = finiteNumber(record.total_cost_usd)
  const stopReason = typeof record.stopReason === "string" ? record.stopReason : undefined
  return {
    text: record.text,
    ...(typeof record.sessionId === "string" && record.sessionId.length > 0
      ? { externalSessionID: record.sessionId }
      : {}),
    isError: stopReason === "refusal",
    ...(stopReason === "refusal" ? { error: "grok refused the prompt (stopReason refusal)" } : {}),
    ...(costUSD !== undefined ? { costUSD } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  }
}

export type GrokActorRun = ActorRun

/**
 * The grok_build adapter spine (UNI spec §5, local process
 * transport): spawn `grok -p <prompt> --output-format json --cwd
 * <dir> --no-auto-update` — the CLI's documented headless mode for
 * scripts (xAI's headless guide recommends `--no-auto-update` for
 * automated environments, so a run never mutates its own tool
 * mid-task). T3 Code drives Grok over ACP (`grok agent stdio`)
 * with xAI's extension notifications; that transport serves T3's
 * interactive surface (steering, per-prompt completion signals),
 * while Grist's one-shot contract is satisfied by the headless
 * mode the provider documents for exactly this use — the Codex
 * judgment again. Grok also remains reachable through the generic
 * ACP runner for anyone who registers it that way.
 *
 * The handoff packet rides the CLI's own instruction channel:
 * `--rules`, the headless flag the guide describes as custom rules
 * for the system prompt. No `--always-approve` and no
 * `--permission-mode`: the run keeps the CLI's own permission
 * posture, like every other runner. Process discipline is the
 * shared one.
 */
export async function runGrokActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
  /** The rendered handoff packet (S-UNI2), delivered through the `--rules` system-prompt channel described above. */
  instructions?: string
}): Promise<GrokActorRun> {
  const command = input.adapter.command ?? "grok"
  if (input.signal?.aborted) {
    return { status: "interrupted", text: "", error: "aborted before start" }
  }
  const outcome = await spawnActorProcess({
    command,
    args: [
      "-p",
      input.prompt,
      "--output-format",
      "json",
      "--cwd",
      input.directory,
      "--no-auto-update",
      ...(input.instructions ? ["--rules", input.instructions] : []),
    ],
    directory: input.directory,
    signal: input.signal,
  })
  if (outcome.aborted) {
    return { status: "interrupted", text: outcome.stdout.trim(), error: "interrupted" }
  }
  if (outcome.spawnError) {
    return { status: "unavailable", text: "", error: `${command}: ${outcome.spawnError.message}` }
  }
  const parsed = parseGrokResult(outcome.stdout)
  if (outcome.code !== 0 || parsed.isError) {
    return {
      status: "failed",
      text: parsed.text ? parsed.text : outcome.stderr.trim().slice(-1000),
      ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
      ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
      ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
      ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
      error: parsed.error ?? `exit code ${outcome.code ?? "unknown"}`,
    }
  }
  return {
    status: "succeeded",
    text: parsed.text,
    ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
    ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
    ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
    ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
  }
}

/**
 * Assemble an adapter from the flat frontmatter fields of a definition
 * file (`adapter_tier`, `adapter_driver`, `adapter_command`,
 * `adapter_cost_class`, `adapter_capabilities`) — the authoring form
 * buildAgentDefinitionObject reads and the materialization form
 * renderAgentDefinitionFile writes. Returns undefined when no adapter
 * fields are present (a native definition) or when the assembled block
 * fails validation: a partial block is invalid, never half an adapter.
 */
export function agentAdapterFromFrontmatter(fields: Record<string, string>): AgentAdapter | undefined {
  if (!fields.adapter_driver && !fields.adapter_tier) return undefined
  return parseAgentAdapter({
    tier: fields.adapter_tier,
    driver: fields.adapter_driver,
    ...(fields.adapter_command ? { command: fields.adapter_command } : {}),
    cost_class: fields.adapter_cost_class,
    capabilities: frontmatterFlowList(fields.adapter_capabilities),
  })
}

/** A YAML flow list (`[a, b]`) or single scalar, read shallowly — the frontmatter scan's own posture. */
function frontmatterFlowList(raw: string | undefined): string[] {
  if (!raw?.trim()) return []
  const trimmed = raw.trim()
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((item) => item.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1"))
      .filter((item) => item.length > 0)
  }
  return [trimmed.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")]
}
