import path from "node:path"
import { hashTeamObjectContent, parseObjectFrontmatter } from "./memory/team-objects.js"
import type { TeamSyncState } from "./memory/team-sync.js"

/**
 * The skills catalog the local MCP endpoint serves (MCP/skills
 * gateway spec §4.2, S-MCPG1): the team skills in this repo's local
 * sync state, at exactly the versions materialization serves.
 *
 * The source of truth is the objects journal's manifest plus the
 * materialized files it indexes. The manifest only ever contains
 * heads the gateway's pull delivered to this user: pull filters by
 * the S-FS4 visibility predicate (`teamObjectVisibleTo`) and
 * re-asserts concealed objects as tombstones, which remove the file
 * and the manifest entry. Serving the manifest is therefore the
 * predicate applied, not a stub of it: a skill this user may not
 * pull is absent here, from the listing included, exactly as it is
 * absent from disk. The endpoint's caller identity is the local
 * user whose synced state this is (their machine, their
 * memberships); there is no second identity a loopback or stdio
 * caller could claim, and S-MCPG4's team endpoint is where remote
 * callers authenticate.
 *
 * Version selection needs no logic of its own: the manifest entry
 * IS the line materialization selected (the repo's per-kind branch
 * pin when one exists, otherwise the main line head), and its
 * `branch` field records which line that was, so a caller can see
 * the label of what it received and never silently gets a variant.
 */

export type McpSkillSummary = {
  name: string
  description: string
  /** Chain head object id: the version being served. */
  version: string
  container: string
  /** The line the served head belongs to; null is the main line. */
  branch: string | null
  uri: string
}

export type McpSkillFile = {
  /** Path of the file within the skill, as materialized. */
  path: string
  sha256: string
  bytes: number
}

export type McpSkill = McpSkillSummary & {
  body: string
  files: McpSkillFile[]
}

export type McpSkillDeps = {
  readFile?: (path: string) => Promise<string>
}

const defaultReadFile = async (file: string) => {
  const fsp = await import("node:fs/promises")
  return fsp.readFile(file, "utf-8")
}

/** Resource URI for one skill chain. Segments are URI-encoded: the
 * team-global container's name contains a colon. */
export function skillResourceUri(container: string, name: string): string {
  return `grist://skills/${encodeURIComponent(container)}/${encodeURIComponent(name)}`
}

export function parseSkillResourceUri(uri: string): { container: string; name: string } | undefined {
  const match = /^grist:\/\/skills\/([^/]+)\/([^/]+)$/.exec(uri)
  if (!match) return undefined
  try {
    return { container: decodeURIComponent(match[1]!), name: decodeURIComponent(match[2]!) }
  } catch {
    return undefined
  }
}

function skillEntries(state: TeamSyncState) {
  if (!state.enabled || state.revoked) return []
  return Object.values(state.objects.manifest)
    .filter((entry) => entry.kind === "skill")
    .toSorted(
      (a, b) => a.container.localeCompare(b.container) || a.name.localeCompare(b.name),
    )
}

/** The skills this local state serves, listing fields only. The
 * description comes from the materialized file's own frontmatter,
 * the same text the skill loader reads. */
export async function listMcpSkills(
  state: TeamSyncState,
  cwd: string,
  deps?: McpSkillDeps,
): Promise<McpSkillSummary[]> {
  const readFile = deps?.readFile ?? defaultReadFile
  const summaries: McpSkillSummary[] = []
  for (const entry of skillEntries(state)) {
    const content = await readFile(path.join(cwd, entry.path)).catch(() => undefined)
    if (content === undefined) continue
    summaries.push({
      name: entry.name,
      description: parseObjectFrontmatter(content).fields.description ?? "",
      version: entry.id,
      container: entry.container,
      branch: entry.branch ?? null,
      uri: skillResourceUri(entry.container, entry.name),
    })
  }
  return summaries
}

/** One skill in full: the materialized body verbatim (the same
 * bytes the file path serves) and its file manifest. Skills in this
 * filesystem are single-file objects, so the manifest names the one
 * SKILL.md, with the journal's own content hash. */
export async function readMcpSkill(
  state: TeamSyncState,
  cwd: string,
  ref: { container: string; name: string },
  deps?: McpSkillDeps,
): Promise<McpSkill | undefined> {
  const readFile = deps?.readFile ?? defaultReadFile
  const entry = skillEntries(state).find((e) => e.container === ref.container && e.name === ref.name)
  if (!entry) return undefined
  const body = await readFile(path.join(cwd, entry.path)).catch(() => undefined)
  if (body === undefined) return undefined
  return {
    name: entry.name,
    description: parseObjectFrontmatter(body).fields.description ?? "",
    version: entry.id,
    container: entry.container,
    branch: entry.branch ?? null,
    uri: skillResourceUri(entry.container, entry.name),
    body,
    files: [
      {
        path: path.basename(entry.path),
        sha256: entry.hash,
        bytes: Buffer.byteLength(body, "utf-8"),
      },
    ],
  }
}

/** The served body's hash, for callers proving the MCP path and the
 * materialized file carry the same version. */
export function mcpSkillBodyHash(body: string): string {
  return hashTeamObjectContent(body)
}
