import fs from "node:fs"
import path from "node:path"
import { extractCodeMap } from "./extract.js"
import { loadGraphifyDocument } from "./graphify.js"

/**
 * Building the code map (the write side of the code-map provider):
 * Grist's own native extraction pass over the project — files,
 * symbols, imports and calls, extracted in process with no
 * external tool, no API keys and no cost — written to
 * `graphify-out/graph.json` in the NetworkX node-link format the
 * provider reads. See extract.ts for what the pass recovers and
 * its limits.
 *
 * One build per directory at a time: a second call while one is in
 * flight is refused rather than queued, because two writers to the
 * same graphify-out would corrupt each other's output.
 */

export type CodeMapBuildResult =
  | { ok: true; graphPath: string; nodes: number; edges: number; communities: number }
  | { ok: false; error: string }

const inFlight = new Set<string>()

export async function buildCodeMap(input: { directory: string }): Promise<CodeMapBuildResult> {
  const directory = input.directory
  if (inFlight.has(directory))
    return { ok: false, error: "A code map build is already running for this project" }
  inFlight.add(directory)
  try {
    return runBuild(directory)
  } finally {
    inFlight.delete(directory)
  }
}

function runBuild(directory: string): CodeMapBuildResult {
  const graphPath =
    process.env.GRIST_GRAPHIFY_PATH ?? path.join(directory, "graphify-out", "graph.json")
  let extracted: ReturnType<typeof extractCodeMap>
  try {
    extracted = extractCodeMap(directory)
  } catch (error) {
    return {
      ok: false,
      error: `The code map build failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  try {
    fs.mkdirSync(path.dirname(graphPath), { recursive: true })
    fs.writeFileSync(graphPath, JSON.stringify(extracted.document, null, 2))
  } catch (error) {
    return {
      ok: false,
      error: `The code map could not be written at ${graphPath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const graph = loadGraphifyDocument(extracted.document)
  const communities = new Set<number>()
  for (const node of graph.nodes.values()) if (node.community !== undefined) communities.add(node.community)
  return { ok: true, graphPath, nodes: graph.nodes.size, edges: graph.edges.length, communities: communities.size }
}
