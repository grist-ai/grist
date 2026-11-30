import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { InviteConfig } from "./invite-config.js"
import { listMcpSkills, mcpSkillBodyHash, parseSkillResourceUri, readMcpSkill, skillResourceUri } from "./mcp-skills.js"
import { pullTeamObjects, TEAM_GLOBAL_CONTAINER, type TeamObjectDeps } from "./memory/team-objects.js"
import { loadTeamSyncState, saveTeamSyncState, setTeamMemoryEnabled } from "./memory/team-sync.js"

const CONFIG: InviteConfig = { code: "invite-code-1", gatewayUrl: "http://gateway.test", kind: "invite" }

function tempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grist-mcp-skills-"))
}

type ServedObject = Record<string, unknown>

function served(overrides?: Record<string, unknown>): ServedObject {
  return {
    id: "obj_1",
    kind: "skill",
    container: "repo-x",
    name: "deploy-check",
    body: "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nRun the smoke suite.",
    metadata: {},
    supersedes: null,
    author_user_id: "gu_teammate1",
    status: "active",
    seq: 1,
    is_head: true,
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_000_000,
    ...overrides,
  }
}

/**
 * In-memory stub of the gateway's team-object pull, shaped like the
 * real one: it serves only the heads the test arranges for this
 * caller (the real gateway filters by the S-FS4 visibility
 * predicate) and delivers tombstones at their seq, which is how the
 * gateway re-asserts a concealed object on a later pull.
 */
function stubGateway(options: { heads?: ServedObject[]; tombstones?: { id: string; seq: number }[] }) {
  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    if (url.endsWith("/v1/team-objects/pull")) {
      const sinceSeq = typeof body.since_seq === "number" ? body.since_seq : 0
      const containers = Array.isArray(body.containers) ? (body.containers as string[]) : undefined
      const objects = (options.heads ?? []).filter(
        (object) =>
          (object.seq as number) > sinceSeq && (!containers || containers.includes(object.container as string)),
      )
      const tombstones = (options.tombstones ?? []).filter((row) => row.seq > sinceSeq).map((row) => row.id)
      const nextSeq = Math.max(sinceSeq, ...(options.heads ?? []).map((o) => o.seq as number), ...(options.tombstones ?? []).map((t) => t.seq))
      return Response.json({ objects, tombstones, next_seq: nextSeq })
    }
    return new Response("not found", { status: 404 })
  }
  const deps: TeamObjectDeps = { fetch: fetchStub as typeof fetch, loadConfig: () => CONFIG, container: "repo-x" }
  return { deps }
}

describe("skills catalog (MCP gateway spec §4.2, S-MCPG1)", () => {
  test("list and read serve pulled skills at exactly the materialized versions", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const { deps } = stubGateway({
      heads: [
        served(),
        served({
          id: "obj_2",
          container: TEAM_GLOBAL_CONTAINER,
          name: "incident-notes",
          body: "---\nname: incident-notes\ndescription: How the team writes incident notes\n---\nFacts first.",
          seq: 2,
        }),
        served({ id: "obj_3", kind: "agent_definition", name: "reviewer", body: "You review diffs.", seq: 3 }),
      ],
    })
    await pullTeamObjects(cwd, deps)
    const state = await loadTeamSyncState(cwd)

    const list = await listMcpSkills(state, cwd)
    expect(list.map((skill) => skill.name)).toEqual(["deploy-check", "incident-notes"])
    expect(list[0]).toEqual({
      name: "deploy-check",
      description: "Pre-deploy verification",
      version: "obj_1",
      container: "repo-x",
      branch: null,
      uri: "grist://skills/repo-x/deploy-check",
    })
    expect(list[1]!.container).toBe(TEAM_GLOBAL_CONTAINER)
    expect(list[1]!.uri).toBe(skillResourceUri(TEAM_GLOBAL_CONTAINER, "incident-notes"))
    expect(parseSkillResourceUri(list[1]!.uri)).toEqual({ container: TEAM_GLOBAL_CONTAINER, name: "incident-notes" })

    const skill = await readMcpSkill(state, cwd, { container: "repo-x", name: "deploy-check" })
    expect(skill).toBeDefined()
    const entry = state.objects.manifest["skill:repo-x:deploy-check"]!
    const onDisk = fs.readFileSync(path.join(cwd, entry.path), "utf-8")
    // The MCP path and materialization serve the same bytes, the
    // same head id, and the journal's own hash.
    expect(skill!.body).toBe(onDisk)
    expect(skill!.version).toBe(entry.id)
    expect(skill!.files).toEqual([{ path: "SKILL.md", sha256: entry.hash, bytes: Buffer.byteLength(onDisk) }])
    expect(mcpSkillBodyHash(skill!.body)).toBe(entry.hash)

    expect(await readMcpSkill(state, cwd, { container: "repo-x", name: "reviewer" })).toBeUndefined()
    expect(await readMcpSkill(state, cwd, { container: "repo-x", name: "never-pulled" })).toBeUndefined()
  })

  test("version selection follows the repo's branch pin, and the label is exposed", async () => {
    const mainHead = served({ id: "obj_main", seq: 1 })
    const branchHead = served({
      id: "obj_draft",
      seq: 2,
      supersedes: "obj_main",
      body: "---\nname: deploy-check\ndescription: Pre-deploy verification (draft line)\n---\nRun the draft checks.",
      metadata: { branch: "draft" },
    })

    const pinnedRepo = tempRepo()
    await setTeamMemoryEnabled(pinnedRepo, true)
    const pinnedState = await loadTeamSyncState(pinnedRepo)
    pinnedState.objects.branchPins.skill = "draft"
    await saveTeamSyncState(pinnedRepo, pinnedState)
    await pullTeamObjects(pinnedRepo, stubGateway({ heads: [mainHead, branchHead] }).deps)
    const pinnedList = await listMcpSkills(await loadTeamSyncState(pinnedRepo), pinnedRepo)
    expect(pinnedList).toHaveLength(1)
    expect(pinnedList[0]!.version).toBe("obj_draft")
    expect(pinnedList[0]!.branch).toBe("draft")
    expect(pinnedList[0]!.description).toBe("Pre-deploy verification (draft line)")

    const plainRepo = tempRepo()
    await setTeamMemoryEnabled(plainRepo, true)
    await pullTeamObjects(plainRepo, stubGateway({ heads: [mainHead, branchHead] }).deps)
    const plainList = await listMcpSkills(await loadTeamSyncState(plainRepo), plainRepo)
    expect(plainList).toHaveLength(1)
    expect(plainList[0]!.version).toBe("obj_main")
    expect(plainList[0]!.branch).toBeNull()
  })

  test("a concealed skill leaves the listing when the gateway tombstones it (ACL narrowing)", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    // First pull: this caller may see the skill, so it materializes.
    await pullTeamObjects(cwd, stubGateway({ heads: [served()] }).deps)
    expect(await listMcpSkills(await loadTeamSyncState(cwd), cwd)).toHaveLength(1)

    // Access is revoked at the gateway: the next pull re-asserts the
    // object as a tombstone, the file and manifest entry go, and the
    // endpoint's listing and reads follow, with no leak of existence.
    await pullTeamObjects(cwd, stubGateway({ heads: [], tombstones: [{ id: "obj_1", seq: 2 }] }).deps)
    const state = await loadTeamSyncState(cwd)
    expect(await listMcpSkills(state, cwd)).toEqual([])
    expect(await readMcpSkill(state, cwd, { container: "repo-x", name: "deploy-check" })).toBeUndefined()
  })

  test("sync off or revoked serves nothing", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    await pullTeamObjects(cwd, stubGateway({ heads: [served()] }).deps)
    const state = await loadTeamSyncState(cwd)
    expect(await listMcpSkills(state, cwd)).toHaveLength(1)
    expect(await listMcpSkills({ ...state, enabled: false }, cwd)).toEqual([])
    expect(await listMcpSkills({ ...state, revoked: true }, cwd)).toEqual([])
  })
})
