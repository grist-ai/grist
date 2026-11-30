import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { snapshotGitState, type GitFileState } from "./handoff.js"
import { hashMcpArgs, recordMcpAudit, summarizeMcpArgs } from "./mcp-audit.js"

/**
 * Run-scoped tokens for the local MCP endpoint (MCP/skills gateway
 * spec §4.4, S-MCPG2).
 *
 * An MCP connection from an agent run must not carry a person's
 * standing credentials. When Grist starts or brokers a run it mints
 * one of these instead: a bearer token scoped to one container, one
 * conversation and one run where applicable, and the gateway tool
 * set (the read-only tools plus `outcome_propose` and `inbox_park`),
 * expiring at run end or after a short TTL, whichever comes first.
 * A leaked token is a short-lived, read-mostly capability for one
 * container, not a team key.
 *
 * Storage follows the repo's credential patterns: the token value
 * itself is shown exactly once, at mint; what rests on disk in
 * `.grist/mcp-tokens.json` (owner-only permissions) is its sha256
 * hash, its scope, its expiry, and the git snapshot taken at mint
 * time, which is the baseline `outcome_propose` later grades the
 * run's changes against. Minting and ending are written to the MCP
 * audit trail against the run (§6), so the trail shows which token
 * a run held and when it died.
 *
 * The no-token local case: a caller with no token is the machine
 * owner's own session (a stdio process they spawned, a loopback
 * client on their machine). It sees this repo's synced view, the
 * same view S-MCPG1 established, and a token can only ever narrow
 * that view, never widen it: scope enforcement rejects or empties
 * anything outside the token's container, conversation, run and
 * tool set. There is no credential a local caller could present to
 * see more than the owner's own state.
 */

/** The gateway tool set a run token may carry (spec §4.3): read-only tools plus the two proposal tools. */
export const MCP_TOOL_NAMES = [
  "memory_recall",
  "failed_approaches",
  "code_map_get",
  "filesystem_read",
  "outcome_propose",
  "inbox_park",
] as const
export type McpToolName = (typeof MCP_TOOL_NAMES)[number]

/** Default token lifetime: a run's working window, not a credential's. Run end closes it sooner. */
export const RUN_TOKEN_DEFAULT_TTL_MS = 60 * 60 * 1000

const TOKEN_PATTERN = /^grist_rt_[0-9a-f]{64}$/

export type McpTokenScope = {
  /** The one container the token may read and propose into. */
  container: string
  /** The one conversation the token belongs to, where the run has one. */
  conversationID?: string
  /** The run (session) the token was minted for, where the broker knows it. */
  sessionID?: string
  /** The actor the token is attributed to in audit and grading, where known. */
  actor?: string
  /** The tools the token may call: a subset of MCP_TOOL_NAMES. */
  tools: string[]
}

export type McpRunTokenRecord = {
  id: string
  /** sha256 hex of the full token string. The token itself is never stored. */
  hash: string
  scope: McpTokenScope
  createdAt: number
  expiresAt: number
  /** Set when the run ended or the token was revoked: the token is dead from this moment. */
  endedAt?: number
  /** Git state at mint time: the baseline `outcome_propose` grades against. */
  before: GitFileState
}

export type McpCaller =
  | { kind: "local" }
  | { kind: "token"; tokenId: string; scope: McpTokenScope }
  | { kind: "refused"; reason: string }

type TokensShape = { tokens: McpRunTokenRecord[] }

export function mcpTokensPath(cwd: string): string {
  return process.env.GRIST_MCP_TOKENS_PATH ?? path.join(cwd, ".grist", "mcp-tokens.json")
}

function load(cwd: string): TokensShape {
  try {
    const parsed = JSON.parse(fs.readFileSync(mcpTokensPath(cwd), "utf8")) as Partial<TokensShape>
    return { tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [] }
  } catch {
    return { tokens: [] }
  }
}

function save(cwd: string, shape: TokensShape): void {
  const file = mcpTokensPath(cwd)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(shape, null, 2) + "\n")
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // non-POSIX filesystems: best effort
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

/**
 * Mint a run-scoped token. The plaintext is returned exactly once,
 * here; only its hash is stored. The mint is written to the audit
 * trail against the run, and the git snapshot taken now becomes the
 * baseline an `outcome_propose` from this token is graded against.
 */
export function mintRunToken(
  cwd: string,
  input: {
    scope: Omit<McpTokenScope, "tools"> & { tools?: string[] }
    ttlMs?: number
    now?: number
    /** Git baseline override (tests, or a broker that snapshotted at its own run start). */
    before?: GitFileState
  },
): { token: string; record: McpRunTokenRecord } {
  const now = input.now ?? Date.now()
  const token = `grist_rt_${randomBytes(32).toString("hex")}`
  const record: McpRunTokenRecord = {
    id: crypto.randomUUID(),
    hash: hashToken(token),
    scope: {
      container: input.scope.container,
      ...(input.scope.conversationID ? { conversationID: input.scope.conversationID } : {}),
      ...(input.scope.sessionID ? { sessionID: input.scope.sessionID } : {}),
      ...(input.scope.actor ? { actor: input.scope.actor } : {}),
      tools: input.scope.tools ?? [...MCP_TOOL_NAMES],
    },
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? RUN_TOKEN_DEFAULT_TTL_MS),
    before: input.before ?? snapshotGitState(cwd),
  }
  const shape = load(cwd)
  shape.tokens.push(record)
  save(cwd, shape)
  recordMcpAudit(cwd, {
    caller: "local",
    token_id: record.id,
    ...(record.scope.actor ? { actor: record.scope.actor } : {}),
    ...(record.scope.sessionID ? { run_id: record.scope.sessionID } : {}),
    ...(record.scope.conversationID ? { conversation_id: record.scope.conversationID } : {}),
    container: record.scope.container,
    tool: "token.mint",
    effects_class: "write_local",
    args_hash: hashMcpArgs({ scope: record.scope, expiresAt: record.expiresAt }),
    args_summary: summarizeMcpArgs({ container: record.scope.container, tools: record.scope.tools.join(",") }),
    status: "ok",
    duration_ms: 0,
    at: now,
  })
  return { token, record }
}

/** All token records for this repo, oldest first. Records carry hashes, never token values. */
export function listRunTokens(cwd: string): McpRunTokenRecord[] {
  return load(cwd).tokens
}

/** One record by id, or undefined. */
export function runTokenById(cwd: string, id: string): McpRunTokenRecord | undefined {
  return load(cwd).tokens.find((record) => record.id === id)
}

/** A record's liveness at a moment: live, or the reason it is dead. */
export function runTokenState(record: McpRunTokenRecord, now = Date.now()): "live" | "expired" | "ended" {
  if (record.endedAt !== undefined) return "ended"
  if (now >= record.expiresAt) return "expired"
  return "live"
}

/**
 * Verify a presented token against the store. Returns the live
 * record, or the reason the token is refused: malformed, unknown,
 * expired, or ended. Verification is by hash; the presented value
 * is never stored or logged.
 */
export function verifyRunToken(
  cwd: string,
  presented: string,
  now = Date.now(),
): { record: McpRunTokenRecord } | { reason: string } {
  if (!TOKEN_PATTERN.test(presented)) return { reason: "malformed run token" }
  const hash = hashToken(presented)
  const record = load(cwd).tokens.find((candidate) => {
    const a = Buffer.from(candidate.hash)
    const b = Buffer.from(hash)
    return a.length === b.length && timingSafeEqual(a, b)
  })
  if (!record) return { reason: "unknown run token" }
  const state = runTokenState(record, now)
  if (state === "expired") return { reason: "run token expired" }
  if (state === "ended") return { reason: "run token ended with its run" }
  return { record }
}

/** The MCP caller a presented token authenticates as: a scoped token caller, or a refusal with its reason. */
export function callerForToken(cwd: string, presented: string, now = Date.now()): McpCaller {
  const verified = verifyRunToken(cwd, presented, now)
  if ("reason" in verified) return { kind: "refused", reason: verified.reason }
  return { kind: "token", tokenId: verified.record.id, scope: verified.record.scope }
}

/**
 * End a token: run end or revocation. The token is dead from this
 * moment even inside its TTL. Returns false when no live token has
 * the id. The end is written to the audit trail against the run.
 */
export function endRunToken(cwd: string, id: string, now = Date.now()): boolean {
  const shape = load(cwd)
  const record = shape.tokens.find((candidate) => candidate.id === id)
  if (!record || record.endedAt !== undefined) return false
  record.endedAt = now
  save(cwd, shape)
  recordMcpAudit(cwd, {
    caller: "local",
    token_id: record.id,
    ...(record.scope.actor ? { actor: record.scope.actor } : {}),
    ...(record.scope.sessionID ? { run_id: record.scope.sessionID } : {}),
    ...(record.scope.conversationID ? { conversation_id: record.scope.conversationID } : {}),
    container: record.scope.container,
    tool: "token.end",
    effects_class: "write_local",
    args_hash: hashMcpArgs({ token_id: id }),
    args_summary: `token_id:string(${id.length})`,
    status: "ok",
    duration_ms: 0,
    at: now,
  })
  return true
}
