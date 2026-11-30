import fs from "node:fs"
import path from "node:path"

/**
 * Attested outcomes (UNI spec §4.4, S-UNI2): an external actor reports
 * success and Grist cannot independently check the claim. The report is
 * worth keeping as context — a later run should know what a previous
 * actor says it did — but it must never be promoted to a verified
 * lesson, so it does NOT live in the memory store: that store's
 * admission gate (`requireVerified`) accepts only verified outcome
 * kinds, and anything stored there is served by recall as verified.
 * Attested reports get their own file (`<cwd>/.grist/attested.json`),
 * read only by handoff packet assembly, which renders them under an
 * explicit "attested, not verified" heading.
 */
export type AttestedRecord = {
  id: string
  /** The actor's reported outcome, composed deterministically by the grader. */
  content: string
  /** Project / repo container, same derivation as memory records. */
  container: string
  /** The actor (agent definition name) that reported the outcome. */
  actor: string
  sessionID?: string
  createdAt: number
}

type AttestedShape = { records: AttestedRecord[] }

export function attestedPath(cwd: string): string {
  return process.env.GRIST_ATTESTED_PATH ?? path.join(cwd, ".grist", "attested.json")
}

function load(filePath: string): AttestedShape {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<AttestedShape>
    return { records: Array.isArray(parsed.records) ? parsed.records : [] }
  } catch {
    return { records: [] }
  }
}

/** Append one attested report. Returns the stored record. */
export function recordAttested(input: {
  cwd: string
  content: string
  container: string
  actor: string
  sessionID?: string
  now?: number
}): AttestedRecord {
  const filePath = attestedPath(input.cwd)
  const shape = load(filePath)
  const record: AttestedRecord = {
    id: crypto.randomUUID(),
    content: input.content,
    container: input.container,
    actor: input.actor,
    ...(input.sessionID ? { sessionID: input.sessionID } : {}),
    createdAt: input.now ?? Date.now(),
  }
  shape.records.push(record)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(shape, null, 2) + "\n")
  return record
}

/** All attested reports for one container, newest first. */
export function listAttested(input: { cwd: string; container: string }): AttestedRecord[] {
  return load(attestedPath(input.cwd))
    .records.filter((record) => record.container === input.container)
    .toSorted((a, b) => b.createdAt - a.createdAt)
}
