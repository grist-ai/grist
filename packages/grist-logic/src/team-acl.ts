import { gatewayAuthHeaders, type InviteConfig } from "./invite-config.js"
import { GatewayHttpError } from "./invite-client.js"

/**
 * The per-container ACL client (S-FS4a, S-FS4 spec §2): read a
 * container's grants, grant or change a member's access, revoke it.
 * The gateway owns the semantics — ACLs narrow membership, the owner
 * is always admin, changes are account-holder-only there (a delegated
 * API key is refused with `acl_change_requires_account_auth`, which
 * surfaces here as the thrown error, unaltered). Members are named by
 * public user ID, exactly as on every other team surface.
 */

export const TEAM_CONTAINER_ACCESS_LEVELS = ["read", "write", "admin"] as const
export type TeamContainerAccess = (typeof TEAM_CONTAINER_ACCESS_LEVELS)[number]

/** Effective access as the gateway reports it: a level, `"none"` when
 * an ACL exists and the caller holds no grant, or null when the
 * container carries no ACL (the membership baseline). */
export type TeamContainerEffectiveAccess = TeamContainerAccess | "none" | null

export interface TeamContainerAclGrantWire {
  user_id: string | null
  access: TeamContainerAccess
  updated_by_user_id: string | null
  updated_at: number
}

export interface TeamContainerAclWire {
  container: string
  containers: string[]
  grants: TeamContainerAclGrantWire[]
  your_access: TeamContainerEffectiveAccess
}

/** What a grant/revoke returns: the container's grants after the
 * change (the read surface above carries the container list too). */
export interface TeamContainerAclChangeWire {
  container: string
  grants: TeamContainerAclGrantWire[]
  your_access: TeamContainerEffectiveAccess
}

export interface TeamAclClientDeps {
  fetchFn?: typeof fetch
}

type Invite = Pick<InviteConfig, "code" | "kind" | "gatewayUrl">

async function aclJson<T>(
  config: Invite,
  path: string,
  body: Record<string, unknown>,
  deps: TeamAclClientDeps,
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

/** Read one container's ACL, the team's container list, and the
 * caller's own effective access to the container. Any member may read. */
export async function getTeamContainerAcl(
  config: Invite,
  container: string,
  deps: TeamAclClientDeps = {},
): Promise<TeamContainerAclWire> {
  return aclJson(config, "/v1/team-objects/acl", { container }, deps)
}

/** Grant (or change) a member's access to a container. */
export async function grantTeamContainerAcl(
  config: Invite,
  input: { container: string; userId: string; access: TeamContainerAccess },
  deps: TeamAclClientDeps = {},
): Promise<TeamContainerAclChangeWire> {
  return aclJson(
    config,
    "/v1/team-objects/acl/grant",
    { container: input.container, user_id: input.userId, access: input.access },
    deps,
  )
}

/** Revoke a member's grant in a container. Revoking the last grant
 * dissolves the ACL: the container returns to the membership baseline. */
export async function revokeTeamContainerAcl(
  config: Invite,
  input: { container: string; userId: string },
  deps: TeamAclClientDeps = {},
): Promise<TeamContainerAclChangeWire> {
  return aclJson(
    config,
    "/v1/team-objects/acl/revoke",
    { container: input.container, user_id: input.userId },
    deps,
  )
}
