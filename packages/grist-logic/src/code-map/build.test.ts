import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildCodeMap } from "./build"
import { loadGraphifyDocument, type GraphifyDocument } from "./graphify"

/**
 * The native code map build: fixture projects on disk, extracted in
 * process. The assertions pin the shape the provider and the app
 * consume — files, symbols, contains/imports/calls edges,
 * communities — not the extractor's internals.
 */

function project(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grist-codemap-build-"))
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text)
  }
  return dir
}

function builtGraph(dir: string): GraphifyDocument {
  return JSON.parse(fs.readFileSync(path.join(dir, "graphify-out", "graph.json"), "utf8"))
}

describe("buildCodeMap (native)", () => {
  test("a JS project: files, functions, contains and same-file calls", async () => {
    const dir = project({
      "calc.js": [
        "function add(a, b) {",
        "  return a + b",
        "}",
        "function run() {",
        "  return add(1, 2)",
        "}",
        "",
      ].join("\n"),
    })
    const result = await buildCodeMap({ directory: dir })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.nodes).toBe(3) // calc.js + add + run
    const graph = loadGraphifyDocument(builtGraph(dir))
    const relations = graph.edges.map((e) => `${e.source} ${e.target} ${e.relation}`).sort()
    expect(relations).toContain("calc_js calc_js_add contains")
    expect(relations).toContain("calc_js calc_js_run contains")
    expect(relations).toContain("calc_js_run calc_js_add calls")
    expect(result.communities).toBeGreaterThanOrEqual(1)
  })

  test("cross-file imports resolve, and imported names carry calls", async () => {
    const dir = project({
      "math.js": ["export function double(x) {", "  return x * 2", "}", ""].join("\n"),
      "main.js": [
        'import { double } from "./math.js"',
        "function go() {",
        "  return double(21)",
        "}",
        "",
      ].join("\n"),
    })
    const result = await buildCodeMap({ directory: dir })
    expect(result.ok).toBe(true)
    const graph = loadGraphifyDocument(builtGraph(dir))
    const relations = graph.edges.map((e) => `${e.source} ${e.target} ${e.relation}`)
    expect(relations).toContain("main_js math_js imports")
    expect(relations).toContain("main_js_go math_js_double calls")
  })

  test("a Python project: defs, classes, methods, from-import calls", async () => {
    const dir = project({
      "shapes.py": [
        "class Shape:",
        "    def area(self):",
        "        return 0",
        "",
        "def unit():",
        "    return Shape()",
        "",
      ].join("\n"),
      "app.py": ["from shapes import unit", "", "def main():", "    return unit()", ""].join("\n"),
    })
    const result = await buildCodeMap({ directory: dir })
    expect(result.ok).toBe(true)
    const graph = loadGraphifyDocument(builtGraph(dir))
    const relations = graph.edges.map((e) => `${e.source} ${e.target} ${e.relation}`)
    expect(relations).toContain("app_py shapes_py imports")
    expect(relations).toContain("app_py_main shapes_py_unit calls")
    expect(relations).toContain("shapes_py shapes_py_shape contains")
    expect(relations).toContain("shapes_py shapes_py_shape_area contains")
  })

  test("an empty directory builds an empty graph, not an error", async () => {
    const dir = project({})
    const result = await buildCodeMap({ directory: dir })
    expect(result).toEqual({
      ok: true,
      graphPath: path.join(dir, "graphify-out", "graph.json"),
      nodes: 0,
      edges: 0,
      communities: 0,
    })
  })

  test("a rebuild is idempotent: the same tree gives the same graph", async () => {
    const dir = project({
      "a.ts": ["export const f = (x: number) => x + 1", "export function g() {", "  return f(1)", "}", ""].join(
        "\n",
      ),
    })
    const first = await buildCodeMap({ directory: dir })
    const firstGraph = fs.readFileSync(path.join(dir, "graphify-out", "graph.json"), "utf8")
    const second = await buildCodeMap({ directory: dir })
    const secondGraph = fs.readFileSync(path.join(dir, "graphify-out", "graph.json"), "utf8")
    expect(first.ok && second.ok).toBe(true)
    expect(secondGraph).toBe(firstGraph)
  })
})
