import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { loadGraphifyDocument, type GraphifyDocument } from "./graphify.js"

/**
 * Building the code map (the write side of the Graphify provider):
 * run the graphify CLI's code pass over the project —
 * `graphify update <directory>` — which re-extracts the code files
 * and rewrites `graphify-out/graph.json`. The code pass is a local
 * AST extraction: no LLM, no API keys, no cost (semantic extraction
 * of docs and papers stays with the assistant-driven flow, and the
 * CLI itself says so). This is what lets the app build its map
 * without a terminal.
 *
 * One build per directory at a time: a second call while one is in
 * flight is refused rather than queued, because two writers to the
 * same graphify-out would corrupt each other's output.
 */

export type CodeMapBuildResult =
  | { ok: true; graphPath: string; nodes: number; edges: number; communities: number }
  | { ok: false; error: string }

const BUILD_TIMEOUT_MS = 30 * 60 * 1000
const OUTPUT_TAIL = 4000

const inFlight = new Set<string>()

export async function buildCodeMap(input: {
  directory: string
  /** The graphify executable: a name on PATH or a path. Defaults to
   * `GRIST_GRAPHIFY_BIN` or `graphify`. Tests pass a stub. */
  command?: string
  timeoutMs?: number
}): Promise<CodeMapBuildResult> {
  const directory = input.directory
  if (inFlight.has(directory))
    return { ok: false, error: "A code map build is already running for this project" }
  inFlight.add(directory)
  try {
    return await runBuild(input)
  } finally {
    inFlight.delete(directory)
  }
}

async function runBuild(input: { directory: string; command?: string; timeoutMs?: number }): Promise<CodeMapBuildResult> {
  const directory = input.directory
  const command = input.command ?? process.env.GRIST_GRAPHIFY_BIN ?? "graphify"
  const run = await collect(command, ["update", directory], directory, input.timeoutMs ?? BUILD_TIMEOUT_MS)
  if (run.spawnError) {
    if ((run.spawnError as NodeJS.ErrnoException).code === "ENOENT")
      return {
        ok: false,
        error:
          "The graphify CLI is not installed on this machine, so the code map cannot be built here. Install graphify and try again — the build itself is a local code pass with no API cost.",
      }
    return { ok: false, error: `The code map build could not start: ${run.spawnError.message}` }
  }
  if (run.timedOut)
    return { ok: false, error: "The code map build timed out and was stopped — the project may be too large for one pass" }
  if (run.code !== 0) {
    const tail = (run.stderr || run.stdout).trim().slice(-OUTPUT_TAIL)
    return { ok: false, error: `The code map build failed (exit ${run.code ?? "unknown"})${tail ? `: ${tail}` : ""}` }
  }
  const graphPath = process.env.GRIST_GRAPHIFY_PATH ?? path.join(directory, "graphify-out", "graph.json")
  let doc: GraphifyDocument
  try {
    doc = JSON.parse(fs.readFileSync(graphPath, "utf8")) as GraphifyDocument
  } catch {
    return { ok: false, error: `The build finished but no readable graph was written at ${graphPath}` }
  }
  const graph = loadGraphifyDocument(doc)
  const communities = new Set<number>()
  for (const node of graph.nodes.values()) if (node.community !== undefined) communities.add(node.community)
  return { ok: true, graphPath, nodes: graph.nodes.size, edges: graph.edges.length, communities: communities.size }
}

function collect(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string; spawnError?: Error; timedOut?: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: process.env })
    let stdout = ""
    let stderr = ""
    let settled = false
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
    }, timeoutMs)
    const done = (value: { code: number | null; stdout: string; stderr: string; spawnError?: Error; timedOut?: boolean }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(-OUTPUT_TAIL * 2)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-OUTPUT_TAIL * 2)
    })
    child.on("error", (error) => done({ code: null, stdout, stderr, spawnError: error }))
    child.on("close", (code) => done({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) }))
  })
}
