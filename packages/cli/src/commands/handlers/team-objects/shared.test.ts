import { describe, expect, test } from "bun:test"
import {
  formatTeamContainerAcl,
  formatTeamContainerAclChange,
  formatTeamExportSummary,
  formatTeamObjectsStatus,
  teamContainerAclJson,
  teamExportSummaryJson,
  teamObjectsStatusJson,
  type TeamExportSummary,
} from "./shared"

function status(
  overrides?: Partial<Parameters<typeof formatTeamObjectsStatus>[0]>,
): Parameters<typeof formatTeamObjectsStatus>[0] {
  return {
    enabled: true,
    revoked: false,
    cursor: 4,
    materialized: [
      {
        kind: "skill",
        container: "repo-x",
        name: "deploy-check",
        id: "obj_1",
        seq: 2,
        hash: "abc123",
        path: ".grist/team/skill/deploy-check/SKILL.md",
        authorUserId: "gu_teammate1",
      },
    ],
    pendingCount: 1,
    pushedCount: 3,
    rejectedCount: 0,
    branchPins: {},
    teamRoot: "/repo/.grist/team",
    globalRoot: "/repo/.grist/team-global",
    ...overrides,
  }
}

describe("team-objects status rendering", () => {
  test("off state points at the shared opt-in command", () => {
    const text = formatTeamObjectsStatus(status({ enabled: false }), "/repo")
    expect(text).toContain("sync: off for /repo")
    expect(text).toContain("grist team-memory enable")
  })

  test("on state lists materialized objects, queue, and cursor without bodies", () => {
    const text = formatTeamObjectsStatus(status({ lastError: "network down" }), "/repo")
    expect(text).toContain("Materialized: 1 team object (cursor 4)")
    expect(text).toContain("skill deploy-check — .grist/team/skill/deploy-check/SKILL.md (by gu_teammate1)")
    expect(text).toContain("Queued to push: 1 · pushed: 3 · rejected: 0")
    expect(text).toContain("Last sync error: network down")
  })

  test("revoked state explains the pause", () => {
    const text = formatTeamObjectsStatus(status({ revoked: true }), "/repo")
    expect(text).toContain("Paused: the gateway reports no team")
  })

  test("json shape is stable and machine-readable", () => {
    const json = teamObjectsStatusJson(status({ lastPullAt: 1_700_000_000_000 }), "/repo")
    expect(json).toMatchObject({
      enabled: true,
      directory: "/repo",
      cursor: 4,
      pending_pushes: 1,
      pushed: 3,
      materialized: [{ kind: "skill", name: "deploy-check", id: "obj_1", author_user_id: "gu_teammate1" }],
      last_pull_at: "2023-11-14T22:13:20.000Z",
    })
  })
})

describe("team-objects acl rendering", () => {
  const grant = {
    user_id: "gu_b",
    access: "read" as const,
    updated_by_user_id: "gu_a",
    updated_at: 1_700_000_000_000,
  }

  test("no access list reads as the membership baseline", () => {
    const text = formatTeamContainerAcl({
      container: "repo-x",
      containers: ["repo-x"],
      grants: [],
      your_access: null,
    })
    expect(text).toContain("Container access for repo-x")
    expect(text).toContain("no access list (membership baseline)")
    expect(text).toContain("every team member can read and publish here")
  })

  test("grants render with the caller's own access and other containers", () => {
    const text = formatTeamContainerAcl({
      container: "repo-x",
      containers: ["repo-x", "team:global"],
      grants: [grant],
      your_access: "none",
    })
    expect(text).toContain("Your access: none")
    expect(text).toContain("gu_b  read  (set by gu_a, 2023-11-14T22:13:20.000Z)")
    expect(text).toContain("Other containers: team:global")
  })

  test("json shape carries levels verbatim", () => {
    const json = teamContainerAclJson({
      container: "repo-x",
      containers: ["repo-x"],
      grants: [grant],
      your_access: "admin",
    })
    expect(json).toEqual({
      container: "repo-x",
      containers: ["repo-x"],
      your_access: "admin",
      grants: [
        {
          user_id: "gu_b",
          access: "read",
          updated_by_user_id: "gu_a",
          updated_at: "2023-11-14T22:13:20.000Z",
        },
      ],
    })
  })

  test("a revoke that empties the list says the baseline is back", () => {
    const text = formatTeamContainerAclChange(
      { container: "repo-x", grants: [], your_access: "admin" },
      "Revoked gu_b's grant in container repo-x.",
    )
    expect(text).toContain("Revoked gu_b's grant in container repo-x.")
    expect(text).toContain("back to the membership baseline")
  })
})

function exportSummary(overrides?: Partial<TeamExportSummary>): TeamExportSummary {
  return {
    out: "/tmp/grist-export",
    files: 9,
    counts: {
      memory: { current: 3, history: 1 },
      objects: { current: { skill: 2 }, history: { skill: 1 } },
      audit: 42,
    },
    truncated: { memory: false, objects: {} },
    kind: undefined,
    ...overrides,
  }
}

describe("team-objects export summary rendering", () => {
  test("prints counts by kind, the audit size, and files written", () => {
    const text = formatTeamExportSummary(exportSummary())
    expect(text).toContain("Exported the team filesystem to /tmp/grist-export")
    expect(text).toContain("memory: 3 current · 1 history")
    expect(text).toContain("skill: 2 current · 1 history")
    expect(text).toContain("audit: 42 events (audit.jsonl)")
    expect(text).toContain("9 files written")
    expect(text).not.toContain("list cap")
  })

  test("flags truncation plainly when a list cap was hit", () => {
    const text = formatTeamExportSummary(exportSummary({ truncated: { memory: true, objects: { skill: true } } }))
    expect(text).toContain("memory, skill hit the gateway list cap")
  })

  test("kind-filtered summary omits the memory line for object kinds", () => {
    const text = formatTeamExportSummary(exportSummary({ kind: "skill" }))
    expect(text).not.toContain("memory:")
    expect(text).toContain("skill: 2 current · 1 history")
  })

  test("json shape carries counts and truncation", () => {
    const json = teamExportSummaryJson(exportSummary())
    expect(json).toMatchObject({
      out: "/tmp/grist-export",
      files: 9,
      kind_filter: null,
      counts: { memory: { current: 3, history: 1 }, audit: 42 },
      truncated: { memory: false, objects: {} },
    })
  })
})
