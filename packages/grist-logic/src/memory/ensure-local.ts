import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { gristLog, gristWarn } from "../debug.js"

const DEFAULT_PORT = 6767
const DEFAULT_BASE = `http://127.0.0.1:${DEFAULT_PORT}`

export type ManagedLocal = {
  baseURL: string
  apiKey?: string
  managed: boolean
}

let boot: Promise<ManagedLocal | undefined> | undefined
let child: ChildProcess | undefined
let retryAfter = 0

/** How long a failed boot suppresses further boot attempts in this process. */
const FAILURE_COOLDOWN_MS = 60_000

/**
 * Ensure Supermemory local is reachable for Grist.
 *
 * Supermemory local is MIT and ships as a self-hosted **binary** (not an
 * in-process npm library). Grist manages it as a sidecar — same idea as LSP —
 * so you don't need a separate terminal for `supermemory-server`.
 *
 * Ported from v1; the v1 opencode Process util is replaced with
 * node:child_process so the module stays runtime-agnostic.
 */
export function ensureSupermemoryLocal(input?: {
  baseURL?: string
  fetch?: typeof globalThis.fetch
}): Promise<ManagedLocal | undefined> {
  if (!boot && Date.now() < retryAfter) return Promise.resolve(undefined)
  boot ??= bootSupermemoryLocal(input).then((result) => {
    // A failed boot (no provider key configured, a wedged binary) does
    // not heal in seconds, and a run asks for memory from several
    // subsystems in sequence. Without a cooldown each ask pays a fresh
    // spawn plus readiness wait for the same known failure.
    if (!result) retryAfter = Date.now() + FAILURE_COOLDOWN_MS
    return result
  })
  return boot
}

export function resolveSupermemoryBinary(): string | undefined {
  const override = process.env.SUPERMEMORY_BIN?.trim()
  if (override && fs.existsSync(override)) return override

  const home = os.homedir()
  const candidates = [
    path.join(home, ".supermemory", "bin", "supermemory-server"),
    path.join(home, ".local", "bin", "supermemory-server"),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }

  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, "supermemory-server")
    if (fs.existsSync(candidate)) return candidate
  }
  return undefined
}

async function bootSupermemoryLocal(input?: {
  baseURL?: string
  fetch?: typeof globalThis.fetch
}): Promise<ManagedLocal | undefined> {
  if (process.env.GRIST_MEMORY_MANAGE === "off") return undefined

  const baseURL = (
    input?.baseURL ??
    process.env.SUPERMEMORY_BASE_URL ??
    process.env.SUPERMEMORY_API_URL ??
    DEFAULT_BASE
  ).replace(/\/$/, "")
  const fetchFn = input?.fetch ?? globalThis.fetch
  const existingKey = (process.env.SUPERMEMORY_API_KEY ?? "").trim() || undefined

  if (await healthy(baseURL, fetchFn)) {
    return { baseURL, apiKey: existingKey, managed: false }
  }

  if (!isLoopback(baseURL)) {
    gristWarn(`[grist:memory] supermemory not reachable at ${baseURL}`)
    return undefined
  }

  const bin = resolveSupermemoryBinary()
  if (!bin) {
    gristWarn(
      "[grist:memory] supermemory-server not installed. Run: bunx supermemory local install — falling back to file store",
    )
    return undefined
  }

  const dataDir =
    process.env.SUPERMEMORY_DATA_DIR?.trim() || path.join(os.homedir(), ".grist", "supermemory")
  fs.mkdirSync(dataDir, { recursive: true })

  const port = portFromURL(baseURL) ?? DEFAULT_PORT
  gristLog(`[grist:memory] starting supermemory-server on :${port} (data=${dataDir})`)

  let apiKey = existingKey
  child = spawn(bin, [], {
    env: {
      ...process.env,
      PORT: String(port),
      SUPERMEMORY_PORT: String(port),
      SUPERMEMORY_DATA_DIR: dataDir,
    },
    cwd: dataDir,
    stdio: ["ignore", "pipe", "pipe"],
  })

  let outputTail = ""
  let childExit: number | null | undefined
  let ready = false
  const onChunk = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
    outputTail = (outputTail + text).slice(-1000)
    const match = text.match(/api key\s+(sm_\S+)/i)
    if (match?.[1] && !apiKey) apiKey = match[1]
  }
  child.stdout?.on("data", onChunk)
  child.stderr?.on("data", onChunk)
  child.on("exit", (code) => {
    childExit = code
    // A post-ready exit is news; a pre-ready exit is reported by the
    // readiness loop below with the server's own last words attached.
    if (ready) gristWarn(`[grist:memory] supermemory-server exited code=${code}`)
    child = undefined
    boot = undefined
  })

  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    // A server that died during startup (its fatal config errors exit
    // in about a second) will never become healthy: stop polling at
    // once instead of waiting out the deadline on every boot attempt.
    if (childExit !== undefined) break
    if (await healthy(baseURL, fetchFn)) {
      if (apiKey && !process.env.SUPERMEMORY_API_KEY) {
        process.env.SUPERMEMORY_API_KEY = apiKey
      }
      ready = true
      gristLog(`[grist:memory] supermemory ready at ${baseURL}`)
      return { baseURL, apiKey: apiKey ?? existingKey, managed: true }
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }

  if (childExit !== undefined) {
    const tail = outputTail.trim().split("\n").filter(Boolean).slice(-2).join(" ")
    gristWarn(
      `[grist:memory] supermemory-server exited (code=${childExit}) before becoming ready${tail ? ` — ${tail}` : ""}; falling back to file store`,
    )
    return undefined
  }

  gristWarn("[grist:memory] supermemory-server failed to become ready — falling back to file store")
  child.kill()
  child = undefined
  boot = undefined
  return undefined
}

async function healthy(baseURL: string, fetchFn: typeof fetch) {
  try {
    const response = await fetchFn(`${baseURL}/v4/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "ping", limit: 1 }),
      signal: AbortSignal.timeout(1500),
    })
    return response.status < 500
  } catch {
    return false
  }
}

function isLoopback(url: string) {
  try {
    const host = new URL(url).hostname
    return host === "localhost" || host === "127.0.0.1" || host === "::1"
  } catch {
    return false
  }
}

function portFromURL(url: string) {
  try {
    const port = new URL(url).port
    return port ? Number(port) : undefined
  } catch {
    return undefined
  }
}
