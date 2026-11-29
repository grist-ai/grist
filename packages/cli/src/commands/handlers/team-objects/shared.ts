import type {
  TeamContainerAclChangeWire,
  TeamContainerAclWire,
  TeamExportCounts,
  TeamExportKindFilter,
  TeamExportTruncation,
  TeamObjectStatus,
} from "@grist-ai/logic"

/**
 * Pure rendering of `grist team-objects status` — the per-repo object
 * journal (opt-in, materialized mirror manifest, queued publishes,
 * objects cursor). Never includes object bodies or any credential.
 */
export function formatTeamObjectsStatus(status: TeamObjectStatus, cwd: string): string {
  if (!status.enabled) {
    return [
      `Team object sync: off for ${cwd}`,
      "  Objects ride the team sync opt-in — enable with: grist team-memory enable",
    ].join("\n")
  }
  const lines = [
    `Team object sync: on for ${cwd}`,
    `  Materialized: ${status.materialized.length} team ${status.materialized.length === 1 ? "object" : "objects"} (cursor ${status.cursor})`,
    ...status.materialized.map(
      (entry) => `    ${entry.kind} ${entry.name} — ${entry.path} (by ${entry.authorUserId})`,
    ),
    `  Queued to push: ${status.pendingCount} · pushed: ${status.pushedCount} · rejected: ${status.rejectedCount}`,
  ]
  if (status.lastPushAt) lines.push(`  Last push: ${new Date(status.lastPushAt).toISOString()}`)
  if (status.lastPullAt) lines.push(`  Last pull: ${new Date(status.lastPullAt).toISOString()}`)
  if (status.revoked) {
    lines.push("  Paused: the gateway reports no team for this account — rejoin a team, then run: grist team-memory enable")
  }
  if (status.lastError) lines.push(`  Last sync error: ${status.lastError}`)
  lines.push(`  Files: ${status.teamRoot} · ${status.globalRoot}`)
  return lines.join("\n")
}

export type TeamExportSummary = {
  out: string
  files: number
  counts: TeamExportCounts
  truncated: TeamExportTruncation
  kind: TeamExportKindFilter | undefined
}

/**
 * Pure rendering of `grist team-objects export`'s closing summary —
 * counts by kind, the audit size, and any truncation the gateway's
 * list caps forced (also flagged in the export's manifest.json).
 */
export function formatTeamExportSummary(summary: TeamExportSummary): string {
  const lines = [`Exported the team filesystem to ${summary.out}`]
  const { counts } = summary
  if (!summary.kind || summary.kind === "memory") {
    lines.push(`  memory: ${counts.memory.current} current · ${counts.memory.history} history`)
  }
  const objectKinds = new Set([...Object.keys(counts.objects.current), ...Object.keys(counts.objects.history)])
  for (const kind of [...objectKinds].sort()) {
    const current = counts.objects.current[kind as keyof typeof counts.objects.current] ?? 0
    const history = counts.objects.history[kind as keyof typeof counts.objects.history] ?? 0
    lines.push(`  ${kind}: ${current} current · ${history} history`)
  }
  lines.push(`  audit: ${counts.audit} ${counts.audit === 1 ? "event" : "events"} (audit.jsonl)`)
  lines.push(`  ${summary.files} files written`)
  const truncatedKinds = Object.entries(summary.truncated.objects)
    .filter(([, hit]) => hit)
    .map(([kind]) => kind)
  if (summary.truncated.memory) truncatedKinds.unshift("memory")
  if (truncatedKinds.length > 0) {
    lines.push(`  Note: ${truncatedKinds.join(", ")} hit the gateway list cap — history may be incomplete (see manifest.json)`)
  }
  return lines.join("\n")
}

function accessLine(access: TeamContainerAclWire["your_access"]): string {
  if (access === null) return "  Your access: full — this container has no access list (membership baseline)"
  if (access === "none") return "  Your access: none — this container's access list does not include you"
  return `  Your access: ${access}`
}

function grantLines(acl: Pick<TeamContainerAclWire, "grants">): string[] {
  if (acl.grants.length === 0) {
    return ["  No access list — every team member can read and publish here."]
  }
  return [
    "  Grants:",
    ...acl.grants.map(
      (grant) =>
        `    ${grant.user_id ?? "—"}  ${grant.access}  (set by ${grant.updated_by_user_id ?? "—"}, ${new Date(grant.updated_at).toISOString()})`,
    ),
  ]
}

/**
 * Pure rendering of `grist team-objects acl list` — a container's
 * grants, the caller's own effective access, and the team's other
 * containers. Public user IDs only; never a credential.
 */
export function formatTeamContainerAcl(acl: TeamContainerAclWire): string {
  const lines = [`Container access for ${acl.container}`, accessLine(acl.your_access), ...grantLines(acl)]
  const others = acl.containers.filter((container) => container !== acl.container)
  if (others.length > 0) lines.push(`  Other containers: ${others.join(", ")}`)
  return lines.join("\n")
}

export function teamContainerAclJson(acl: TeamContainerAclWire) {
  return {
    container: acl.container,
    containers: acl.containers,
    your_access: acl.your_access,
    grants: acl.grants.map((grant) => ({
      user_id: grant.user_id,
      access: grant.access,
      updated_by_user_id: grant.updated_by_user_id,
      updated_at: new Date(grant.updated_at).toISOString(),
    })),
  }
}

/** Rendering of a grant/revoke result: what changed, and the grants
 * that stand afterwards — including the baseline note when a revoke
 * dissolved the list. */
export function formatTeamContainerAclChange(
  change: TeamContainerAclChangeWire,
  headline: string,
): string {
  const lines = [headline, ...grantLines(change)]
  if (change.grants.length === 0) {
    lines.push("  That was the last grant — the container is back to the membership baseline.")
  }
  return lines.join("\n")
}

export function teamContainerAclChangeJson(change: TeamContainerAclChangeWire) {
  return {
    container: change.container,
    your_access: change.your_access,
    grants: change.grants.map((grant) => ({
      user_id: grant.user_id,
      access: grant.access,
      updated_by_user_id: grant.updated_by_user_id,
      updated_at: new Date(grant.updated_at).toISOString(),
    })),
  }
}

export function teamExportSummaryJson(summary: TeamExportSummary) {
  return {
    out: summary.out,
    files: summary.files,
    kind_filter: summary.kind ?? null,
    counts: {
      memory: summary.counts.memory,
      objects: summary.counts.objects,
      audit: summary.counts.audit,
    },
    truncated: summary.truncated,
  }
}

export function teamObjectsStatusJson(status: TeamObjectStatus, cwd: string) {
  return {
    enabled: status.enabled,
    revoked: status.revoked,
    directory: cwd,
    cursor: status.cursor,
    materialized: status.materialized.map((entry) => ({
      kind: entry.kind,
      container: entry.container,
      name: entry.name,
      id: entry.id,
      path: entry.path,
      author_user_id: entry.authorUserId,
    })),
    pending_pushes: status.pendingCount,
    pushed: status.pushedCount,
    rejected: status.rejectedCount,
    ...(status.lastPushAt ? { last_push_at: new Date(status.lastPushAt).toISOString() } : {}),
    ...(status.lastPullAt ? { last_pull_at: new Date(status.lastPullAt).toISOString() } : {}),
    ...(status.lastError ? { last_error: status.lastError } : {}),
    team_root: status.teamRoot,
    global_root: status.globalRoot,
  }
}
