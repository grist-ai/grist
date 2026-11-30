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

export type ClaudeActorRun = {
  status: "succeeded" | "failed" | "unavailable" | "interrupted"
  text: string
  externalSessionID?: string
  costUSD?: number
  inputTokens?: number
  outputTokens?: number
  error?: string
}

/**
 * The claude_code adapter spine (UNI spec §5, local process
 * transport): spawn the Claude Code CLI non-interactively, parse its
 * structured result, and grade the exit honestly. SIGTERM-on-abort
 * is the contract's Cancel operation — an aborted signal kills the
 * child and the run reports "interrupted".
 */
export function runClaudeActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
}): Promise<ClaudeActorRun> {
  const command = input.adapter.command ?? "claude"
  if (input.signal?.aborted) {
    return Promise.resolve({ status: "interrupted", text: "", error: "aborted before start" })
  }
  return new Promise<ClaudeActorRun>((resolve) => {
    const child = spawn(command, ["-p", input.prompt, "--output-format", "json"], {
      cwd: input.directory,
    })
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
    const settle = (run: ClaudeActorRun) => {
      if (settled) return
      settled = true
      input.signal?.removeEventListener("abort", onAbort)
      resolve(run)
    }
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk))
    child.on("error", (error) => {
      spawnError = error
    })
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf-8")
      const stderr = Buffer.concat(stderrChunks).toString("utf-8")
      if (aborted) {
        settle({ status: "interrupted", text: stdout.trim(), error: "interrupted" })
        return
      }
      if (spawnError) {
        settle({
          status: "unavailable",
          text: "",
          error: `${command}: ${spawnError.message}`,
        })
        return
      }
      const parsed = parseClaudeResult(stdout)
      if (code !== 0 || parsed.isError) {
        settle({
          status: "failed",
          text: parsed.text ? parsed.text : stderr.trim().slice(-1000),
          ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
          ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
          ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
          ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
          error: parsed.isError ? "claude reported an error result" : `exit code ${code ?? "unknown"}`,
        })
        return
      }
      settle({
        status: "succeeded",
        text: parsed.text,
        ...(parsed.externalSessionID ? { externalSessionID: parsed.externalSessionID } : {}),
        ...(parsed.costUSD !== undefined ? { costUSD: parsed.costUSD } : {}),
        ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
        ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
      })
    })
  })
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
