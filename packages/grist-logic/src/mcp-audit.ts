import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

/**
 * The local MCP audit trail (MCP/skills gateway spec §6, S-MCPG2).
 *
 * Every tool call on the local endpoint writes exactly one row here:
 * who called (actor and run where known), which tool, its effects
 * class, a hash of the arguments plus a redacted summary (argument
 * bodies are NEVER stored — they can carry secrets and code), the
 * result status, and the duration. Token lifecycle events (mint,
 * end) ride the same file as rows whose tool names say what they
 * are, so the token a run held is recorded against that run in the
 * same trail its calls land in (§4.4).
 *
 * The file is `.grist/mcp-audit.jsonl`, a sibling of the gate
 * decisions log (`.grist/gate-decisions.jsonl`) in the same
 * append-only JSONL style, and the row shape is the one the team
 * endpoint (S-MCPG4) will emit: same field names, same redaction,
 * so one reader spans local and gateway trails.
 */

export type McpAuditRow = {
  id: string
  at: number
  /** How the caller authenticated: the machine owner's own session, or a run-scoped token. */
  caller: "local" | "token"
  /** The token's record id, when the caller held one. Never the token itself. */
  token_id?: string
  /** The actor the call is attributed to, where known. */
  actor?: string
  /** The run (session) the call belongs to, where known. */
  run_id?: string
  conversation_id?: string
  container?: string
  tool: string
  /** The serving server's name; Grist's own tools are served by "grist". Upstream servers (S-MCPG3) will carry theirs. */
  server: string
  /** The tool's declared effects class (spec §5). */
  effects_class: string
  /** sha256 hex of the canonical JSON of the call arguments. */
  args_hash: string
  /** Redacted summary: argument names with value kinds and lengths, never values. */
  args_summary: string
  status: "ok" | "error" | "refused"
  /** The refusal or error reason, when status is not ok. Reasons are Grist's own strings, never argument echoes. */
  error?: string
  duration_ms: number
}

export function mcpAuditPath(cwd: string): string {
  return process.env.GRIST_MCP_AUDIT_PATH ?? path.join(cwd, ".grist", "mcp-audit.jsonl")
}

/** Canonical argument hash: stable key order, so the same call hashes the same on any machine. */
export function hashMcpArgs(args: unknown): string {
  return createHash("sha256").update(canonicalJson(args)).digest("hex")
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/**
 * The redacted summary of one call's arguments: each argument's name
 * with its value's kind and size (`query:string(24)`, `detail:object(3)`).
 * Enough to debug shape and volume; nothing that could carry a
 * secret, a prompt, or code out of the run that sent it.
 */
export function summarizeMcpArgs(args: unknown): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "(none)"
  const parts = Object.entries(args as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}:${describeValue(value)}`)
  return parts.length > 0 ? parts.join(" ") : "(none)"
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return `string(${value.length})`
  if (typeof value === "number") return "number"
  if (typeof value === "boolean") return "boolean"
  if (Array.isArray(value)) return `array(${value.length})`
  if (value && typeof value === "object") return `object(${Object.keys(value).length})`
  return "null"
}

/** Append one audit row. Returns the stored row. */
export function recordMcpAudit(
  cwd: string,
  input: Omit<McpAuditRow, "id" | "at" | "server"> & { at?: number; server?: string },
): McpAuditRow {
  const row: McpAuditRow = {
    ...input,
    id: crypto.randomUUID(),
    at: input.at ?? Date.now(),
    server: input.server ?? "grist",
  }
  const file = mcpAuditPath(cwd)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(row) + "\n")
  return row
}

/** Recorded rows for one project, newest first. Malformed lines are skipped, never thrown. */
export function listMcpAudit(cwd: string, limit = 100): McpAuditRow[] {
  let text: string
  try {
    text = fs.readFileSync(mcpAuditPath(cwd), "utf8")
  } catch {
    return []
  }
  const rows: McpAuditRow[] = []
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as McpAuditRow
      if (parsed && typeof parsed.tool === "string" && typeof parsed.at === "number") rows.push(parsed)
    } catch {
      // A torn final line (crash mid-append) is skipped, like the gate log's reader.
    }
  }
  return rows.toReversed().slice(0, limit)
}
