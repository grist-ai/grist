import { gatewayAuthHeaders, type InviteConfig } from "./invite-config.js"
import { GatewayHttpError } from "./invite-client.js"

/**
 * The team MCP endpoint's token client (MCP/skills gateway spec
 * §4.4, S-MCPG4): the thin client the local spine and the CLI use
 * to mint, list and end run-scoped tokens at the GATEWAY, for runs
 * that will call the team endpoint from another machine. The local
 * token store (mcp-tokens.ts) serves runs on this machine; these
 * calls are the hosted seam, authenticated by the account's own
 * gateway credential (the invite config every gateway client in
 * this package already carries). The token value returns exactly
 * once, from mint; list returns scope and state, never a value.
 */

export type GatewayRunTokenWire = {
  id: string
  container: string
  conversation_id: string | null
  session_id: string | null
  actor: string | null
  tools: string[]
  minter_user_id: string | null
  created_at: number
  expires_at: number
  ended_at: number | null
  state: "live" | "expired" | "ended"
}

export type MintGatewayRunTokenResult = GatewayRunTokenWire & {
  /** The token value, shown exactly once, at mint. Only its hash is stored at the gateway. */
  token: string
}

export interface McpTeamClientDeps {
  fetchFn?: typeof fetch
}

type Invite = Pick<InviteConfig, "code" | "kind" | "gatewayUrl">

async function teamJson<T>(
  config: Invite,
  path: string,
  body: Record<string, unknown>,
  deps: McpTeamClientDeps,
): Promise<T> {
  const fetchFn = deps.fetchFn ?? fetch
  const response = await fetchFn(`${config.gatewayUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...gatewayAuthHeaders(config) },
    body: JSON.stringify(body),
  })
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    const reason = typeof payload.reason === "string" ? payload.reason : undefined
    const message = typeof payload.error === "string" ? payload.error : `Gateway request failed (${response.status})`
    throw new GatewayHttpError(response.status, reason ? `${message} (${reason})` : message)
  }
  return payload as T
}

/** Mint a run-scoped token at the team endpoint for a hosted run. */
export async function mintGatewayRunToken(
  config: Invite,
  input: {
    container: string
    conversationId?: string
    sessionId?: string
    actor?: string
    tools?: string[]
    ttlMs?: number
  },
  deps: McpTeamClientDeps = {},
): Promise<MintGatewayRunTokenResult> {
  return teamJson<MintGatewayRunTokenResult>(
    config,
    "/v1/mcp/tokens",
    {
      container: input.container,
      ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
      ...(input.sessionId ? { session_id: input.sessionId } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.tools ? { tools: input.tools } : {}),
      ...(input.ttlMs !== undefined ? { ttl_ms: input.ttlMs } : {}),
    },
    deps,
  )
}

/** The caller's team-endpoint run tokens (their own; owner/admins see the team's). */
export async function listGatewayRunTokens(
  config: Invite,
  deps: McpTeamClientDeps = {},
): Promise<GatewayRunTokenWire[]> {
  const result = await teamJson<{ tokens: GatewayRunTokenWire[] }>(config, "/v1/mcp/tokens/list", {}, deps)
  return result.tokens
}

/** End a team-endpoint run token: run end or revocation. It is dead from this moment, mid-session included. */
export async function endGatewayRunToken(
  config: Invite,
  id: string,
  deps: McpTeamClientDeps = {},
): Promise<{ ended: boolean; state: string }> {
  const result = await teamJson<{ ended: boolean; state: string }>(config, "/v1/mcp/tokens/end", { id }, deps)
  return { ended: result.ended, state: result.state }
}
