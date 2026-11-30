import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { InviteConfig } from "../invite-config.js"
import {
  buildActorPolicyObject,
  buildAgentDefinitionObject,
  buildArtifactObject,
  buildBotObject,
  buildCodeMapObject,
  buildListenerObject,
  buildSkillObject,
  buildWorkflowObject,
  codeMapSnapshotStale,
  flushTeamObjectPushes,
  hashTeamObjectContent,
  publishLocalCodeMap,
  publishTeamObject,
  pullTeamObjects,
  queueTeamObjectPush,
  renderAgentDefinitionFile,
  renderSkillFile,
  renderTeamObjectFile,
  syncTeamObjects,
  TEAM_GLOBAL_CONTAINER,
  teamObjectChainKey,
  teamObjectPath,
  validateTeamObject,
  type TeamObjectDeps,
} from "./team-objects.js"
import {
  loadTeamSyncState,
  saveTeamSyncState,
  setTeamMemoryEnabled,
  teamSyncPath,
  type TeamObjectWire,
} from "./team-sync.js"

const CONFIG: InviteConfig = { code: "invite-code-1", gatewayUrl: "http://gateway.test", kind: "invite" }

function tempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grist-team-objects-"))
}

function skill(overrides?: Partial<TeamObjectWire>): TeamObjectWire {
  return {
    id: "obj_1",
    kind: "skill",
    container: "repo-x",
    name: "deploy-check",
    body: "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nRun the smoke suite.",
    metadata: {},
    supersedes: null,
    ...overrides,
  }
}

function agentDef(overrides?: Partial<TeamObjectWire>): TeamObjectWire {
  return {
    id: "def_1",
    kind: "agent_definition",
    container: "repo-x",
    name: "reviewer",
    body: "You review diffs for correctness.",
    metadata: { tools: ["read", "grep"], rung_ceiling: "medium" },
    supersedes: null,
    ...overrides,
  }
}

type PushRow = { id: string | null; result: string; reason?: string }
type ServedObject = Record<string, unknown>

/**
 * In-memory stub of the gateway's team-object endpoints (filesystem
 * spec v1 §6 wire shapes, as shipped in S-FS1). Pull serves the
 * test-arranged heads/tombstones; push records every call so gating
 * and supersedes wiring can be asserted exactly.
 */
function stubGateway(options?: {
  onPush?: (objects: TeamObjectWire[]) => PushRow[]
  heads?: ServedObject[]
  tombstones?: { id: string; seq: number }[]
  nextSeq?: number
  revoked?: boolean
  failPush?: boolean
  failPull?: boolean
  pushStatus?: number
}) {
  const calls: { path: string; body: Record<string, unknown> }[] = []
  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    calls.push({ path: url, body })
    if (url.endsWith("/v1/team-objects/push")) {
      if (options?.failPush) throw new Error("network down")
      if (options?.pushStatus) return new Response("nope", { status: options.pushStatus })
      const objects = body.objects as TeamObjectWire[]
      const results: PushRow[] =
        options?.onPush?.(objects) ?? objects.map((object) => ({ id: object.id, result: "stored" }))
      return Response.json({ results })
    }
    if (url.endsWith("/v1/team-objects/pull")) {
      if (options?.failPull) throw new Error("network down")
      if (options?.revoked) return Response.json({ revoked: true, objects: [], tombstones: [], next_seq: 0 })
      const sinceSeq = typeof body.since_seq === "number" ? body.since_seq : 0
      const containers = Array.isArray(body.containers) ? (body.containers as string[]) : undefined
      const objects = (options?.heads ?? []).filter(
        (object) =>
          (object.seq as number) > sinceSeq &&
          (!containers || containers.includes(object.container as string)),
      )
      const tombstones = (options?.tombstones ?? [])
        .filter((row) => row.seq > sinceSeq)
        .map((row) => row.id)
      return Response.json({ objects, tombstones, next_seq: options?.nextSeq ?? sinceSeq })
    }
    return new Response("not found", { status: 404 })
  }
  const deps: TeamObjectDeps = {
    fetch: fetchStub as typeof fetch,
    loadConfig: () => CONFIG,
    container: "repo-x",
  }
  return { calls, deps }
}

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

describe("objects journal (filesystem spec v1 §6)", () => {
  test("a pre-filesystem state file gains a default objects journal; memory fields untouched", async () => {
    const cwd = tempRepo()
    fs.mkdirSync(path.dirname(teamSyncPath(cwd)), { recursive: true })
    fs.writeFileSync(
      teamSyncPath(cwd),
      JSON.stringify({
        version: 1,
        enabled: true,
        revoked: false,
        cursor: 7,
        mirror: [],
        pending: [],
        pushed: {},
        rejected: {},
      }),
    )
    const state = await loadTeamSyncState(cwd)
    expect(state.cursor).toBe(7)
    expect(state.objects).toEqual({
      cursor: 0,
      pending: [],
      pushed: {},
      rejected: {},
      pushedHeads: {},
      pushedBranchHeads: {},
      branchPins: {},
      manifest: {},
    })
  })

  test("the two cursors never move each other", async () => {
    const cwd = tempRepo()
    const state = await loadTeamSyncState(cwd)
    state.enabled = true
    state.cursor = 7
    await saveTeamSyncState(cwd, state)

    const gw = stubGateway({ heads: [served()], nextSeq: 3 })
    const pull = await pullTeamObjects(cwd, gw.deps)
    expect(pull.cursor).toBe(3)

    const after = await loadTeamSyncState(cwd)
    expect(after.cursor).toBe(7) // memory cursor untouched by the object stream
    expect(after.objects.cursor).toBe(3)
  })

  test("no opt-in → publish is disabled, zero calls, nothing written", async () => {
    const cwd = tempRepo()
    const gw = stubGateway()
    const { queue, push } = await publishTeamObject(cwd, skill(), gw.deps)
    expect(queue).toBe("disabled")
    expect(push.attempted).toBe(0)
    expect(gw.calls).toHaveLength(0)
    expect(fs.existsSync(path.join(cwd, ".grist", "team"))).toBe(false)
    const pull = await pullTeamObjects(cwd, gw.deps)
    expect(pull.pulled).toBe(0)
    expect(gw.calls).toHaveLength(0)
  })
})

describe("local admission mirrors the gateway", () => {
  test("validateTeamObject returns the gateway's reasons", () => {
    expect(validateTeamObject(skill())).toBeUndefined()
    expect(validateTeamObject(agentDef())).toBeUndefined()
    expect(validateTeamObject(skill({ name: "Deploy Check" }))).toBe("invalid_name")
    expect(validateTeamObject(skill({ body: "x".repeat(32 * 1024 + 1) }))).toBe("oversize")
    expect(validateTeamObject(skill({ body: "no frontmatter, no description" }))).toBe("invalid_schema")
    expect(validateTeamObject(skill({ body: "---\nname: other\ndescription: d\n---\nBody." }))).toBe(
      "invalid_schema",
    )
    expect(validateTeamObject(agentDef({ metadata: { tools: "read" } }))).toBe("invalid_schema")
    expect(validateTeamObject(agentDef({ metadata: { rung_ceiling: "ultra" } }))).toBe("invalid_schema")
    expect(validateTeamObject(skill({ body: "key: sk-proj-abcdefghijklmnopqrstuvwxyz0123456789" }))).toBe(
      "secret_detected",
    )
  })

  test("an invalid or secret-bearing publish is rejected locally and never sent", async () => {
    const cwd = tempRepo()
    const gw = stubGateway()
    await setTeamMemoryEnabled(cwd, true)
    const bad = await publishTeamObject(cwd, skill({ id: "obj_bad", name: "Bad Name" }), gw.deps)
    expect(bad.queue).toBe("rejected")
    const secret = await publishTeamObject(
      cwd,
      skill({ id: "obj_secret", body: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 in the body" }),
      gw.deps,
    )
    expect(secret.queue).toBe("rejected")
    const state = await loadTeamSyncState(cwd)
    expect(state.objects.rejected.obj_bad?.reason).toBe("invalid_name")
    expect(state.objects.rejected.obj_secret?.reason).toBe("secret_detected")
    expect(gw.calls).toHaveLength(0)
  })
})

describe("workflows (next-block spec §6.4, S-WF1)", () => {
  const ENVELOPE = { max_runs_per_day: 5, max_spend_per_day_usd: 10, max_spend_per_run_usd: 2 }

  function workflow(overrides?: Partial<TeamObjectWire>): TeamObjectWire {
    return {
      id: "wf_1",
      kind: "workflow",
      container: "repo-x",
      name: "ci-triage",
      body: JSON.stringify({
        version: 1,
        trigger: { listener: "ci-failure" },
        steps: [
          { notify: { template: "CI failed in {{repo}}." } },
          { run: { prompt_template: "Fix it.", envelope: ENVELOPE } },
          { notify: { template: "Run {{outcome}}.", when: "outcome" } },
        ],
        enabled: true,
      }),
      metadata: {},
      supersedes: null,
      ...overrides,
    }
  }

  test("validateTeamObject mirrors the gateway's workflow admission", () => {
    expect(validateTeamObject(workflow())).toBeUndefined()
    expect(validateTeamObject(workflow({ body: "not json" }))).toBe("invalid_schema")
    expect(
      validateTeamObject(workflow({ body: JSON.stringify({ trigger: { listener: "x" }, steps: [{ shell: {} }] }) })),
    ).toBe("invalid_schema")
    // Control flow smuggled as an unknown key is a shape failure.
    expect(
      validateTeamObject(
        workflow({
          body: JSON.stringify({
            version: 1,
            trigger: { listener: "ci-failure" },
            steps: [{ notify: { template: "x", loop: 2 } }],
          }),
        }),
      ),
    ).toBe("invalid_schema")
    // A run step without its envelope cannot be admitted.
    expect(
      validateTeamObject(
        workflow({
          body: JSON.stringify({
            version: 1,
            trigger: { schedule: { kind: "daily", at: "09:00" } },
            steps: [{ run: { prompt_template: "x" } }],
          }),
        }),
      ),
    ).toBe("invalid_schema")
    // Schedule triggers reuse the automation shapes — and only those.
    expect(
      validateTeamObject(
        workflow({
          body: JSON.stringify({
            version: 1,
            trigger: { schedule: { kind: "weekly", weekday: 9, at: "09:00" } },
            steps: [{ notify: { template: "x" } }],
          }),
        }),
      ),
    ).toBe("invalid_schema")
    expect(validateTeamObject(workflow({ body: "x".repeat(32 * 1024 + 1) }))).toBe("oversize")
  })

  test("buildWorkflowObject carries the definition verbatim under the file's name", () => {
    const content = JSON.stringify({ version: 1, trigger: { listener: "ci-failure" }, steps: [{ notify: { template: "x" } }] })
    const object = buildWorkflowObject({
      content,
      fallbackName: "ci-triage",
      container: "repo-x",
      id: "wf_9",
    })
    expect(object).toEqual({
      id: "wf_9",
      kind: "workflow",
      container: "repo-x",
      name: "ci-triage",
      body: content,
      metadata: {},
      supersedes: null,
    })
    expect(validateTeamObject(object)).toBeUndefined()
  })
})

describe("listeners (next-block spec §6, S-LIS3)", () => {
  const ENVELOPE = { max_runs_per_day: 5, max_spend_per_day_usd: 10, max_spend_per_run_usd: 2 }

  function listener(overrides?: Partial<TeamObjectWire>): TeamObjectWire {
    return {
      id: "lis_1",
      kind: "listener",
      container: "repo-x",
      name: "ci-failure",
      body: JSON.stringify({
        version: 1,
        trigger: { source: "github", event: "ci_failure" },
        filter: { repo: "acme/widgets", workflow: "CI", branch: "main" },
        target: { agent: "fixer", prompt_template: "Fix the failing CI in {{repo}}." },
        envelope: ENVELOPE,
        enabled: false,
      }),
      metadata: {},
      supersedes: null,
      ...overrides,
    }
  }

  test("validateTeamObject mirrors the gateway's listener admission", () => {
    expect(validateTeamObject(listener())).toBeUndefined()
    expect(validateTeamObject(listener({ body: "not json" }))).toBe("invalid_schema")
    // The trigger event must come from the D8 set.
    expect(
      validateTeamObject(
        listener({
          body: JSON.stringify({
            version: 1,
            trigger: { source: "github", event: "push" },
            filter: { repo: "acme/widgets" },
            envelope: ENVELOPE,
          }),
        }),
      ),
    ).toBe("invalid_schema")
    // The filter's repo is required, in owner/name shape.
    expect(
      validateTeamObject(
        listener({
          body: JSON.stringify({
            version: 1,
            trigger: { source: "generic", event: "issue_opened" },
            filter: { repo: "widgets" },
            envelope: ENVELOPE,
          }),
        }),
      ),
    ).toBe("invalid_schema")
    // The envelope is required with no defaults that spend (D16): a
    // per-run cap above the per-day cap can never be admitted.
    expect(
      validateTeamObject(
        listener({
          body: JSON.stringify({
            version: 1,
            trigger: { source: "github", event: "ci_failure" },
            filter: { repo: "acme/widgets" },
            envelope: { max_runs_per_day: 5, max_spend_per_day_usd: 10, max_spend_per_run_usd: 20 },
          }),
        }),
      ),
    ).toBe("invalid_schema")
    expect(
      validateTeamObject(
        listener({
          body: JSON.stringify({
            version: 1,
            trigger: { source: "github", event: "ci_failure" },
            filter: { repo: "acme/widgets" },
          }),
        }),
      ),
    ).toBe("invalid_schema")
    expect(validateTeamObject(listener({ body: "x".repeat(32 * 1024 + 1) }))).toBe("oversize")
  })

  test("buildListenerObject carries the definition verbatim under the file's name", () => {
    const content = JSON.stringify({
      version: 1,
      trigger: { source: "github", event: "ci_failure" },
      filter: { repo: "acme/widgets" },
      envelope: ENVELOPE,
    })
    const object = buildListenerObject({
      content,
      fallbackName: "ci-failure",
      container: "repo-x",
      id: "lis_9",
    })
    expect(object).toEqual({
      id: "lis_9",
      kind: "listener",
      container: "repo-x",
      name: "ci-failure",
      body: content,
      metadata: {},
      supersedes: null,
    })
    expect(validateTeamObject(object)).toBeUndefined()
  })

  test("publish stores a listener; a gateway policy rejection keeps its exact reason", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway()
    const published = await publishTeamObject(cwd, listener(), gw.deps)
    expect(published.queue).toBe("queued")
    expect(published.push).toMatchObject({ attempted: 1, stored: 1, pending: 0 })
    const pushed = (gw.calls[0]?.body.objects as TeamObjectWire[])[0]
    expect(pushed?.kind).toBe("listener")

    // The gateway's admission reasons (envelope vs ceiling, enabling
    // policy) are recorded verbatim — the CLI prints exactly this
    // string, never a generic failure.
    const rejecting = stubGateway({
      onPush: (objects) =>
        objects.map((object) => ({ id: object.id, result: "rejected", reason: "envelope_exceeds_ceiling" })),
    })
    const refused = await publishTeamObject(cwd, listener({ id: "lis_2" }), rejecting.deps)
    expect(refused.push.rejected).toBe(1)
    expect((await loadTeamSyncState(cwd)).objects.rejected.lis_2?.reason).toBe("envelope_exceeds_ceiling")
  })
})

describe("bots (bot spec v1 §4, S-BOT1)", () => {
  const ENVELOPE = { max_runs_per_day: 5, max_spend_per_day_usd: 10, max_spend_per_run_usd: 2 }

  function bot(overrides?: Partial<TeamObjectWire>): TeamObjectWire {
    return {
      id: "bot_1",
      kind: "bot",
      container: "repo-x",
      name: "ci-bot",
      body: JSON.stringify({
        version: 1,
        agent: "fixer",
        standing_instructions: "Keep CI green on main. Fix failures; never retry a failed approach.",
        triggers: [{ kind: "listener", name: "ci-failure" }],
        environment: { kind: "sandbox", name: "ci-box" },
        envelope: ENVELOPE,
        enabled: false,
      }),
      metadata: {},
      supersedes: null,
      ...overrides,
    }
  }

  test("validateTeamObject mirrors the gateway's bot admission", () => {
    expect(validateTeamObject(bot())).toBeUndefined()
    expect(validateTeamObject(bot({ body: "not json" }))).toBe("invalid_schema")
    // An empty trigger list is a valid, inert bot.
    expect(
      validateTeamObject(
        bot({
          body: JSON.stringify({
            version: 1,
            agent: "fixer",
            standing_instructions: "Watch the repo.",
            triggers: [],
            environment: { kind: "worktree", name: "main" },
            envelope: ENVELOPE,
          }),
        }),
      ),
    ).toBeUndefined()
    // Triggers bind listener and workflow objects only.
    expect(
      validateTeamObject(
        bot({
          body: JSON.stringify({
            version: 1,
            agent: "fixer",
            standing_instructions: "Watch the repo.",
            triggers: [{ kind: "schedule", name: "nightly" }],
            environment: { kind: "sandbox", name: "ci-box" },
            envelope: ENVELOPE,
          }),
        }),
      ),
    ).toBe("invalid_schema")
    // The environment kind is one of the two shipped kinds.
    expect(
      validateTeamObject(
        bot({
          body: JSON.stringify({
            version: 1,
            agent: "fixer",
            standing_instructions: "Watch the repo.",
            triggers: [],
            environment: { kind: "cloud", name: "box" },
            envelope: ENVELOPE,
          }),
        }),
      ),
    ).toBe("invalid_schema")
    // The envelope is required with no defaults that spend (D16): a
    // per-run cap above the per-day cap can never be admitted.
    expect(
      validateTeamObject(
        bot({
          body: JSON.stringify({
            version: 1,
            agent: "fixer",
            standing_instructions: "Watch the repo.",
            triggers: [],
            environment: { kind: "sandbox", name: "ci-box" },
            envelope: { max_runs_per_day: 5, max_spend_per_day_usd: 10, max_spend_per_run_usd: 20 },
          }),
        }),
      ),
    ).toBe("invalid_schema")
    expect(
      validateTeamObject(
        bot({
          body: JSON.stringify({
            version: 1,
            agent: "fixer",
            standing_instructions: "Watch the repo.",
            triggers: [],
            environment: { kind: "sandbox", name: "ci-box" },
          }),
        }),
      ),
    ).toBe("invalid_schema")
    expect(validateTeamObject(bot({ body: "x".repeat(32 * 1024 + 1) }))).toBe("oversize")
  })

  test("buildBotObject carries the definition verbatim under the file's name", () => {
    const content = JSON.stringify({
      version: 1,
      agent: "fixer",
      standing_instructions: "Keep CI green on main.",
      triggers: [{ kind: "workflow", name: "nightly-deps" }],
      environment: { kind: "sandbox", name: "ci-box" },
      envelope: ENVELOPE,
    })
    const object = buildBotObject({
      content,
      fallbackName: "ci-bot",
      container: "repo-x",
      id: "bot_9",
    })
    expect(object).toEqual({
      id: "bot_9",
      kind: "bot",
      container: "repo-x",
      name: "ci-bot",
      body: content,
      metadata: {},
      supersedes: null,
    })
    expect(validateTeamObject(object)).toBeUndefined()
  })

  test("publish stores a bot; a gateway reference rejection keeps its exact reason", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway()
    const published = await publishTeamObject(cwd, bot(), gw.deps)
    expect(published.queue).toBe("queued")
    expect(published.push).toMatchObject({ attempted: 1, stored: 1, pending: 0 })
    const pushed = (gw.calls[0]?.body.objects as TeamObjectWire[])[0]
    expect(pushed?.kind).toBe("bot")

    // The gateway's admission reasons (an agent name that resolves on
    // this machine's filesystem view may not resolve for the team)
    // are recorded verbatim — the CLI prints exactly this string.
    const rejecting = stubGateway({
      onPush: (objects) =>
        objects.map((object) => ({ id: object.id, result: "rejected", reason: "agent_not_found" })),
    })
    const refused = await publishTeamObject(cwd, bot({ id: "bot_2" }), rejecting.deps)
    expect(refused.push.rejected).toBe(1)
    expect((await loadTeamSyncState(cwd)).objects.rejected.bot_2?.reason).toBe("agent_not_found")
  })
})

describe("code maps (FS4 spec §4, S-FS4d)", () => {
  const SHA_A = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"
  const SHA_B = "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4"
  const GRAPH = JSON.stringify({
    directed: true,
    nodes: [{ id: "src/a.ts" }, { id: "src/b.ts" }],
    links: [{ source: "src/a.ts", target: "src/b.ts" }],
  })

  function codeMap(overrides?: Partial<TeamObjectWire>): TeamObjectWire {
    return {
      id: "map_1",
      kind: "code_map",
      container: "repo-x",
      name: "code-map",
      body: GRAPH,
      metadata: { commit_sha: SHA_A, generator_version: "graphify-1.2.0" },
      supersedes: null,
      ...overrides,
    }
  }

  test("validateTeamObject mirrors the gateway's code-map admission", () => {
    expect(validateTeamObject(codeMap())).toBeUndefined()
    // Provenance is required: no commit, no generator, no admission.
    expect(validateTeamObject(codeMap({ metadata: { generator_version: "graphify-1.2.0" } }))).toBe(
      "invalid_schema",
    )
    expect(validateTeamObject(codeMap({ metadata: { commit_sha: SHA_A } }))).toBe("invalid_schema")
    expect(
      validateTeamObject(
        codeMap({ metadata: { commit_sha: "not-a-sha", generator_version: "graphify-1.2.0" } }),
      ),
    ).toBe("invalid_schema")
    // The body is a generated JSON snapshot, not prose or a JSON array.
    expect(validateTeamObject(codeMap({ body: "digraph { a -> b }" }))).toBe("invalid_schema")
    expect(validateTeamObject(codeMap({ body: "[1,2,3]" }))).toBe("invalid_schema")
    // Snapshots get the raised 256 KB cap, not the document caps.
    const big = JSON.stringify({ nodes: [{ id: "x".repeat(100 * 1024) }], links: [] })
    expect(validateTeamObject(codeMap({ body: big }))).toBeUndefined()
    const huge = JSON.stringify({ nodes: [{ id: "x".repeat(300 * 1024) }], links: [] })
    expect(validateTeamObject(codeMap({ body: huge }))).toBe("oversize")
  })

  test("buildCodeMapObject stamps provenance in metadata under the canonical name", () => {
    const object = buildCodeMapObject({
      content: GRAPH,
      container: "repo-x",
      commitSha: SHA_A,
      generatorVersion: "graphify-1.2.0",
      id: "map_9",
      nodeCount: 2,
      edgeCount: 1,
    })
    expect(object).toEqual({
      id: "map_9",
      kind: "code_map",
      container: "repo-x",
      name: "code-map",
      body: GRAPH,
      metadata: { commit_sha: SHA_A, generator_version: "graphify-1.2.0", node_count: 2, edge_count: 1 },
      supersedes: null,
    })
    expect(validateTeamObject(object)).toBeUndefined()
  })

  test("codeMapSnapshotStale flags a different commit, never an unknown one", () => {
    expect(codeMapSnapshotStale({ commit_sha: SHA_A }, SHA_A)).toBe(false)
    expect(codeMapSnapshotStale({ commit_sha: SHA_A }, SHA_B)).toBe(true)
    // Abbreviated and full spellings of one commit are the same commit.
    expect(codeMapSnapshotStale({ commit_sha: SHA_A.slice(0, 7) }, SHA_A)).toBe(false)
    expect(codeMapSnapshotStale({ commit_sha: SHA_A }, SHA_A.slice(0, 12))).toBe(false)
    // No current commit to judge against → not flagged on a guess.
    expect(codeMapSnapshotStale({ commit_sha: SHA_A }, undefined)).toBe(false)
    expect(codeMapSnapshotStale({}, SHA_B)).toBe(false)
  })

  test("publishLocalCodeMap shares the on-disk graph, stamped with HEAD; a repeat is a no-op", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway()
    const deps = {
      ...gw.deps,
      readGraphFile: async () => GRAPH,
      headSha: async () => SHA_A,
      generatorVersion: "graphify-1.2.0",
    }
    const first = await publishLocalCodeMap(cwd, deps)
    expect(first?.queue).toBe("queued")
    expect(first?.push).toMatchObject({ attempted: 1, stored: 1, pending: 0 })
    const pushed = (gw.calls[0]?.body.objects as TeamObjectWire[])[0]
    expect(pushed?.kind).toBe("code_map")
    expect(pushed?.name).toBe("code-map")
    expect(pushed?.metadata).toMatchObject({
      commit_sha: SHA_A,
      generator_version: "graphify-1.2.0",
      node_count: 2,
      edge_count: 1,
    })

    // Same graph, same commit → deterministic id → journal duplicate,
    // nothing re-sent. This is what makes publish-on-generate safe to
    // run at every session start.
    const again = await publishLocalCodeMap(cwd, deps)
    expect(again?.object.id).toBe(first?.object.id)
    expect(again?.queue).toBe("duplicate")
    expect(gw.calls).toHaveLength(1)

    // A new commit with a changed graph is a new version, wired onto
    // the chain's last head.
    const changed = JSON.stringify({ nodes: [{ id: "src/c.ts" }], links: [] })
    const next = await publishLocalCodeMap(cwd, {
      ...deps,
      readGraphFile: async () => changed,
      headSha: async () => SHA_B,
    })
    expect(next?.queue).toBe("queued")
    const secondPush = (gw.calls[1]?.body.objects as TeamObjectWire[])[0]
    expect(secondPush?.supersedes).toBe(first?.object.id)
    expect(secondPush?.metadata.commit_sha).toBe(SHA_B)
  })

  test("publishLocalCodeMap is silent when there is no graph or no HEAD", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway()
    const noGraph = await publishLocalCodeMap(cwd, {
      ...gw.deps,
      readGraphFile: async () => {
        throw new Error("ENOENT")
      },
      headSha: async () => SHA_A,
    })
    expect(noGraph).toBeUndefined()
    const noHead = await publishLocalCodeMap(cwd, {
      ...gw.deps,
      readGraphFile: async () => GRAPH,
      headSha: async () => undefined,
    })
    expect(noHead).toBeUndefined()
    expect(gw.calls).toHaveLength(0)
  })

  test("a pulled code-map head is never materialized over the repo's own graph", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({
      heads: [
        served({
          id: "map_1",
          kind: "code_map",
          name: "code-map",
          body: GRAPH,
          metadata: { commit_sha: SHA_A, generator_version: "graphify-1.2.0" },
        }),
      ],
      nextSeq: 1,
    })
    const summary = await pullTeamObjects(cwd, gw.deps)
    expect(summary.pulled).toBe(0)
    // Nothing under .grist/team for the map, and the repo's own
    // graphify-out is untouched — the store is a sharing layer, the
    // local file stays the runtime source.
    expect(fs.existsSync(path.join(cwd, ".grist", "team"))).toBe(false)
    expect(fs.existsSync(path.join(cwd, "graphify-out"))).toBe(false)
  })
})

describe("publish → push wiring", () => {
  test("stored results update the journal; an edit push supersedes the last head", async () => {
    const cwd = tempRepo()
    const gw = stubGateway()
    await setTeamMemoryEnabled(cwd, true)

    const first = await publishTeamObject(cwd, skill(), gw.deps)
    expect(first.queue).toBe("queued")
    expect(first.push).toMatchObject({ attempted: 1, stored: 1, pending: 0 })

    const edit = await publishTeamObject(
      cwd,
      skill({ id: "obj_2", body: "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nv2 body." }),
      gw.deps,
    )
    expect(edit.push.stored).toBe(1)

    const pushes = gw.calls.filter((call) => call.path.endsWith("/v1/team-objects/push"))
    expect(pushes).toHaveLength(2)
    const second = (pushes[1]?.body.objects as TeamObjectWire[])[0]
    expect(second?.id).toBe("obj_2")
    expect(second?.supersedes).toBe("obj_1")

    const state = await loadTeamSyncState(cwd)
    const key = teamObjectChainKey("skill", "repo-x", "deploy-check")
    expect(state.objects.pushedHeads[key]).toBe("obj_2")
    expect(Object.keys(state.objects.pushed).sort()).toEqual(["obj_1", "obj_2"])
  })

  test("gateway rejections are terminal; offline pushes stay pending", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const rejecting = stubGateway({
      onPush: (objects) => objects.map((object) => ({ id: object.id, result: "rejected", reason: "name_taken" })),
    })
    const refused = await publishTeamObject(cwd, skill(), rejecting.deps)
    expect(refused.push.rejected).toBe(1)
    expect((await loadTeamSyncState(cwd)).objects.rejected.obj_1?.reason).toBe("name_taken")
    expect(await queueTeamObjectPush(cwd, skill(), rejecting.deps)).toBe("duplicate")

    const down = stubGateway({ failPush: true })
    await queueTeamObjectPush(cwd, agentDef(), down.deps)
    const failed = await flushTeamObjectPushes(cwd, down.deps)
    expect(failed.error).toContain("network down")
    expect(failed.pending).toBe(1)
    const up = stubGateway()
    const landed = await flushTeamObjectPushes(cwd, up.deps)
    expect(landed).toMatchObject({ stored: 1, pending: 0 })
  })

  test("a 409 on push revokes: materialized files wiped, pause set", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({ heads: [served()], nextSeq: 1 })
    await pullTeamObjects(cwd, gw.deps)
    const file = path.join(cwd, ".grist", "team", "skill", "deploy-check", "SKILL.md")
    expect(fs.existsSync(file)).toBe(true)

    const gone = stubGateway({ pushStatus: 409 })
    await queueTeamObjectPush(cwd, agentDef(), gone.deps)
    const summary = await flushTeamObjectPushes(cwd, gone.deps)
    expect(summary.error).toBe("not in a team")
    const state = await loadTeamSyncState(cwd)
    expect(state.revoked).toBe(true)
    expect(state.objects.manifest).toEqual({})
    expect(fs.existsSync(path.join(cwd, ".grist", "team"))).toBe(false)
  })
})

describe("pull → materialize", () => {
  test("heads land as files; the manifest records id, hash, and repo-relative path", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({
      heads: [
        served(),
        served({
          id: "def_1",
          kind: "agent_definition",
          name: "reviewer",
          body: "You review diffs for correctness.",
          metadata: { tools: ["read", "grep"], rung_ceiling: "medium" },
          seq: 2,
        }),
      ],
      nextSeq: 2,
    })
    const pull = await pullTeamObjects(cwd, gw.deps)
    expect(pull).toMatchObject({ pulled: 2, tombstoned: 0, cursor: 2 })

    const skillFile = path.join(cwd, ".grist", "team", "skill", "deploy-check", "SKILL.md")
    const defFile = path.join(cwd, ".grist", "team", "agent_definition", "reviewer.md")
    expect(fs.readFileSync(skillFile, "utf-8")).toContain("Run the smoke suite.")
    const defContent = fs.readFileSync(defFile, "utf-8")
    expect(defContent).toContain("You review diffs for correctness.")
    expect(defContent).toContain("mode: subagent")
    expect(defContent).toContain('tools: ["read", "grep"]')
    expect(defContent).toContain('rung_ceiling: "medium"')

    const state = await loadTeamSyncState(cwd)
    const skillEntry = state.objects.manifest[teamObjectChainKey("skill", "repo-x", "deploy-check")]
    expect(skillEntry?.id).toBe("obj_1")
    expect(skillEntry?.authorUserId).toBe("gu_teammate1")
    expect(skillEntry?.path).toBe(path.join(".grist", "team", "skill", "deploy-check", "SKILL.md"))
    expect(skillEntry?.hash).toBe(hashTeamObjectContent(fs.readFileSync(skillFile, "utf-8")))
    // The manifest never carries bodies.
    expect(JSON.stringify(state.objects.manifest)).not.toContain("smoke suite")
  })

  test("a skill without frontmatter is materialized with synthesized frontmatter", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({
      heads: [
        served({
          body: "Just instructions, no frontmatter.",
          metadata: { description: "Plain skill" },
        }),
      ],
      nextSeq: 1,
    })
    await pullTeamObjects(cwd, gw.deps)
    const file = path.join(cwd, ".grist", "team", "skill", "deploy-check", "SKILL.md")
    const content = fs.readFileSync(file, "utf-8")
    expect(content.startsWith("---")).toBe(true)
    expect(content).toContain('name: "deploy-check"')
    expect(content).toContain('description: "Plain skill"')
    expect(content).toContain("Just instructions, no frontmatter.")
  })

  test("an edit arrives as the new head and replaces the materialized file", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const v1 = stubGateway({ heads: [served()], nextSeq: 1 })
    await pullTeamObjects(cwd, v1.deps)
    const file = path.join(cwd, ".grist", "team", "skill", "deploy-check", "SKILL.md")
    expect(fs.readFileSync(file, "utf-8")).toContain("Run the smoke suite.")

    const v2 = stubGateway({
      heads: [
        served({
          id: "obj_2",
          body: "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nv2: also check the queue depth.",
          supersedes: "obj_1",
          seq: 2,
        }),
      ],
      nextSeq: 2,
    })
    const pull = await pullTeamObjects(cwd, v2.deps)
    expect(pull.pulled).toBe(1)
    expect(fs.readFileSync(file, "utf-8")).toContain("also check the queue depth")
    const state = await loadTeamSyncState(cwd)
    expect(state.objects.manifest[teamObjectChainKey("skill", "repo-x", "deploy-check")]?.id).toBe("obj_2")
  })

  test("a tombstone deletes the materialized file and its manifest entry", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({ heads: [served()], nextSeq: 1 })
    await pullTeamObjects(cwd, gw.deps)
    const file = path.join(cwd, ".grist", "team", "skill", "deploy-check", "SKILL.md")
    expect(fs.existsSync(file)).toBe(true)

    const after = stubGateway({ tombstones: [{ id: "obj_1", seq: 2 }], nextSeq: 2 })
    const pull = await pullTeamObjects(cwd, after.deps)
    expect(pull.tombstoned).toBe(1)
    expect(fs.existsSync(file)).toBe(false)
    expect((await loadTeamSyncState(cwd)).objects.manifest).toEqual({})
  })

  test("team-global objects materialize under the sibling root; the pull asks for both containers", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({
      heads: [served({ container: TEAM_GLOBAL_CONTAINER, name: "house-style" })],
      nextSeq: 1,
    })
    await pullTeamObjects(cwd, gw.deps)
    const pullCall = gw.calls.find((call) => call.path.endsWith("/v1/team-objects/pull"))
    expect(pullCall?.body.containers).toEqual(["repo-x", TEAM_GLOBAL_CONTAINER])
    const file = path.join(cwd, ".grist", "team-global", "skill", "house-style", "SKILL.md")
    expect(fs.existsSync(file)).toBe(true)
  })

  test("revoked wipes the materialized mirror and pauses; a pre-set revoked flag wipes without network", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({ heads: [served()], nextSeq: 1 })
    await pullTeamObjects(cwd, gw.deps)
    expect(fs.existsSync(path.join(cwd, ".grist", "team"))).toBe(true)

    const revokedGw = stubGateway({ revoked: true })
    const pull = await pullTeamObjects(cwd, revokedGw.deps)
    expect(pull.revoked).toBe(true)
    expect(fs.existsSync(path.join(cwd, ".grist", "team"))).toBe(false)
    const state = await loadTeamSyncState(cwd)
    expect(state.objects.manifest).toEqual({})
    expect(state.objects.cursor).toBe(0)

    // Simulate the memory stream recording revocation first: the next
    // object pull performs the local wipe with zero network calls.
    const cwd2 = tempRepo()
    await setTeamMemoryEnabled(cwd2, true)
    const gw2 = stubGateway({ heads: [served()], nextSeq: 1 })
    await pullTeamObjects(cwd2, gw2.deps)
    const flagged = await loadTeamSyncState(cwd2)
    flagged.revoked = true
    await saveTeamSyncState(cwd2, flagged)
    const silent = stubGateway()
    const again = await pullTeamObjects(cwd2, silent.deps)
    expect(again.revoked).toBe(true)
    expect(silent.calls).toHaveLength(0)
    expect(fs.existsSync(path.join(cwd2, ".grist", "team"))).toBe(false)
  })

  test("a failed materialization does not advance the cursor; the retry converges", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({ heads: [served()], nextSeq: 5 })
    const failing: TeamObjectDeps = {
      ...gw.deps,
      writeFile: async () => {
        throw new Error("disk full")
      },
    }
    const failed = await pullTeamObjects(cwd, failing)
    expect(failed.error).toContain("disk full")
    expect((await loadTeamSyncState(cwd)).objects.cursor).toBe(0)

    const retried = await pullTeamObjects(cwd, gw.deps)
    expect(retried).toMatchObject({ pulled: 1, cursor: 5 })
    const file = path.join(cwd, ".grist", "team", "skill", "deploy-check", "SKILL.md")
    expect(fs.existsSync(file)).toBe(true)
  })

  test("syncTeamObjects flushes then pulls in one call", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({ heads: [served({ id: "obj_remote", name: "remote-skill" })], nextSeq: 1 })
    await queueTeamObjectPush(cwd, skill(), gw.deps)
    const { push, pull } = await syncTeamObjects(cwd, gw.deps)
    expect(push.stored).toBe(1)
    expect(pull.pulled).toBe(1)
    expect(gw.calls.map((call) => call.path.split("/").pop())).toEqual(["push", "pull"])
  })
})

describe("local authoring parse + render", () => {
  test("buildSkillObject takes the name from frontmatter, else the fallback", () => {
    const fromFrontmatter = buildSkillObject({
      content: "---\nname: deploy-check\ndescription: d\n---\nBody.",
      fallbackName: "ignored",
      container: "repo-x",
      id: "obj_1",
    })
    expect(fromFrontmatter.name).toBe("deploy-check")
    expect(fromFrontmatter.body).toContain("Body.")
    const fromFile = buildSkillObject({
      content: "Plain body.",
      fallbackName: "plain-skill",
      container: "repo-x",
      id: "obj_2",
      description: "From the flag",
    })
    expect(fromFile.name).toBe("plain-skill")
    expect(fromFile.metadata).toEqual({ description: "From the flag" })
  })

  test("buildAgentDefinitionObject strips frontmatter into metadata", () => {
    const object = buildAgentDefinitionObject({
      content: [
        "---",
        "description: Reviews diffs",
        'tools: ["read", "grep"]',
        "rung_ceiling: medium",
        "---",
        "You review diffs.",
      ].join("\n"),
      fallbackName: "reviewer",
      container: "repo-x",
      id: "def_1",
    })
    expect(object.body).toBe("You review diffs.")
    expect(object.metadata).toEqual({
      description: "Reviews diffs",
      tools: ["read", "grep"],
      rung_ceiling: "medium",
    })

    const blockList = buildAgentDefinitionObject({
      content: "---\ntools:\n  - read\n  - edit\n---\nPrompt.",
      fallbackName: "editor",
      container: "repo-x",
      id: "def_2",
    })
    expect(blockList.metadata.tools).toEqual(["read", "edit"])
  })

  test("renderers produce loader-shaped files", () => {
    const skillFile = renderSkillFile({ name: "x", body: "Body only.", metadata: { description: "d" } })
    expect(skillFile).toContain('name: "x"')
    expect(skillFile).toContain("Body only.")
    const verbatim = renderSkillFile({
      name: "x",
      body: "---\nname: x\ndescription: d\n---\nBody.",
      metadata: {},
    })
    expect(verbatim).toBe("---\nname: x\ndescription: d\n---\nBody.")
    const def = renderAgentDefinitionFile({ name: "r", body: "Prompt.", metadata: {} })
    expect(def).toContain("mode: subagent")
    expect(def).toContain("Prompt.")
  })
})

describe("external actors (UNI spec §§4.2, 5, S-UNI1)", () => {
  const ADAPTER = {
    tier: "local_cli",
    driver: "claude_code",
    cost_class: "subscription_sunk",
    capabilities: ["code.edit", "code.review"],
  }

  test("validateTeamObject admits a valid adapter only on agent definitions", () => {
    expect(validateTeamObject(agentDef({ metadata: { adapter: ADAPTER } }))).toBeUndefined()
    // Without an adapter, definitions validate exactly as before.
    expect(validateTeamObject(agentDef())).toBeUndefined()
    // A malformed block on a definition is refused.
    expect(validateTeamObject(agentDef({ metadata: { adapter: { ...ADAPTER, tier: "hosted" } } }))).toBe(
      "invalid_adapter",
    )
    expect(validateTeamObject(agentDef({ metadata: { adapter: { ...ADAPTER, capabilities: [] } } }))).toBe(
      "invalid_adapter",
    )
    expect(validateTeamObject(agentDef({ metadata: { adapter: "claude_code" } }))).toBe("invalid_adapter")
    // The block belongs to agent definitions alone: any other kind
    // carrying one is refused even when the block itself is valid.
    expect(validateTeamObject(skill({ metadata: { adapter: ADAPTER } }))).toBe("invalid_adapter")
    expect(
      validateTeamObject({
        id: "lis_1",
        kind: "listener",
        container: "repo-x",
        name: "ci-failure",
        body: JSON.stringify({
          version: 1,
          trigger: { source: "github", event: "ci_failure" },
          filter: { repo: "acme/widgets" },
          envelope: { max_runs_per_day: 5, max_spend_per_day_usd: 10, max_spend_per_run_usd: 2 },
        }),
        metadata: { adapter: ADAPTER },
        supersedes: null,
      }),
    ).toBe("invalid_adapter")
  })

  test("buildAgentDefinitionObject assembles metadata.adapter from flat frontmatter", () => {
    const object = buildAgentDefinitionObject({
      content: [
        "---",
        "description: Claude Code reviewer",
        "adapter_tier: local_cli",
        "adapter_driver: claude_code",
        "adapter_command: claude",
        "adapter_cost_class: subscription_sunk",
        'adapter_capabilities: ["code.edit", "code.review"]',
        "---",
        "You review diffs.",
      ].join("\n"),
      fallbackName: "claude-reviewer",
      container: "repo-x",
      id: "def_a1",
    })
    expect(object.metadata.adapter).toEqual({ ...ADAPTER, command: "claude" })
    expect(validateTeamObject(object)).toBeUndefined()

    // No adapter frontmatter → no adapter block, as before.
    const plain = buildAgentDefinitionObject({
      content: "---\ndescription: Native reviewer\n---\nYou review diffs.",
      fallbackName: "reviewer",
      container: "repo-x",
      id: "def_a2",
    })
    expect(plain.metadata.adapter).toBeUndefined()
    expect(validateTeamObject(plain)).toBeUndefined()

    // A partial block is shaped by the builder and judged by
    // validation, the same split as the other builders.
    const partial = buildAgentDefinitionObject({
      content: "---\nadapter_driver: claude_code\n---\nYou review diffs.",
      fallbackName: "partial",
      container: "repo-x",
      id: "def_a3",
    })
    expect(partial.metadata.adapter).toMatchObject({ driver: "claude_code" })
    expect(validateTeamObject(partial)).toBe("invalid_adapter")
  })

  test("renderAgentDefinitionFile carries the adapter as flat frontmatter, and build reads it back", () => {
    const rendered = renderAgentDefinitionFile({
      name: "claude-reviewer",
      body: "You review diffs.",
      metadata: { adapter: { ...ADAPTER, command: "claude" } },
    })
    expect(rendered).toContain("adapter_tier: local_cli")
    expect(rendered).toContain("adapter_driver: claude_code")
    expect(rendered).toContain("adapter_cost_class: subscription_sunk")
    expect(rendered).toContain("adapter_capabilities: [code.edit, code.review]")
    expect(rendered).toContain('adapter_command: "claude"')

    const rebuilt = buildAgentDefinitionObject({
      content: rendered,
      fallbackName: "claude-reviewer",
      container: "repo-x",
      id: "def_a4",
    })
    expect(rebuilt.metadata.adapter).toEqual({ ...ADAPTER, command: "claude" })
    expect(rebuilt.body).toBe("You review diffs.")
    expect(validateTeamObject(rebuilt)).toBeUndefined()

    // No adapter in metadata → no adapter frontmatter synthesized.
    const plain = renderAgentDefinitionFile({ name: "reviewer", body: "Prompt.", metadata: {} })
    expect(plain).not.toContain("adapter_")
    // An invalid adapter is not rendered either: only a block that
    // parses materializes, so a pulled registration never writes a
    // frontmatter shape validation would refuse on the way back.
    const invalid = renderAgentDefinitionFile({
      name: "reviewer",
      body: "Prompt.",
      metadata: { adapter: { ...ADAPTER, tier: "hosted" } },
    })
    expect(invalid).not.toContain("adapter_")
  })
})

describe("artifacts (filesystem spec v1 §5, S-FS3)", () => {
  function artifact(overrides?: Partial<TeamObjectWire>): TeamObjectWire {
    return {
      id: "art_1",
      kind: "artifact",
      container: "repo-x",
      name: "fix-diff",
      body: "diff --git a/src/a.ts b/src/a.ts\n-old line\n+new line\n",
      metadata: { session_id: "sess_1" },
      supersedes: null,
      ...overrides,
    }
  }

  test("buildArtifactObject carries provenance in metadata, body verbatim", () => {
    const object = buildArtifactObject({
      content: "the diff",
      name: "fix-diff",
      container: "repo-x",
      id: "art_1",
      memoryEntryId: "mem_1",
      sessionId: "sess_1",
    })
    expect(object.kind).toBe("artifact")
    expect(object.body).toBe("the diff")
    expect(object.metadata).toEqual({ memory_entry_id: "mem_1", session_id: "sess_1" })
    expect(object.supersedes).toBeNull()
  })

  test("local admission mirrors the gateway's artifact reasons", () => {
    expect(validateTeamObject(artifact())).toBeUndefined()
    expect(validateTeamObject(artifact({ metadata: { memory_entry_id: "mem_1" } }))).toBeUndefined()
    expect(validateTeamObject(artifact({ metadata: {} }))).toBe("missing_provenance")
    expect(validateTeamObject(artifact({ metadata: { session_id: "" } }))).toBe("missing_provenance")
    expect(validateTeamObject(artifact({ metadata: { memory_entry_id: 42 } }))).toBe("missing_provenance")
    expect(validateTeamObject(artifact({ body: "bytes \u0003\u0004 here" }))).toBe("not_text")
    // The artifact cap is 64 KB, not the 32 KB document cap.
    expect(validateTeamObject(artifact({ body: "x".repeat(40 * 1024) }))).toBeUndefined()
    expect(validateTeamObject(artifact({ body: "x".repeat(64 * 1024 + 1) }))).toBe("oversize")
  })

  test("an artifact without provenance is held locally and never sent", async () => {
    const cwd = tempRepo()
    const gw = stubGateway()
    await setTeamMemoryEnabled(cwd, true)
    const held = await publishTeamObject(cwd, artifact({ metadata: {} }), gw.deps)
    expect(held.queue).toBe("rejected")
    const state = await loadTeamSyncState(cwd)
    expect(state.objects.rejected.art_1?.reason).toBe("missing_provenance")
    expect(gw.calls).toHaveLength(0)
  })

  test("a pulled artifact materializes as a plain verbatim file outside the loadable paths", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const body = "diff --git a/src/a.ts b/src/a.ts\n-old line\n+new line\n"
    const gw = stubGateway({
      heads: [
        served({
          id: "art_1",
          kind: "artifact",
          name: "fix-diff",
          body,
          metadata: { session_id: "sess_1" },
          seq: 1,
        }),
      ],
      nextSeq: 1,
    })
    const pull = await pullTeamObjects(cwd, gw.deps)
    expect(pull).toMatchObject({ pulled: 1, tombstoned: 0, cursor: 1 })

    const file = path.join(cwd, ".grist", "team", "artifact", "fix-diff")
    // Verbatim: no frontmatter is synthesized around evidence.
    expect(fs.readFileSync(file, "utf-8")).toBe(body)
    // Nothing landed in the areas the skill / agent loaders scan.
    expect(fs.existsSync(path.join(cwd, ".grist", "team", "skill"))).toBe(false)
    expect(fs.existsSync(path.join(cwd, ".grist", "team", "agent_definition"))).toBe(false)

    const state = await loadTeamSyncState(cwd)
    const entry = state.objects.manifest[teamObjectChainKey("artifact", "repo-x", "fix-diff")]
    expect(entry?.kind).toBe("artifact")
    expect(entry?.id).toBe("art_1")
    expect(entry?.path).toBe(path.join(".grist", "team", "artifact", "fix-diff"))
    expect(entry?.hash).toBe(hashTeamObjectContent(body))
  })

  test("artifact paths and rendering stay out of the loaders' shapes", () => {
    const cwd = "/repo"
    expect(teamObjectPath(cwd, "repo", { kind: "artifact", container: "repo", name: "fix-diff" })).toBe(
      path.join(cwd, ".grist", "team", "artifact", "fix-diff"),
    )
    expect(
      renderTeamObjectFile({ kind: "artifact", name: "fix-diff", body: "raw text", metadata: {} }),
    ).toBe("raw text")
  })
})

describe("branching (S-FS4e)", () => {
  const ALT_BODY = "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nalt: skip the queue check."
  const branchHead = (overrides?: Record<string, unknown>): ServedObject =>
    served({
      id: "obj_b1",
      body: ALT_BODY,
      metadata: { branch: "alt" },
      supersedes: "obj_1",
      seq: 2,
      ...overrides,
    })

  test("validateTeamObject mirrors the gateway's branch reasons", () => {
    // A labeled skill naming its fork point is valid.
    expect(
      validateTeamObject(skill({ metadata: { branch: "alt" }, supersedes: "obj_1" })),
    ).toBeUndefined()
    // Governing kinds stay single-line.
    expect(
      validateTeamObject({
        id: "lis_1",
        kind: "listener",
        container: "repo-x",
        name: "ci-failures",
        body: "{}",
        metadata: { branch: "alt" },
        supersedes: "obj_1",
      }),
    ).toBe("branch_not_supported")
    // The label is a slug.
    expect(validateTeamObject(skill({ metadata: { branch: "Not A Slug!" }, supersedes: "obj_1" }))).toBe(
      "invalid_branch",
    )
    // A label forks from a head: no supersedes, no branch.
    expect(validateTeamObject(skill({ metadata: { branch: "alt" } }))).toBe("invalid_branch")
    // Builders carry the label into metadata.
    expect(
      buildSkillObject({
        content: skill().body,
        fallbackName: "deploy-check",
        container: "repo-x",
        id: "obj_b1",
        branch: "alt",
      }).metadata.branch,
    ).toBe("alt")
    expect(
      buildAgentDefinitionObject({
        content: agentDef().body,
        fallbackName: "reviewer",
        container: "repo-x",
        id: "def_2",
        branch: "strict",
      }).metadata.branch,
    ).toBe("strict")
  })

  test("publish wires forks and continuations per line; branch pushes never move the main wiring", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway()

    // Main root, then a branch publish with no explicit supersedes:
    // wiring supplies the fork point (the main head).
    await publishTeamObject(cwd, skill(), gw.deps)
    const fork = await publishTeamObject(
      cwd,
      skill({ id: "obj_b1", body: ALT_BODY, metadata: { branch: "alt" } }),
      gw.deps,
    )
    expect(fork.push.stored).toBe(1)
    const state = await loadTeamSyncState(cwd)
    const key = teamObjectChainKey("skill", "repo-x", "deploy-check")
    expect(state.objects.pushedHeads[key]).toBe("obj_1")
    expect(state.objects.pushedBranchHeads[key]).toEqual({ alt: "obj_b1" })

    // The wire rows show the wiring: fork superseded main; the next
    // branch version supersedes the branch head; the next main
    // version still supersedes the main head.
    const pushed = gw.calls
      .filter((call) => call.path.endsWith("/v1/team-objects/push"))
      .flatMap((call) => call.body.objects as TeamObjectWire[])
    expect(pushed.find((o) => o.id === "obj_b1")?.supersedes).toBe("obj_1")

    await publishTeamObject(cwd, skill({ id: "obj_b2", body: ALT_BODY, metadata: { branch: "alt" } }), gw.deps)
    await publishTeamObject(
      cwd,
      skill({
        id: "obj_2",
        body: "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nv2: also check the queue depth.",
      }),
      gw.deps,
    )
    const pushed2 = gw.calls
      .filter((call) => call.path.endsWith("/v1/team-objects/push"))
      .flatMap((call) => call.body.objects as TeamObjectWire[])
    expect(pushed2.find((o) => o.id === "obj_b2")?.supersedes).toBe("obj_b1")
    expect(pushed2.find((o) => o.id === "obj_2")?.supersedes).toBe("obj_1")
    const after = await loadTeamSyncState(cwd)
    expect(after.objects.pushedHeads[key]).toBe("obj_2")
    expect(after.objects.pushedBranchHeads[key]).toEqual({ alt: "obj_b2" })
  })

  test("unpinned, a pull carrying both heads materializes main only", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({ heads: [served(), branchHead()], nextSeq: 2 })
    const pull = await pullTeamObjects(cwd, gw.deps)
    expect(pull.pulled).toBe(1)
    const file = path.join(cwd, ".grist", "team", "skill", "deploy-check", "SKILL.md")
    expect(fs.readFileSync(file, "utf-8")).toContain("Run the smoke suite.")
    const state = await loadTeamSyncState(cwd)
    const entry = state.objects.manifest[teamObjectChainKey("skill", "repo-x", "deploy-check")]
    expect(entry?.id).toBe("obj_1")
    expect(entry?.branch).toBeUndefined()
  })

  test("a branch head arriving alone never displaces the materialized main head", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const v1 = stubGateway({ heads: [served()], nextSeq: 1 })
    await pullTeamObjects(cwd, v1.deps)
    const v2 = stubGateway({ heads: [branchHead()], nextSeq: 2 })
    const pull = await pullTeamObjects(cwd, v2.deps)
    expect(pull.pulled).toBe(0)
    const file = path.join(cwd, ".grist", "team", "skill", "deploy-check", "SKILL.md")
    expect(fs.readFileSync(file, "utf-8")).toContain("Run the smoke suite.")
  })

  test("pinned, the branch head materializes; a later main head does not displace it", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const state = await loadTeamSyncState(cwd)
    state.objects.branchPins = { skill: "alt" }
    await saveTeamSyncState(cwd, state)

    const gw = stubGateway({ heads: [served(), branchHead()], nextSeq: 2 })
    const pull = await pullTeamObjects(cwd, gw.deps)
    expect(pull.pulled).toBe(1)
    const file = path.join(cwd, ".grist", "team", "skill", "deploy-check", "SKILL.md")
    expect(fs.readFileSync(file, "utf-8")).toContain("alt: skip the queue check.")
    const after = await loadTeamSyncState(cwd)
    const entry = after.objects.manifest[teamObjectChainKey("skill", "repo-x", "deploy-check")]
    expect(entry?.id).toBe("obj_b1")
    expect(entry?.branch).toBe("alt")

    // Main advances; the pinned repo's disk stays on the branch.
    const v2 = stubGateway({
      heads: [
        served({
          id: "obj_2",
          body: "---\nname: deploy-check\ndescription: Pre-deploy verification\n---\nv2: also check the queue depth.",
          supersedes: "obj_1",
          seq: 3,
        }),
      ],
      nextSeq: 3,
    })
    const pull2 = await pullTeamObjects(cwd, v2.deps)
    expect(pull2.pulled).toBe(0)
    expect(fs.readFileSync(file, "utf-8")).toContain("alt: skip the queue check.")
  })
})

describe("actor policy objects (S-UNI5)", () => {
  function policy(overrides?: Partial<TeamObjectWire>): TeamObjectWire {
    return {
      id: "pol_1",
      kind: "actor_policy",
      container: "repo-x",
      name: "actor-policy",
      body: JSON.stringify({ version: 1, deny: ["fixer"], metered_cap_usd: 5 }),
      metadata: {},
      supersedes: null,
      ...overrides,
    }
  }

  test("buildActorPolicyObject takes the canonical name and keeps the body verbatim", () => {
    const built = buildActorPolicyObject({
      content: JSON.stringify({ deny: ["fixer"] }),
      container: "repo-x",
      id: "pol_9",
    })
    expect(built.kind).toBe("actor_policy")
    expect(built.name).toBe("actor-policy")
    expect(built.body).toBe(JSON.stringify({ deny: ["fixer"] }))
    expect(built.supersedes).toBeNull()
  })

  test("validateTeamObject mirrors the gateway's policy admission", () => {
    expect(validateTeamObject(policy())).toBeUndefined()
    expect(validateTeamObject(policy({ name: "other-policy" }))).toBe("invalid_policy_name")
    expect(validateTeamObject(policy({ body: "not json" }))).toBe("invalid_schema")
    expect(validateTeamObject(policy({ body: JSON.stringify({ deny: ["fixer", "fixer"] }) }))).toBe("invalid_schema")
    expect(validateTeamObject(policy({ body: JSON.stringify({ metered_cap_usd: -1 }) }))).toBe("invalid_schema")
    expect(validateTeamObject(policy({ body: "x".repeat(32 * 1024 + 1) }))).toBe("oversize")
  })

  test("a pulled policy materializes as JSON under the team mirror", async () => {
    const cwd = tempRepo()
    await setTeamMemoryEnabled(cwd, true)
    const gw = stubGateway({
      heads: [
        served({
          id: "pol_1",
          kind: "actor_policy",
          name: "actor-policy",
          body: JSON.stringify({ version: 1, deny: ["fixer"] }),
          seq: 1,
        }),
      ],
      nextSeq: 1,
    })
    const pull = await pullTeamObjects(cwd, gw.deps)
    expect(pull.pulled).toBe(1)
    const file = path.join(cwd, ".grist", "team", "actor_policy", "actor-policy.json")
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({ version: 1, deny: ["fixer"] })
    const state = await loadTeamSyncState(cwd)
    expect(state.objects.manifest[teamObjectChainKey("actor_policy", "repo-x", "actor-policy")]).toBeDefined()
  })
})
