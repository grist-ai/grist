import { describe, expect, test } from "bun:test"
import type { ActorCliDetection } from "@grist-ai/logic"
import { actorDetectionsJson, formatActorDetection, formatActorDetections } from "./shared"

function detection(overrides?: Partial<ActorCliDetection>): ActorCliDetection {
  return {
    driver: "claude_code",
    command: "claude",
    installed: true,
    version: "2.1.0 (Claude Code)",
    login: "not_checked",
    ...overrides,
  }
}

describe("actors detect rendering", () => {
  test("installed with a version renders command, state, version, and unchecked login", () => {
    expect(formatActorDetection(detection())).toBe("claude\tinstalled\t2.1.0 (Claude Code)\tlogin: not checked")
  })

  test("installed without a probed version renders a dash", () => {
    expect(formatActorDetection(detection({ version: undefined }))).toBe("claude\tinstalled\t-\tlogin: not checked")
  })

  test("not installed renders the honest state and never claims a login", () => {
    const line = formatActorDetection(
      detection({ driver: "codex", command: "codex", installed: false, version: undefined }),
    )
    expect(line).toBe("codex\tnot installed\t-\tlogin: not checked")
    expect(line).not.toContain("logged in")
  })

  test("a full sweep renders one line per known CLI", () => {
    const text = formatActorDetections([
      detection(),
      detection({ driver: "codex", command: "codex", installed: false, version: undefined }),
    ])
    expect(text.split("\n")).toHaveLength(2)
  })

  test("json shape carries the detection records verbatim", () => {
    const json = actorDetectionsJson([detection({ installed: false, version: undefined })])
    expect(json).toEqual({
      actors: [{ driver: "claude_code", command: "claude", installed: false, login: "not_checked" }],
    })
  })
})
