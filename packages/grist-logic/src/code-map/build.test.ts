import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildCodeMap } from "./build"

/**
 * The code map build: a stub graphify CLI stands in for the real
 * one (hermetic — the real CLI's extraction is its own test suite).
 * The stub writes a minimal graph.json into the target directory's
 * graphify-out, the way `graphify update` does.
 */

const GRAPH = JSON.stringify({
  nodes: [
    { id: "a", label: "alpha", community: 0 },
    { id: "b", label: "beta", community: 0 },
    { id: "c", label: "gamma", community: 1 },
  ],
  links: [
    { source: "a", target: "b" },
    { source: "b", target: "c" },
  ],
})

function stubDir(script: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-codemap-build-"))
  const stub = path.join(dir, "graphify-stub")
  fs.writeFileSync(stub, script.join("\n"))
  fs.chmodSync(stub, 0o755)
  return dir
}

const GOOD_STUB = [
  "#!/bin/sh",
  'dir="$2"',
  'mkdir -p "$dir/graphify-out"',
  `cat > "$dir/graphify-out/graph.json" <<'EOF'`,
  GRAPH,
  "EOF",
  "echo built",
]

describe("buildCodeMap", () => {
  test("a successful build reports the graph's counts", async () => {
    const dir = stubDir(GOOD_STUB)
    const project = path.join(dir, "project")
    fs.mkdirSync(project)
    const result = await buildCodeMap({ directory: project, command: path.join(dir, "graphify-stub") })
    expect(result).toEqual({
      ok: true,
      graphPath: path.join(project, "graphify-out", "graph.json"),
      nodes: 3,
      edges: 2,
      communities: 2,
    })
  })

  test("a missing graphify CLI is a plain-language refusal, not a crash", async () => {
    const dir = stubDir(GOOD_STUB)
    const result = await buildCodeMap({ directory: dir, command: path.join(dir, "no-such-binary") })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain("not installed")
  })

  test("a failing build surfaces the CLI's own output tail", async () => {
    const dir = stubDir(["#!/bin/sh", 'echo "extraction exploded" >&2', "exit 3"])
    const result = await buildCodeMap({ directory: dir, command: path.join(dir, "graphify-stub") })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain("exit 3")
      expect(result.error).toContain("extraction exploded")
    }
  })

  test("a second build for the same directory is refused while one runs", async () => {
    const dir = stubDir(["#!/bin/sh", "sleep 2", ...GOOD_STUB.slice(1)])
    const project = path.join(dir, "project")
    fs.mkdirSync(project)
    const command = path.join(dir, "graphify-stub")
    const first = buildCodeMap({ directory: project, command })
    const second = await buildCodeMap({ directory: project, command })
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.error).toContain("already running")
    expect((await first).ok).toBe(true)
  })
})
