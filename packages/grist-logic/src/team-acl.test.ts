import { describe, expect, test } from "bun:test"
import {
  getTeamContainerAcl,
  grantTeamContainerAcl,
  revokeTeamContainerAcl,
} from "./team-acl.js"

/**
 * The ACL client (S-FS4a) against a stubbed gateway: the wire shapes
 * it sends (public user IDs, never uids), the responses it returns,
 * and the gateway's refusals surfacing unaltered — an agent holding a
 * delegated key must see the account-auth reason, not a paraphrase.
 */

const config = { code: "invite-code", kind: "invite" as const, gatewayUrl: "https://gw.example" }

type Seen = { url: string; body: Record<string, unknown>; headers: Record<string, string> }

function stubFetch(response: { status: number; body: Record<string, unknown> }) {
  const seen: Seen[] = []
  const fetchFn = (async (url: string, init: { body?: string; headers?: Record<string, string> }) => {
    seen.push({
      url,
      body: JSON.parse(init.body ?? "{}") as Record<string, unknown>,
      headers: init.headers ?? {},
    })
    return new Response(JSON.stringify(response.body), { status: response.status })
  }) as unknown as typeof fetch
  return { seen, fetchFn }
}

describe("team container ACL client", () => {
  test("reads a container's ACL with the caller's effective access", async () => {
    const stub = stubFetch({
      status: 200,
      body: {
        container: "repo-x",
        containers: ["repo-x", "team:global"],
        grants: [{ user_id: "gu_b", access: "read", updated_by_user_id: "gu_a", updated_at: 7 }],
        your_access: "admin",
      },
    })
    const acl = await getTeamContainerAcl(config, "repo-x", { fetchFn: stub.fetchFn })
    expect(stub.seen[0]?.url).toBe("https://gw.example/v1/team-objects/acl")
    expect(stub.seen[0]?.body).toEqual({ container: "repo-x" })
    expect(stub.seen[0]?.headers["X-Grist-Invite"]).toBe("invite-code")
    expect(acl.grants[0]?.user_id).toBe("gu_b")
    expect(acl.your_access).toBe("admin")
    expect(acl.containers).toEqual(["repo-x", "team:global"])
  })

  test("grants and revokes by public user ID", async () => {
    const stub = stubFetch({
      status: 200,
      body: { container: "repo-x", grants: [], your_access: "admin" },
    })
    await grantTeamContainerAcl(
      config,
      { container: "repo-x", userId: "gu_b", access: "write" },
      { fetchFn: stub.fetchFn },
    )
    expect(stub.seen[0]?.url).toBe("https://gw.example/v1/team-objects/acl/grant")
    expect(stub.seen[0]?.body).toEqual({ container: "repo-x", user_id: "gu_b", access: "write" })

    await revokeTeamContainerAcl(config, { container: "repo-x", userId: "gu_b" }, { fetchFn: stub.fetchFn })
    expect(stub.seen[1]?.url).toBe("https://gw.example/v1/team-objects/acl/revoke")
    expect(stub.seen[1]?.body).toEqual({ container: "repo-x", user_id: "gu_b" })
  })

  test("a gateway refusal surfaces with its reason intact", async () => {
    const stub = stubFetch({
      status: 403,
      body: {
        error: "ACL changes require the account holder's own credential",
        reason: "acl_change_requires_account_auth",
      },
    })
    const attempt = grantTeamContainerAcl(
      config,
      { container: "repo-x", userId: "gu_b", access: "read" },
      { fetchFn: stub.fetchFn },
    )
    await expect(attempt).rejects.toThrow("acl_change_requires_account_auth")
  })
})
