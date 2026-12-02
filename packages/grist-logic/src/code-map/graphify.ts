import type { Confidence, MapEdge, MapNode, QueryInput, Subgraph } from "./types.js"

/** NetworkX node-link JSON as emitted by Graphify (`graph.json`). */
export type GraphifyDocument = {
  directed?: boolean
  multigraph?: boolean
  graph?: Record<string, unknown>
  nodes?: Array<Record<string, unknown>>
  links?: Array<Record<string, unknown>>
  edges?: Array<Record<string, unknown>>
}

export type LoadedGraph = {
  nodes: Map<string, MapNode>
  /** adjacency undirected for blast-radius style walks */
  adj: Map<string, Set<string>>
  edges: MapEdge[]
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value
  if (typeof value === "number") return String(value)
}

function confidenceOf(value: unknown): Confidence {
  if (value === "EXTRACTED" || value === "INFERRED" || value === "AMBIGUOUS") return value
  return "unknown"
}

export function loadGraphifyDocument(doc: GraphifyDocument): LoadedGraph {
  const nodes = new Map<string, MapNode>()
  for (const raw of doc.nodes ?? []) {
    const id = asString(raw.id)
    if (!id) continue
    nodes.set(id, {
      id,
      label: asString(raw.label) ?? id,
      kind: asString(raw.kind) ?? asString(raw.type),
      sourceFile: asString(raw.source_file) ?? asString(raw.sourceFile) ?? asString(raw.file),
      fileType: asString(raw.file_type) ?? asString(raw.fileType),
      community: typeof raw.community === "number" ? raw.community : undefined,
    })
  }

  const rawEdges = doc.links ?? doc.edges ?? []
  const edges: MapEdge[] = []
  const adj = new Map<string, Set<string>>()

  const link = (a: string, b: string) => {
    let set = adj.get(a)
    if (!set) {
      set = new Set()
      adj.set(a, set)
    }
    set.add(b)
  }

  for (const raw of rawEdges) {
    const source = asString(raw.source) ?? asString(raw.from)
    const target = asString(raw.target) ?? asString(raw.to)
    if (!source || !target) continue
    if (!nodes.has(source) || !nodes.has(target)) continue
    edges.push({
      source,
      target,
      relation: asString(raw.relation) ?? asString(raw.type) ?? "related",
      confidence: confidenceOf(raw.confidence),
    })
    link(source, target)
    link(target, source)
  }

  return { nodes, adj, edges }
}

/** Find node ids whose id, label, or sourceFile matches the seed (case-insensitive). */
export function resolveSeeds(graph: LoadedGraph, seed: string): string[] {
  const needle = seed.trim().toLowerCase()
  if (!needle) return []
  if (graph.nodes.has(seed)) return [seed]

  const hits: string[] = []
  for (const node of graph.nodes.values()) {
    if (
      node.id.toLowerCase().includes(needle) ||
      node.label.toLowerCase().includes(needle) ||
      (node.sourceFile && node.sourceFile.toLowerCase().includes(needle))
    ) {
      hits.push(node.id)
    }
  }
  return hits
}

export function walkSubgraph(
  graph: LoadedGraph,
  input: QueryInput,
): Subgraph | undefined {
  const seeds = resolveSeeds(graph, input.seed)
  if (seeds.length === 0) return undefined

  const hops = input.hops ?? 2
  const maxNodes = input.maxNodes ?? 40
  const seed = seeds[0]!
  const seen = new Set<string>([seed])
  let frontier = [seed]

  for (let depth = 0; depth < hops; depth++) {
    const next: string[] = []
    for (const id of frontier) {
      for (const nb of graph.adj.get(id) ?? []) {
        if (seen.has(nb)) continue
        seen.add(nb)
        next.push(nb)
        if (seen.size >= maxNodes) break
      }
      if (seen.size >= maxNodes) break
    }
    frontier = next
    if (seen.size >= maxNodes || frontier.length === 0) break
  }

  const nodes = rankContextNodes(graph, [...seen]).flatMap((id) => {
    const node = graph.nodes.get(id)
    return node ? [node] : []
  })
  const edges = graph.edges.filter((e) => seen.has(e.source) && seen.has(e.target))

  return { seed, hops, nodes, edges }
}

export function searchNodes(graph: LoadedGraph, query: string, limit = 20): MapNode[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const scored: Array<{ node: MapNode; score: number }> = []
  for (const node of graph.nodes.values()) {
    const label = node.label.toLowerCase()
    const id = node.id.toLowerCase()
    const file = (node.sourceFile ?? "").toLowerCase()
    let score = 0
    if (label === needle || id === needle) score = 3
    else if (label.includes(needle) || id.includes(needle)) score = 2
    else if (file.includes(needle)) score = 1
    if (score > 0) scored.push({ node, score })
  }
  return scored
    .toSorted((a, b) => b.score - a.score || a.node.label.localeCompare(b.node.label))
    .slice(0, limit)
    .map((row) => row.node)
}

/**
 * Rank context nodes for escalation packing (the deferred `rankContextNodes`
 * from the v2 migration): order by graph degree — blast radius — descending,
 * so a token-capped subgraph leads with the most-connected nodes. Ties keep
 * discovery order (stable).
 */
export function rankContextNodes(graph: LoadedGraph, ids: string[]): string[] {
  return ids
    .map((id, index) => ({ id, index, degree: graph.adj.get(id)?.size ?? 0 }))
    .toSorted((a, b) => b.degree - a.degree || a.index - b.index)
    .map((row) => row.id)
}

export type GraphSummary = {
  nodes: number
  edges: number
  /** Most-connected nodes first — the map's landmarks. */
  top: { id: string; label: string; degree: number }[]
}

/** Whole-graph summary for the D5 code-map panel: counts + landmark nodes. */
export function summarizeGraph(graph: LoadedGraph, limit = 8): GraphSummary {
  const top = [...graph.nodes.values()]
    .map((node) => ({ id: node.id, label: node.label, degree: graph.adj.get(node.id)?.size ?? 0 }))
    .toSorted((a, b) => b.degree - a.degree || a.label.localeCompare(b.label))
    .slice(0, limit)
  return { nodes: graph.nodes.size, edges: graph.edges.length, top }
}

export type DisplayGraphNode = {
  id: string
  label: string
  degree: number
  /** Graphify community id; -1 when the graph assigns none. */
  community: number
  /** Laid-out position, normalized to [0, 1] on both axes. */
  x: number
  y: number
}

export type DisplayGraph = {
  totalNodes: number
  totalEdges: number
  /** Distinct communities in the whole graph. */
  communities: number
  nodes: DisplayGraphNode[]
  edges: { source: string; target: string }[]
}

const DISPLAY_EDGE_CAP = 3000
const LAYOUT_ITERATIONS = 250

/**
 * The bounded subgraph the code-map scene draws: the most-connected
 * `limit` nodes (default 300), the edges among them, and a layout.
 *
 * Layout is deterministic — no randomness anywhere — so the same
 * graph always serves the same picture (and renders stable snaps).
 * Nodes start on golden-angle spirals around per-community centers,
 * then relax under a bounded ForceAtlas2-style pass (degree-weighted
 * repulsion, linear edge attraction, linear cooling), and the
 * result is fit into the unit square.
 */
export function buildDisplayGraph(graph: LoadedGraph, limit = 300): DisplayGraph {
  const ranked = [...graph.nodes.values()]
    .map((node) => ({ node, degree: graph.adj.get(node.id)?.size ?? 0 }))
    .toSorted((a, b) => b.degree - a.degree || a.node.label.localeCompare(b.node.label) || a.node.id.localeCompare(b.node.id))
  const selected = ranked.slice(0, Math.max(0, limit))
  const selectedIDs = new Set(selected.map((row) => row.node.id))

  const seenPairs = new Set<string>()
  const edges = graph.edges
    .filter((edge) => selectedIDs.has(edge.source) && selectedIDs.has(edge.target) && edge.source !== edge.target)
    .filter((edge) => {
      const key = edge.source < edge.target ? `${edge.source} ${edge.target}` : `${edge.target} ${edge.source}`
      if (seenPairs.has(key)) return false
      seenPairs.add(key)
      return true
    })
    .toSorted(
      (a, b) =>
        (graph.adj.get(b.source)?.size ?? 0) +
          (graph.adj.get(b.target)?.size ?? 0) -
          ((graph.adj.get(a.source)?.size ?? 0) + (graph.adj.get(a.target)?.size ?? 0)) ||
        a.source.localeCompare(b.source) ||
        a.target.localeCompare(b.target),
    )
    .slice(0, DISPLAY_EDGE_CAP)
    .map((edge) => ({ source: edge.source, target: edge.target }))

  const communities = new Set<number>()
  for (const node of graph.nodes.values()) {
    if (node.community !== undefined) communities.add(node.community)
  }

  // Group the selection by community; biggest groups get the most
  // central spiral slots.
  const groups = new Map<number, typeof selected>()
  for (const row of selected) {
    const key = row.node.community ?? -1
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  const orderedGroups = [...groups.entries()].toSorted(
    (a, b) => b[1].length - a[1].length || a[1][0]!.node.label.localeCompare(b[1][0]!.node.label),
  )

  const golden = Math.PI * (3 - Math.sqrt(5))
  const positions = new Map<string, { x: number; y: number }>()
  orderedGroups.forEach(([, rows], groupIndex) => {
    const centerAngle = groupIndex * golden
    const centerRadius = orderedGroups.length <= 1 ? 0 : 0.34 * Math.sqrt((groupIndex + 0.5) / orderedGroups.length)
    const cx = 0.5 + centerRadius * Math.cos(centerAngle)
    const cy = 0.5 + centerRadius * Math.sin(centerAngle)
    const spread = 0.045 + 0.02 * Math.sqrt(rows.length)
    rows.forEach((row, index) => {
      const angle = index * golden
      const radius = spread * Math.sqrt((index + 0.5) / rows.length)
      positions.set(row.node.id, { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) })
    })
  })

  // Bounded force relaxation over the selection only, ForceAtlas2-
  // style: repulsion weighted by both endpoints' degrees (hubs push
  // hard, leaves barely push at all — a plain Fruchterman-Reingold
  // pass collapses a dense code graph into one ball), linear edge
  // attraction, and a whisper of gravity so near-isolated nodes do
  // not drift to the corners. Displacements accumulate per iteration
  // in selection order — fixed order, fixed iteration count, no RNG:
  // the layout is a pure function of the graph.
  const ids = selected.map((row) => row.node.id)
  const indexOf = new Map(ids.map((id, index) => [id, index]))
  const xs = ids.map((id) => positions.get(id)!.x)
  const ys = ids.map((id) => positions.get(id)!.y)
  const pairs = edges.flatMap((edge) => {
    const a = indexOf.get(edge.source)
    const b = indexOf.get(edge.target)
    return a !== undefined && b !== undefined ? [[a, b] as const] : []
  })
  const n = ids.length
  if (n > 1) {
    const masses = selected.map((row) => row.degree + 1)
    const meanMass = masses.reduce((sum, mass) => sum + mass, 0) / n
    const massNorm = meanMass * meanMass
    const dispX = new Array<number>(n).fill(0)
    const dispY = new Array<number>(n).fill(0)
    for (let iteration = 0; iteration < LAYOUT_ITERATIONS; iteration++) {
      const temperature = 0.05 * (1 - iteration / LAYOUT_ITERATIONS) + 0.003
      dispX.fill(0)
      dispY.fill(0)
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const dx = xs[i]! - xs[j]!
          const dy = ys[i]! - ys[j]!
          const dist = Math.max(Math.hypot(dx, dy), 0.0001)
          const force = (0.02 * masses[i]! * masses[j]!) / massNorm / dist
          const fx = (dx / dist) * force
          const fy = (dy / dist) * force
          dispX[i] += fx
          dispY[i] += fy
          dispX[j] -= fx
          dispY[j] -= fy
        }
      }
      for (const [a, b] of pairs) {
        const dx = xs[a]! - xs[b]!
        const dy = ys[a]! - ys[b]!
        const dist = Math.max(Math.hypot(dx, dy), 0.0001)
        const fx = dx * 0.9
        const fy = dy * 0.9
        dispX[a] -= fx
        dispY[a] -= fy
        dispX[b] += fx
        dispY[b] += fy
      }
      for (let i = 0; i < n; i++) {
        dispX[i] += (0.5 - xs[i]!) * 0.05
        dispY[i] += (0.5 - ys[i]!) * 0.05
        const len = Math.max(Math.hypot(dispX[i]!, dispY[i]!), 0.0001)
        const step = Math.min(len, temperature)
        xs[i] += (dispX[i]! / len) * step
        ys[i] += (dispY[i]! / len) * step
      }
    }
  }

  // Fit into the unit square with one uniform scale, centered —
  // but fit the 2nd–98th percentile span, not the extremes: a few
  // near-isolated stragglers otherwise stretch the frame and crush
  // the connected core into a ball. Outliers clamp to the frame.
  const bound = (values: number[], q: number) => {
    const sorted = [...values].toSorted((a, b) => a - b)
    return sorted[Math.min(n - 1, Math.max(0, Math.floor(q * (n - 1))))]!
  }
  const minX = n > 0 ? bound(xs, 0.02) : 0
  const maxX = n > 0 ? bound(xs, 0.98) : 1
  const minY = n > 0 ? bound(ys, 0.02) : 0
  const maxY = n > 0 ? bound(ys, 0.98) : 1
  const span = Math.max(maxX - minX, maxY - minY, 0.0001)
  const scale = 0.94 / span
  const offsetX = 0.5 - ((minX + maxX) / 2) * scale
  const offsetY = 0.5 - ((minY + maxY) / 2) * scale
  const fit = (value: number) => Math.round(Math.min(0.98, Math.max(0.02, value)) * 10000) / 10000

  return {
    totalNodes: graph.nodes.size,
    totalEdges: graph.edges.length,
    communities: communities.size,
    nodes: selected.map((row, index) => ({
      id: row.node.id,
      label: row.node.label,
      degree: row.degree,
      community: row.node.community ?? -1,
      x: fit(xs[index]! * scale + offsetX),
      y: fit(ys[index]! * scale + offsetY),
    })),
    edges,
  }
}
