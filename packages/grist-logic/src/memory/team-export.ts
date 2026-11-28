import { gatewayAuthHeaders, type InviteConfig } from "../invite-config.js"
import { GatewayHttpError } from "../invite-client.js"
import type { TeamObjectKind } from "./team-sync.js"

/**
 * AMR export (filesystem spec S-FS4c): a client-side, read-only,
 * deterministic rendering of the team's whole agent filesystem —
 * team memory, every object kind, their superseded history, and the
 * unified audit trail — as a plain Git-friendly tree:
 *
 *   README.md                       this format, in prose
 *   manifest.json                   format version, counts, the one
 *                                   volatile field (exported_at)
 *   memory/<id>.md                  one file per current memory entry:
 *                                   header lines (outcome, container,
 *                                   weight, created, author, …) then
 *                                   the content, AMR-style (§15)
 *   objects/<kind>/<container>/<name>.md
 *                                   one file per object head: header
 *                                   lines (id, kind, author, chain…)
 *                                   then the body verbatim
 *   history/memory/<id>.md          superseded or archived entries
 *   history/objects/<kind>/<container>/<name>/<seq>-<id>.md
 *                                   superseded or archived versions
 *   audit.jsonl                     the unified audit trail, one JSON
 *                                   object per line, ordered by id
 *
 * Determinism is the point: the same team state renders byte-identical
 * output (stable ordering everywhere, stable JSON serialization, no
 * timestamps in file bodies — record timestamps are data and stay;
 * only manifest.json carries the export time), so an export committed
 * to git diffs cleanly and a human reviews filesystem changes as a
 * diff. There is no importer and no write-back: the export is an
 * interchange and review artifact, never a sync channel.
 *
 * Data reach, stated plainly: object history comes from the list
 * endpoint, which returns every version but caps a call at 200 rows —
 * the client pages by kind (200 per kind) and flags a kind that hit
 * the cap as truncated in the manifest rather than pretending the
 * history is complete. Memory list likewise caps at 200 entries. The
 * audit trail pages by row id with no cap.
 */

export type TeamExportMemoryEntry = {
  id: string
  content: string
  container: string
  outcome: string
  weight: number
  createdAt: number
  sessionID?: string
  metadata: Record<string, string>
  author_user_id: string
  commit_sha: string | null
  code_refs: string[]
  status: string
  seq: number
  superseded_by: string | null
  updated_at: number
}

export type TeamExportObject = {
  id: string
  kind: TeamObjectKind
  container: string
  name: string
  body: string
  metadata: Record<string, unknown>
  author_user_id: string
  supersedes: string | null
  status: string
  seq: number
  is_head: boolean
  created_at: number
  updated_at: number
}

export type TeamExportAuditRow = {
  id: number
  kind: string
  actor_user_id: string | null
  action: string
  entry_id: string | null
  /** Facts-only JSON (or a plain string), never a body — as stored. */
  detail: string | null
  at: number
}

/** `--kind` filter: one object kind, or "memory" for entries only. */
export type TeamExportKindFilter = TeamObjectKind | "memory"

export type TeamExportTruncation = {
  memory: boolean
  objects: Partial<Record<TeamObjectKind, boolean>>
}

export type TeamExportInput = {
  memory: TeamExportMemoryEntry[]
  objects: TeamExportObject[]
  audit: TeamExportAuditRow[]
  kind?: TeamExportKindFilter
  truncated?: TeamExportTruncation
}

export type TeamExportCounts = {
  memory: { current: number; history: number }
  objects: { current: Partial<Record<TeamObjectKind, number>>; history: Partial<Record<TeamObjectKind, number>> }
  audit: number
}

export type TeamExportFile = { path: string; text: string }

export const TEAM_EXPORT_FORMAT = "grist-team-export"
export const TEAM_EXPORT_VERSION = 1

const OBJECT_KINDS: readonly TeamObjectKind[] = ["skill", "agent_definition", "artifact", "listener", "workflow"]
const LIST_PAGE = 200
const AUDIT_PAGE = 1000

/** JSON with object keys sorted at every depth — byte-stable output. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`
}

function stablePretty(value: unknown): string {
  return `${JSON.stringify(JSON.parse(stableStringify(value)), null, 2)}\n`
}

/** One path segment: containers are directory-ish names, not slugs. */
function segment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^\.+/, "")
  return cleaned.length > 0 ? cleaned : "unnamed"
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function withTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function renderMemoryEntry(entry: TeamExportMemoryEntry): string {
  const header = [
    `id: ${entry.id}`,
    `outcome: ${entry.outcome}`,
    `container: ${entry.container}`,
    `weight: ${entry.weight}`,
    `created: ${iso(entry.createdAt)}`,
    `author: ${entry.author_user_id}`,
    `status: ${entry.status}`,
    `seq: ${entry.seq}`,
    `updated: ${iso(entry.updated_at)}`,
    ...(entry.sessionID ? [`session: ${entry.sessionID}`] : []),
    ...(entry.commit_sha ? [`commit: ${entry.commit_sha}`] : []),
    ...(entry.superseded_by ? [`superseded-by: ${entry.superseded_by}`] : []),
    ...(entry.code_refs.length > 0 ? [`code-refs: ${[...entry.code_refs].sort(compareText).join(", ")}`] : []),
    ...Object.keys(entry.metadata)
      .sort(compareText)
      .map((key) => `meta.${key}: ${entry.metadata[key]}`),
  ]
  return `${header.join("\n")}\n\n${withTrailingNewline(entry.content)}`
}

function renderObject(object: TeamExportObject): string {
  const header = [
    `id: ${object.id}`,
    `kind: ${object.kind}`,
    `container: ${object.container}`,
    `name: ${object.name}`,
    `author: ${object.author_user_id}`,
    `status: ${object.status}`,
    `seq: ${object.seq}`,
    `created: ${iso(object.created_at)}`,
    `updated: ${iso(object.updated_at)}`,
    ...(object.supersedes ? [`supersedes: ${object.supersedes}`] : []),
    ...Object.keys(object.metadata)
      .sort(compareText)
      .map((key) => `meta.${key}: ${stableStringify(object.metadata[key])}`),
  ]
  return `${header.join("\n")}\n\n${withTrailingNewline(object.body)}`
}

function renderAuditLine(row: TeamExportAuditRow): string {
  let detail: unknown = row.detail
  if (typeof row.detail === "string") {
    try {
      detail = JSON.parse(row.detail)
    } catch {
      detail = row.detail
    }
  }
  return stableStringify({
    id: row.id,
    at: iso(row.at),
    kind: row.kind,
    actor: row.actor_user_id,
    action: row.action,
    entry_id: row.entry_id,
    detail,
  })
}

const README = `# Grist team export

A read-only snapshot of one Grist team's agent filesystem, rendered
for review in git. There is no importer: this tree is an interchange
and audit artifact, never a sync channel. Push changes through Grist
itself.

## Layout

- \`memory/<id>.md\` — one file per current team memory entry: header
  lines (outcome, container, weight, created, author, status, chain
  fields, \`meta.*\`), a blank line, then the entry content.
- \`objects/<kind>/<container>/<name>.md\` — one file per object head
  (kinds: skill, agent_definition, artifact, listener, workflow):
  header lines (id, kind, author, status, seq, \`meta.*\`), a blank
  line, then the object body verbatim.
- \`history/\` — the same layouts for superseded and archived
  versions, so a chain's full life is reviewable. Object history
  files are named \`<seq>-<id>.md\` under their chain's path.
- \`audit.jsonl\` — the team's unified audit trail, one JSON object
  per line ordered by id: memory, object, listener, workflow and
  inbox events with actor (public user id, or a system label),
  action, target id, and a facts-only detail. No bodies, ever.
- \`manifest.json\` — format name and version, per-kind counts,
  truncation flags, and \`exported_at\`. It is the only file whose
  contents change between exports of an unchanged team.

## Determinism

Same team state, byte-identical tree (manifest aside): stable
ordering, stable JSON serialization, no timestamps in file bodies —
record timestamps are data and stay. Commit the export and the next
one diffs as exactly what changed on the team.

## Truncation

The gateway's list endpoints cap a call at 200 rows. The export
pages objects by kind (200 per kind) and memory in one call; a kind
that hit the cap is flagged under \`truncated\` in the manifest —
its history beyond the cap is not in this tree. The audit trail
pages by row id and is never truncated.
`

export function renderTeamExport(input: TeamExportInput, opts: { exportedAt: number }): {
  files: TeamExportFile[]
  counts: TeamExportCounts
} {
  const kindFilter = input.kind
  const files: TeamExportFile[] = []
  const counts: TeamExportCounts = {
    memory: { current: 0, history: 0 },
    objects: { current: {}, history: {} },
    audit: 0,
  }

  const memory = kindFilter && kindFilter !== "memory" ? [] : [...input.memory]
  memory.sort((a, b) => compareText(a.id, b.id))
  for (const entry of memory) {
    const historical = entry.status !== "active" || entry.superseded_by !== null
    const path = historical ? `history/memory/${segment(entry.id)}.md` : `memory/${segment(entry.id)}.md`
    files.push({ path, text: renderMemoryEntry(entry) })
    if (historical) counts.memory.history += 1
    else counts.memory.current += 1
  }

  const objects = [...input.objects].filter((object) => !kindFilter || kindFilter === "memory" || object.kind === kindFilter)
  objects.sort(
    (a, b) =>
      compareText(a.kind, b.kind) ||
      compareText(a.container, b.container) ||
      compareText(a.name, b.name) ||
      a.seq - b.seq ||
      compareText(a.id, b.id),
  )
  for (const object of objects) {
    const current = object.is_head && object.status === "active"
    const base = `objects/${object.kind}/${segment(object.container)}/${segment(object.name)}`
    const path = current ? `${base}.md` : `history/${base}/${object.seq}-${segment(object.id)}.md`
    files.push({ path, text: renderObject(object) })
    const bucket = current ? counts.objects.current : counts.objects.history
    bucket[object.kind] = (bucket[object.kind] ?? 0) + 1
  }

  const audit = [...input.audit]
    .filter((row) => !kindFilter || row.kind === kindFilter)
    .sort((a, b) => a.id - b.id)
  counts.audit = audit.length
  files.push({ path: "audit.jsonl", text: audit.length > 0 ? `${audit.map(renderAuditLine).join("\n")}\n` : "" })

  const truncated: TeamExportTruncation = input.truncated ?? { memory: false, objects: {} }
  const manifest = {
    format: TEAM_EXPORT_FORMAT,
    version: TEAM_EXPORT_VERSION,
    exported_at: iso(opts.exportedAt),
    kind_filter: kindFilter ?? null,
    counts: {
      memory: counts.memory,
      objects: counts.objects,
      audit: counts.audit,
    },
    truncated: {
      memory: truncated.memory,
      objects: Object.fromEntries(
        OBJECT_KINDS.filter((kind) => truncated.objects[kind]).map((kind) => [kind, true]),
      ),
    },
  }
  files.push({ path: "manifest.json", text: stablePretty(manifest) })
  files.push({ path: "README.md", text: README })

  files.sort((a, b) => compareText(a.path, b.path))
  return { files, counts }
}

// ---------------------------------------------------------------------------
// Client: pull the export inputs from the gateway's read endpoints.

export interface TeamExportClientDeps {
  fetchFn?: typeof fetch
}

type Invite = Pick<InviteConfig, "code" | "kind" | "gatewayUrl">

async function exportJson<T>(
  config: Invite,
  path: string,
  body: Record<string, unknown>,
  deps: TeamExportClientDeps,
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
  if (payload.revoked === true) {
    throw new GatewayHttpError(409, "not in a team — create or join one first")
  }
  return payload as T
}

/**
 * Fetch everything an export renders: memory entries (one list call),
 * object versions per kind (one list call per kind — the endpoint's
 * 200-row cap applies per call, so kind paging is the ceiling), and
 * the full audit trail (paged by row id). Read-only throughout.
 */
export async function fetchTeamExport(
  config: Invite,
  input: { kind?: TeamExportKindFilter } = {},
  deps: TeamExportClientDeps = {},
): Promise<TeamExportInput> {
  const kind = input.kind
  const truncated: TeamExportTruncation = { memory: false, objects: {} }

  let memory: TeamExportMemoryEntry[] = []
  if (!kind || kind === "memory") {
    const result = await exportJson<{ entries: TeamExportMemoryEntry[] }>(
      config,
      "/v1/team-memory/list",
      { limit: LIST_PAGE },
      deps,
    )
    memory = result.entries
    truncated.memory = memory.length >= LIST_PAGE
  }

  const objects: TeamExportObject[] = []
  const kinds = kind && kind !== "memory" ? [kind] : OBJECT_KINDS
  for (const objectKind of kinds) {
    const result = await exportJson<{ objects: TeamExportObject[] }>(
      config,
      "/v1/team-objects/list",
      { kind: objectKind, limit: LIST_PAGE },
      deps,
    )
    objects.push(...result.objects)
    if (result.objects.length >= LIST_PAGE) truncated.objects[objectKind] = true
  }

  const audit: TeamExportAuditRow[] = []
  let sinceId = 0
  for (;;) {
    const page = await exportJson<{ rows: TeamExportAuditRow[]; next_id: number }>(
      config,
      "/v1/team-objects/audit",
      { since_id: sinceId, limit: AUDIT_PAGE },
      deps,
    )
    audit.push(...page.rows)
    if (page.rows.length < AUDIT_PAGE) break
    sinceId = page.next_id
  }

  return { memory, objects, audit, ...(kind ? { kind } : {}), truncated }
}
