import { describe, expect, test } from "bun:test"
import path from "path"
import { fileURLToPath } from "url"
import { scoreRetrieval } from "./bakeoff"
import { createGraphifyProvider } from "./graphify-provider"
import { loadGraphifyDocument, resolveSeeds, walkSubgraph } from "./graphify.js"
import { estimateTokens, formatSubgraph } from "./minimize.js"
import fixture from "./fixtures/mini-graph.json"

const fixturePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mini-graph.json")

describe("code-map graphify", () => {
  const graph = loadGraphifyDocument(fixture)

  test("loads nodes and undirected adjacency", () => {
    expect(graph.nodes.size).toBe(7)
    expect(graph.edges.length).toBe(6)
    expect(graph.adj.get("fn:login")?.has("fn:verifyToken")).toBe(true)
    expect(graph.adj.get("fn:verifyToken")?.has("fn:login")).toBe(true)
  })

  test("resolveSeeds matches label and file", () => {
    expect(resolveSeeds(graph, "fn:login")).toEqual(["fn:login"])
    expect(resolveSeeds(graph, "login")[0]).toBe("fn:login")
    expect(resolveSeeds(graph, "auth.ts").length).toBeGreaterThan(0)
  })

  test("walkSubgraph stays within hop budget", () => {
    const sub = walkSubgraph(graph, { seed: "login", hops: 1 })
    expect(sub).toBeDefined()
    expect(sub!.nodes.some((n) => n.id === "fn:login")).toBe(true)
    expect(sub!.nodes.some((n) => n.id === "fn:createSession")).toBe(true)
    // query is 2 hops from login — not in 1-hop set
    expect(sub!.nodes.some((n) => n.id === "fn:query")).toBe(false)
  })

  test("formatSubgraph includes marker and respects budget", () => {
    const sub = walkSubgraph(graph, { seed: "login", hops: 2 })!
    const text = formatSubgraph(sub)
    expect(text).toContain("[grist:code-map]")
    expect(text).toContain("## Nodes")
    expect(estimateTokens(text)).toBeGreaterThan(0)
    const tiny = formatSubgraph(sub, 80)
    expect(tiny.length).toBeLessThanOrEqual(120)
    expect(tiny).toContain("truncated")
  })
})

describe("code-map bake-off scoring", () => {
  test("scores retrieval hit rate against expect needles", async () => {
    const provider = createGraphifyProvider({ graphPath: fixturePath })
    const status = await provider.status()
    expect(status.available).toBe(true)

    const result = await scoreRetrieval(provider, {
      id: "login-blast",
      query: "login",
      expect: ["createSession", "verifyToken"],
      hops: 1,
    })
    expect(result.hitRate).toBe(1)
    expect(result.nodeCount).toBeGreaterThan(0)
    expect(result.promptTokensEst).toBeGreaterThan(0)
  })

  test("misses when expect outside subgraph", async () => {
    const provider = createGraphifyProvider({ graphPath: fixturePath })
    const result = await scoreRetrieval(provider, {
      id: "login-db",
      query: "login",
      expect: ["fn:query"],
      hops: 1,
    })
    expect(result.hitRate).toBe(0)
    expect(result.misses).toContain("fn:query")
  })
})

describe("rankContextNodes", () => {
  test("orders by graph degree (blast radius), stable on ties", async () => {
    const { loadGraphifyDocument, rankContextNodes } = await import("./graphify.js")
    const doc = (await import("./fixtures/mini-graph.json")).default
    const graph = loadGraphifyDocument(doc as never)
    // degrees: fn:login=3, fn:createSession=3, fn:query=2, fn:verifyToken=1
    const ranked = rankContextNodes(graph, ["fn:verifyToken", "fn:query", "fn:login", "fn:createSession"])
    expect(ranked[0]).toBe("fn:login")
    expect(ranked.indexOf("fn:createSession")).toBeLessThan(ranked.indexOf("fn:query"))
    expect(ranked[ranked.length - 1]).toBe("fn:verifyToken")
  })
})

describe("summarizeGraph", () => {
  test("counts and ranks landmarks by degree", async () => {
    const { loadGraphifyDocument, summarizeGraph } = await import("./graphify.js")
    const summary = summarizeGraph(loadGraphifyDocument(fixture as never))
    expect(summary.nodes).toBeGreaterThan(0)
    expect(summary.edges).toBeGreaterThan(0)
    expect(summary.top.length).toBeGreaterThan(0)
    const degrees = summary.top.map((row) => row.degree)
    expect(degrees).toEqual([...degrees].toSorted((a, b) => b - a))
  })
})

describe("buildDisplayGraph", () => {
  // Two communities around two hubs, plus a low-degree tail node in a
  // third community that a tight limit must cut.
  const doc = {
    directed: false,
    nodes: [
      { id: "hub:a", label: "hubA", community: 1 },
      { id: "hub:b", label: "hubB", community: 2 },
      { id: "a:1", label: "a1", community: 1 },
      { id: "a:2", label: "a2", community: 1 },
      { id: "b:1", label: "b1", community: 2 },
      { id: "b:2", label: "b2", community: 2 },
      { id: "tail", label: "tail", community: 3 },
    ],
    links: [
      { source: "hub:a", target: "a:1", relation: "calls" },
      { source: "hub:a", target: "a:2", relation: "calls" },
      { source: "hub:a", target: "hub:b", relation: "calls" },
      { source: "hub:b", target: "b:1", relation: "calls" },
      { source: "hub:b", target: "b:2", relation: "calls" },
      { source: "a:1", target: "tail", relation: "calls" },
    ],
  }

  test("loader captures community ids", () => {
    const graph = loadGraphifyDocument(doc as never)
    expect(graph.nodes.get("hub:a")?.community).toBe(1)
    expect(graph.nodes.get("tail")?.community).toBe(3)
  })

  test("selects the most-connected nodes up to the limit, landmarks first", async () => {
    const { buildDisplayGraph } = await import("./graphify.js")
    const display = buildDisplayGraph(loadGraphifyDocument(doc as never), 4)
    expect(display.nodes.length).toBe(4)
    expect(display.nodes[0]!.id).toBe("hub:a")
    expect(display.nodes.map((node) => node.id)).not.toContain("tail")
    expect(display.totalNodes).toBe(7)
    expect(display.totalEdges).toBe(6)
    expect(display.communities).toBe(3)
  })

  test("edges stay inside the selection and positions land in the unit square", async () => {
    const { buildDisplayGraph } = await import("./graphify.js")
    const display = buildDisplayGraph(loadGraphifyDocument(doc as never), 4)
    const ids = new Set(display.nodes.map((node) => node.id))
    for (const edge of display.edges) {
      expect(ids.has(edge.source)).toBe(true)
      expect(ids.has(edge.target)).toBe(true)
    }
    for (const node of display.nodes) {
      expect(Number.isFinite(node.x)).toBe(true)
      expect(Number.isFinite(node.y)).toBe(true)
      expect(node.x).toBeGreaterThanOrEqual(0)
      expect(node.x).toBeLessThanOrEqual(1)
      expect(node.y).toBeGreaterThanOrEqual(0)
      expect(node.y).toBeLessThanOrEqual(1)
    }
  })

  test("layout is deterministic", async () => {
    const { buildDisplayGraph } = await import("./graphify.js")
    const graph = loadGraphifyDocument(doc as never)
    expect(buildDisplayGraph(graph)).toEqual(buildDisplayGraph(graph))
  })
})
