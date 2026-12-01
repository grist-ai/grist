import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  defaultTeamObjectJournal,
  type AgentAdapter,
  type TeamObjectWire,
  type TeamSyncState,
} from "@grist-ai/logic"
import {
  actorRegistrationsJson,
  appendBuiltinActorRegistrations,
  BUILTIN_CONTAINER,
  collectActorRegistrations,
  collectBuiltinActorRegistrations,
  collectMaterializedActorRegistrations,
  formatActorRegistrations,
  mergeActorRegistrations,
  type ActorRegistration,
} from "./shared"

const ADAPTER: AgentAdapter = {
  tier: "local_cli",
  driver: "claude_code",
  cost_class: "subscription_sunk",
  capabilities: ["code.edit", "code.review"],
}

function wire(overrides?: Partial<TeamObjectWire>): TeamObjectWire {
  return {
    id: "obj_1",
    kind: "agent_definition",
    container: "repo-x",
    name: "claude-reviewer",
    body: "Review the diff.",
    metadata: { adapter: ADAPTER },
    supersedes: null,
    ...overrides,
  }
}

function state(pending: TeamObjectWire[]): TeamSyncState {
  return {
    version: 1,
    enabled: true,
    revoked: false,
    cursor: 0,
    mirror: [],
    pending: [],
    pushed: {},
    rejected: {},
    objects: { ...defaultTeamObjectJournal(), pending },
  }
}

describe("actors list collection", () => {
  test("collects agent definitions whose adapter block parses", () => {
    const registrations = collectActorRegistrations(state([wire()]))
    expect(registrations).toEqual([{ name: "claude-reviewer", container: "repo-x", adapter: ADAPTER }])
  })

  test("skips other kinds, missing adapters, and malformed adapter blocks", () => {
    const registrations = collectActorRegistrations(
      state([
        wire({ id: "obj_2", kind: "skill", name: "a-skill" }),
        wire({ id: "obj_3", name: "no-adapter", metadata: {} }),
        wire({ id: "obj_4", name: "bad-adapter", metadata: { adapter: { tier: "hosted" } } }),
      ]),
    )
    expect(registrations).toEqual([])
  })

  test("a wire superseded by another stored wire is not a live head", () => {
    const registrations = collectActorRegistrations(
      state([
        wire({ id: "obj_old", name: "claude-reviewer" }),
        wire({
          id: "obj_new",
          name: "claude-reviewer",
          metadata: { adapter: { ...ADAPTER, capabilities: ["code.edit"] } },
          supersedes: "obj_old",
        }),
      ]),
    )
    expect(registrations).toHaveLength(1)
    expect(registrations[0]?.adapter.capabilities).toEqual(["code.edit"])
  })
})

describe("actors list rendering", () => {
  test("default format is tab-separated name, driver, tier, cost class, capabilities", () => {
    const text = formatActorRegistrations(collectActorRegistrations(state([wire()])))
    expect(text).toBe("claude-reviewer\tclaude_code\tlocal_cli\tsubscription_sunk\tcode.edit,code.review")
  })

  test("empty registrations render a clear line", () => {
    expect(formatActorRegistrations([])).toBe("No external actors registered")
  })

  test("json shape carries name, container, and the adapter block", () => {
    const json = actorRegistrationsJson(collectActorRegistrations(state([wire()])))
    expect(json).toEqual({ actors: [{ name: "claude-reviewer", container: "repo-x", adapter: ADAPTER }] })
  })
})

describe("actors list materialized mirror", () => {
  function repoWithDefinition(body: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-actors-list-"))
    const definitions = path.join(dir, ".grist", "team", "agent_definition")
    fs.mkdirSync(definitions, { recursive: true })
    fs.writeFileSync(path.join(definitions, "fake-claude.md"), body)
    fs.writeFileSync(path.join(definitions, "plain-native.md"), "---\ndescription: native\n---\n\nBody.\n")
    return dir
  }

  const DEFINITION = [
    "---",
    "adapter_tier: local_cli",
    "adapter_driver: claude_code",
    "adapter_cost_class: subscription_sunk",
    "adapter_capabilities: [code.edit]",
    "---",
    "",
    "You are Claude.",
    "",
  ].join("\n")

  test("materialized definitions with adapter frontmatter are collected; native ones are not", () => {
    const registrations = collectMaterializedActorRegistrations(repoWithDefinition(DEFINITION))
    expect(registrations).toHaveLength(1)
    expect(registrations[0]?.name).toBe("fake-claude")
    expect(registrations[0]?.adapter.driver).toBe("claude_code")
    expect(registrations[0]?.adapter.capabilities).toEqual(["code.edit"])
  })

  test("merge prefers the journal registration over the same materialized chain", () => {
    const merged = mergeActorRegistrations(collectActorRegistrations(state([wire()])), [
      { name: "claude-reviewer", container: "repo-x", adapter: { ...ADAPTER, cost_class: "local_free" } },
    ])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.adapter.cost_class).toBe("subscription_sunk")
  })
})

describe("actors list built-ins", () => {
  function stubBin(commands: string[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-list-bin-"))
    for (const command of commands) {
      const file = path.join(dir, command)
      fs.writeFileSync(file, "#!/bin/sh\necho stub 0.0.0\n")
      fs.chmodSync(file, 0o755)
    }
    return dir
  }

  test("collects nothing when no actor CLI is on PATH", () => {
    const empty = stubBin([])
    expect(collectBuiltinActorRegistrations(empty)).toEqual([])
    expect(appendBuiltinActorRegistrations([], empty)).toEqual([])
  })

  test("an installed CLI appears as a built-in registration", () => {
    const bin = stubBin(["codex"])
    expect(collectBuiltinActorRegistrations(bin)).toEqual([
      {
        name: "codex",
        container: BUILTIN_CONTAINER,
        adapter: { tier: "local_cli", driver: "codex", cost_class: "subscription_sunk", capabilities: ["code.edit"] },
      },
    ])
  })

  test("a registration shadows the built-in of the same name", () => {
    const bin = stubBin(["codex"])
    const registered: ActorRegistration[] = [{ name: "codex", container: "repo-x", adapter: ADAPTER }]
    expect(appendBuiltinActorRegistrations(registered, bin)).toEqual(registered)
    expect(appendBuiltinActorRegistrations([], bin).map((registration) => registration.name)).toEqual(["codex"])
  })
})
