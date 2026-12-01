/**
 * Deferred memory capture for parallel attempts (spec §4.6, S-ENV3).
 *
 * Verified-winner-only distillation: when several attempts of one task
 * run in parallel environments, only the winning attempt's trajectory
 * may enter memory. A losing attempt's apparent successes — checks it
 * ran that passed in a tree that is about to be discarded — must never
 * become `tests_passed` entries in the shared store.
 *
 * The seam: capture resolves its sink from the session's own location
 * directory (see the plugin's learning-sink resolution). The attempts
 * orchestrator writes a marker file into each attempt worktree before
 * launching its run:
 *
 *   <worktree>/.grist/attempt.json  { version, groupID, index, createdAt }
 *
 * While the marker is present, the terminal-outcome distillers write
 * their candidates to a PENDING store rooted in the same directory
 * (<worktree>/.grist/attempt-pending.json) instead of the project's
 * real memory store, and team-sync queueing is suppressed. Nothing is
 * lost and nothing is committed: the records sit attributable to their
 * attempt session, in the attempt's own directory.
 *
 * After the verdict the orchestrator promotes exactly one attempt
 * via `promoteAttemptMemory`, which replays the pending records into
 * the target directory's real store (rewriting the container to the
 * target's, deduping by signature exactly the way the distillers do).
 * With a single passer that is the winner, promoted at the verdict.
 * With several passers (S-ENV4, D-AVR5) promotion is deferred: every
 * passer's pending file is retained in the target's attempt-group
 * store, and exactly one — the adopted attempt, the winner by
 * default — is promoted when adoption settles. Attempts that did not
 * verify are never promoted; their pending files are discarded with
 * their worktrees, exactly as before.
 */
import fs from "node:fs"
import path from "node:path"
import { containerForDirectory } from "./team-objects.js"
import type { MemoryRecord, MemoryStore, RecallInput, RememberInput } from "./types.js"
import { decayScore, requireVerified } from "./verified.js"

export type AttemptMarker = {
  version: 1
  /** The parallel-attempts group this worktree belongs to. */
  groupID: string
  /** 1-based attempt number within the group. */
  index: number
  createdAt: number
}

export function attemptMarkerPath(directory: string): string {
  return path.join(directory, ".grist", "attempt.json")
}

export function pendingMemoryPath(directory: string): string {
  return path.join(directory, ".grist", "attempt-pending.json")
}

export function writeAttemptMarker(directory: string, marker: Omit<AttemptMarker, "version" | "createdAt"> & { createdAt?: number }): AttemptMarker {
  const full: AttemptMarker = {
    version: 1,
    groupID: marker.groupID,
    index: marker.index,
    createdAt: marker.createdAt ?? Date.now(),
  }
  fs.mkdirSync(path.dirname(attemptMarkerPath(directory)), { recursive: true })
  fs.writeFileSync(attemptMarkerPath(directory), JSON.stringify(full, null, 2) + "\n")
  return full
}

/** The attempt marker for a directory, or undefined when the directory
 * is not an attempt worktree (the overwhelmingly common case — capture
 * proceeds exactly as it always has). */
export function readAttemptMarker(directory: string): AttemptMarker | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(attemptMarkerPath(directory), "utf8")) as Partial<AttemptMarker>
    if (parsed.version !== 1 || typeof parsed.groupID !== "string" || typeof parsed.index !== "number") {
      return undefined
    }
    return {
      version: 1,
      groupID: parsed.groupID,
      index: parsed.index,
      createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
    }
  } catch {
    return undefined
  }
}

export function removeAttemptMarker(directory: string): void {
  try {
    fs.unlinkSync(attemptMarkerPath(directory))
  } catch {
    // Already gone — the marker's job is done either way.
  }
}

type PendingShape = { records: MemoryRecord[] }

function loadPendingFile(file: string): PendingShape {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as PendingShape
    return { records: Array.isArray(parsed.records) ? parsed.records : [] }
  } catch {
    return { records: [] }
  }
}

function loadPending(directory: string): PendingShape {
  return loadPendingFile(pendingMemoryPath(directory))
}

/** Empty an attempt's pending store (its records have been retained
 * elsewhere — see retainPendingCapture — and must not replay twice). */
export function clearPendingMemory(directory: string): void {
  savePending(directory, { records: [] })
}

/**
 * Retained capture for attempt groups (S-ENV4, D-AVR5): when more
 * than one attempt verifies, no capture is promoted at the verdict —
 * each passing attempt's pending file is copied into the target
 * directory's group store, so it survives the losing worktrees'
 * removal and can still be promoted if that attempt is adopted.
 */
export function attemptGroupDirectory(targetDirectory: string, groupID: string): string {
  return path.join(targetDirectory, ".grist", "attempt-groups", groupID)
}

export function retainedPendingPath(targetDirectory: string, groupID: string, index: number): string {
  return path.join(attemptGroupDirectory(targetDirectory, groupID), `pending-${index}.json`)
}

/** Copy an attempt's pending file into the group store. Returns false
 * when the attempt distilled nothing (no file to retain). */
export function retainPendingCapture(input: {
  attemptDirectory: string
  targetDirectory: string
  groupID: string
  index: number
}): boolean {
  const source = pendingMemoryPath(input.attemptDirectory)
  if (!fs.existsSync(source)) return false
  const destination = retainedPendingPath(input.targetDirectory, input.groupID, input.index)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.copyFileSync(source, destination)
  return true
}

function savePending(directory: string, shape: PendingShape): void {
  fs.mkdirSync(path.dirname(pendingMemoryPath(directory)), { recursive: true })
  fs.writeFileSync(pendingMemoryPath(directory), JSON.stringify(shape, null, 2) + "\n")
}

/** The pending records an attempt session has distilled so far, newest first. */
export function readPendingMemory(directory: string): MemoryRecord[] {
  return [...loadPending(directory).records].toSorted((a, b) => b.createdAt - a.createdAt)
}

/**
 * A MemoryStore that accumulates distilled records into the attempt's
 * pending file instead of the project's real store. It implements the
 * full store surface the distillers use (remember / recall for the
 * failure distiller's dedupe probe / list for the success distiller's
 * signature dedupe), scoped to the pending records themselves — so a
 * session distills exactly the candidates it would have committed,
 * and dedupe within the attempt behaves identically.
 */
export function createPendingMemoryStore(directory: string): MemoryStore {
  return {
    async status() {
      return { available: true, backend: "attempt-pending", detail: pendingMemoryPath(directory) }
    },
    async remember(raw: RememberInput) {
      const input = requireVerified(raw)
      if (!input) return undefined
      const shape = loadPending(directory)
      const record: MemoryRecord = {
        id: crypto.randomUUID(),
        content: input.content,
        container: input.container,
        outcome: input.outcome,
        weight: input.weight ?? 0.75,
        createdAt: Date.now(),
        sessionID: input.sessionID,
        metadata: input.metadata,
      }
      shape.records.push(record)
      savePending(directory, shape)
      return record
    },
    async recall(input: RecallInput) {
      const needle = input.query.trim().toLowerCase()
      const limit = input.limit ?? 8
      return loadPending(directory)
        .records.filter((record) => record.container === input.container)
        .map((record) => {
          const blob = record.content.toLowerCase()
          const lexical = !needle
            ? 0
            : blob.includes(needle)
              ? 1
              : needle.split(/\s+/).filter((word) => word && blob.includes(word)).length * 0.25
          return { record, score: lexical * decayScore(record) }
        })
        .filter((row) => row.score > 0)
        .toSorted((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((row) => ({ content: row.record.content, score: row.score, id: row.record.id, outcome: row.record.outcome }))
    },
    async list() {
      return readPendingMemory(directory)
    },
    async forget(id: string) {
      const shape = loadPending(directory)
      const next = shape.records.filter((record) => record.id !== id)
      if (next.length === shape.records.length) return false
      savePending(directory, { records: next })
      return true
    },
  }
}

export type PromoteAttemptMemoryResult = {
  /** Records replayed into the target store, in distillation order. */
  promoted: MemoryRecord[]
  /** Pending records skipped because the target already holds their signature. */
  skipped: number
  /** Pending records found (promoted + skipped). */
  pending: number
}

/**
 * Commit one attempt's deferred capture into the target directory's
 * real memory store — the winner's promotion, and the only path by
 * which attempt distillation ever reaches shared memory. Containers
 * are rewritten to the target's (an attempt worktree's container is
 * its own directory name; the lesson belongs to the project the user
 * works in next). Session attribution is preserved: each promoted
 * record still names the winning attempt's session. The pending file
 * is cleared once its records have been replayed or deduped; when the
 * target has no memory store at all (memory off), the pending records
 * are left in place and reported, never silently dropped.
 */
export async function promoteAttemptMemory(input: {
  attemptDirectory: string
  targetDirectory: string
  createStore?: (cwd: string) => MemoryStore | undefined
  /** Promote from a retained pending file (attempt-groups store)
   * instead of the attempt worktree's own pending file. The retained
   * file is deleted once its records have been replayed or deduped. */
  pendingFile?: string
}): Promise<PromoteAttemptMemoryResult> {
  const pending = [...loadPendingFile(input.pendingFile ?? pendingMemoryPath(input.attemptDirectory)).records].toSorted(
    (a, b) => a.createdAt - b.createdAt,
  )
  if (pending.length === 0) return { promoted: [], skipped: 0, pending: 0 }
  // Resolved lazily: the store factory lives in this package's barrel,
  // which also re-exports this module.
  const store = input.createStore
    ? input.createStore(input.targetDirectory)
    : (await import("./index.js")).createMemoryStore({ cwd: input.targetDirectory })
  if (!store) return { promoted: [], skipped: 0, pending: pending.length }
  const container = containerForDirectory(input.targetDirectory)
  const existing = store.list ? await store.list().catch(() => [] as MemoryRecord[]) : []
  const signatures = new Set(
    existing.map((record) => record.metadata?.signature).filter((signature) => signature !== undefined),
  )
  const promoted: MemoryRecord[] = []
  let skipped = 0
  for (const record of pending) {
    const signature = record.metadata?.signature
    if (signature && signatures.has(signature)) {
      skipped++
      continue
    }
    const stored = await store.remember({
      content: record.content,
      container,
      outcome: record.outcome,
      weight: record.weight,
      ...(record.sessionID ? { sessionID: record.sessionID } : {}),
      ...(record.metadata ? { metadata: record.metadata } : {}),
    })
    if (stored) {
      promoted.push(stored)
      if (signature) signatures.add(signature)
    }
  }
  if (input.pendingFile) {
    try {
      fs.unlinkSync(input.pendingFile)
    } catch {
      // Already gone — its records are replayed either way.
    }
  } else {
    savePending(input.attemptDirectory, { records: [] })
  }
  return { promoted, skipped, pending: pending.length }
}
