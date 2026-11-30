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

/** Tier 1 CLI actors Grist knows how to detect and drive, by driver. */
export const ACTOR_CLIS: readonly { driver: AdapterDriver; command: string }[] = [
  { driver: "claude_code", command: "claude" },
  { driver: "codex", command: "codex" },
  { driver: "opencode", command: "opencode" },
  { driver: "hermes", command: "hermes" },
  { driver: "openclaw", command: "openclaw" },
  { driver: "cursor", command: "cursor" },
  { driver: "grok_build", command: "grok" },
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
 * directory, an abort sends SIGTERM (the contract's Cancel
 * operation), and a spawn failure is reported back rather than
 * thrown, so the runner can grade it as "unavailable".
 */
function spawnActorProcess(input: {
  command: string
  args: string[]
  directory: string
  signal?: AbortSignal
}): Promise<ActorProcessOutcome> {
  return new Promise<ActorProcessOutcome>((resolve) => {
    const child = spawn(input.command, input.args, { cwd: input.directory })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false
    let aborted = false
    let spawnError: Error | undefined
    const onAbort = () => {
      aborted = true
      child.kill("SIGTERM")
    }
    input.signal?.addEventListener("abort", onAbort, { once: true })
    const settle = (outcome: ActorProcessOutcome) => {
      if (settled) return
      settled = true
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
