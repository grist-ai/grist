import path from "node:path"
import type { MemoryHit, MemoryRecord, MemoryStore, RecallInput, RememberInput } from "./types"
import { decayScore, requireVerified } from "./verified"
import { gristLog } from "../debug.js"

type FileShape = { records: MemoryRecord[] }

const BM25_K1 = 1.2
const BM25_B = 0.75

/**
 * In-process memory store: Grist's own replication of what the
 * Supermemory sidecar was used for (spec: grist-inprocess-memory-spec-v1).
 *
 * Same persistence shape and default path as the file store
 * (`.grist/memory.json`), so records carry over between backends with no
 * migration. The difference is recall: where the file store scores by
 * substring, this store ranks with Okapi BM25 over tokenized content and
 * metadata, multiplied by the standard decay (outcome weight × recency
 * half-life) — the hybrid shape of the server engine, minus embeddings,
 * with no process, port, or second provider key involved.
 */
export function createLocalStore(input?: {
  cwd?: string
  filePath?: string
  readFile?: (path: string) => Promise<string>
  writeFile?: (path: string, text: string) => Promise<void>
  mkdir?: (path: string) => Promise<void>
}): MemoryStore {
  const cwd = input?.cwd ?? process.cwd()
  const filePath = input?.filePath ?? process.env.GRIST_MEMORY_PATH ?? path.join(cwd, ".grist", "memory.json")

  const readFile =
    input?.readFile ??
    (async (file: string) => {
      const fs = await import("node:fs/promises")
      return fs.readFile(file, "utf-8")
    })
  const writeFile =
    input?.writeFile ??
    (async (file: string, text: string) => {
      const fs = await import("node:fs/promises")
      await fs.writeFile(file, text, "utf-8")
    })
  const mkdir =
    input?.mkdir ??
    (async (dir: string) => {
      const fs = await import("node:fs/promises")
      await fs.mkdir(dir, { recursive: true })
    })

  async function load(): Promise<FileShape> {
    try {
      const raw = await readFile(filePath)
      const parsed = JSON.parse(raw) as FileShape
      return { records: Array.isArray(parsed.records) ? parsed.records : [] }
    } catch {
      return { records: [] }
    }
  }

  async function save(shape: FileShape) {
    await mkdir(path.dirname(filePath))
    await writeFile(filePath, JSON.stringify(shape, null, 2))
  }

  return {
    async status() {
      return {
        available: true,
        backend: "local",
        detail: filePath,
      }
    },
    async remember(raw: RememberInput) {
      const input = requireVerified(raw)
      if (!input) return undefined
      const shape = await load()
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
      await save(shape)
      gristLog(
        `[grist:memory] remember backend=local outcome=${record.outcome} container=${record.container} id=${record.id}`,
      )
      return record
    },
    async recall(input: RecallInput): Promise<MemoryHit[]> {
      if (!input.query.trim()) return []
      const shape = await load()
      const corpus = shape.records.filter((r) => r.container === input.container)
      return rankByBm25(corpus, input.query)
        .map((row) => ({ ...row, score: row.score * decayScore(row.record) }))
        .filter((row) => row.score > 0)
        .toSorted((a, b) => b.score - a.score)
        .slice(0, input.limit ?? 8)
        .map((row) => ({
          content: row.record.content,
          score: row.score,
          id: row.record.id,
          outcome: row.record.outcome,
        }))
    },
    async list(): Promise<MemoryRecord[]> {
      const shape = await load()
      // Newest first; same-millisecond writes tie-break by insertion order
      // (later in the file was remembered later).
      return shape.records
        .map((record, index) => ({ record, index }))
        .toSorted((a, b) => b.record.createdAt - a.record.createdAt || b.index - a.index)
        .map((row) => row.record)
    },
    async forget(id: string): Promise<boolean> {
      const shape = await load()
      const next = shape.records.filter((r) => r.id !== id)
      if (next.length === shape.records.length) return false
      await save({ records: next })
      return true
    },
  }
}

/**
 * Tokenize for ranking: camelCase splits into parts, and a split
 * identifier's whole lowercased form rides along once, so a query for an
 * exact symbol still matches the record that names it.
 */
export function tokenizeMemoryText(text: string): string[] {
  return [...tokenCounts(text).keys()]
}

function tokenCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  const bump = (token: string) => counts.set(token, (counts.get(token) ?? 0) + 1)
  for (const raw of text.split(/[^A-Za-z0-9]+/).filter(Boolean)) {
    const parts = raw
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
    for (const part of parts) bump(part)
    const whole = raw.toLowerCase()
    if (parts.length > 1 || parts[0] !== whole) bump(whole)
  }
  return counts
}

function recordSearchText(record: MemoryRecord): string {
  const metadata = record.metadata ? Object.values(record.metadata).join(" ") : ""
  return metadata ? `${record.content} ${metadata}` : record.content
}

type RankedDoc = { record: MemoryRecord; counts: Map<string, number>; length: number }

function rankByBm25(records: MemoryRecord[], query: string): { record: MemoryRecord; score: number }[] {
  const queryTerms = [...new Set(tokenizeMemoryText(query))]
  if (!queryTerms.length || !records.length) return []
  const docs: RankedDoc[] = records.map((record) => {
    const counts = tokenCounts(recordSearchText(record))
    return { record, counts, length: [...counts.values()].reduce((sum, n) => sum + n, 0) }
  })
  const averageLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1
  return docs.map((doc) => {
    let score = 0
    for (const term of queryTerms) {
      const frequency = doc.counts.get(term) ?? 0
      if (!frequency) continue
      const documentFrequency = docs.filter((other) => other.counts.has(term)).length
      const idf = Math.log(1 + (docs.length - documentFrequency + 0.5) / (documentFrequency + 0.5))
      score += (idf * (frequency * (BM25_K1 + 1))) / (frequency + BM25_K1 * (1 - BM25_B + (BM25_B * doc.length) / averageLength))
    }
    return { record: doc.record, score }
  })
}
