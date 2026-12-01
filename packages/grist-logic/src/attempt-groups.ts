/**
 * Attempt groups: the retained state of a parallel-attempts run in
 * which more than one attempt verified (S-ENV4).
 *
 * A group record lives in the target checkout's `.grist` state
 * (`<target>/.grist/attempt-groups/<groupID>/`), beside the retained
 * pending captures (see memory/attempt-capture). It tracks every
 * passing attempt's kept branch so review can compare them, and it
 * owns the deferred distillation (D-AVR5): exactly one attempt's
 * records promote — the adopted one, the winner by default — when
 * adoption settles, which happens on `grist attempts adopt`, on
 * `grist attempts prune`, or when the winner's environment is
 * removed. There is no time-based expiry: a group survives until one
 * of those explicit events closes it.
 */
import fs from "node:fs"
import path from "node:path"
import { deleteAttemptBranch } from "./attempt-git.js"
import type { AttemptDiffstat } from "./attempt-git.js"
import {
  attemptGroupDirectory,
  promoteAttemptMemory,
  retainedPendingPath,
  type PromoteAttemptMemoryResult,
} from "./memory/attempt-capture.js"
import type { MemoryStore } from "./memory/types.js"

export type AttemptGroupPasser = {
  index: number
  /** Environment name the attempt ran in. */
  name: string
  /** The kept branch carrying the attempt's verified diff. */
  branch?: string
  diffstat?: AttemptDiffstat
}

export type AttemptGroupRecord = {
  version: 1
  groupID: string
  winnerIndex: number
  winnerName: string
  /** The attempt chosen to distill, once the user picks a non-winner
   * passer. Absent = the winner distills by default. */
  adoptedIndex?: number
  /** True once exactly one attempt's capture has been promoted (or
   * there was nothing to promote) and the others were discarded. */
  distilled: boolean
  passers: AttemptGroupPasser[]
  createdAt: number
}

export type SettleAttemptGroupResult = {
  record: AttemptGroupRecord
  promotion: PromoteAttemptMemoryResult
  /** The target has no memory store: the adopted attempt's records
   * are still retained, undistilled, and nothing was discarded. */
  stranded: boolean
}

export type CloseAttemptGroupResult = SettleAttemptGroupResult & {
  deletedBranches: string[]
  failedBranches: string[]
  /** The group record and retained captures were removed. False when
   * distillation is stranded — the group stays for a later retry. */
  closed: boolean
}

function recordPath(targetDirectory: string, groupID: string): string {
  return path.join(attemptGroupDirectory(targetDirectory, groupID), "group.json")
}

export function writeAttemptGroupRecord(targetDirectory: string, record: AttemptGroupRecord): void {
  const file = recordPath(targetDirectory, record.groupID)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n")
}

export function readAttemptGroupRecord(targetDirectory: string, groupID: string): AttemptGroupRecord | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(recordPath(targetDirectory, groupID), "utf8")) as Partial<AttemptGroupRecord>
    if (parsed.version !== 1 || typeof parsed.groupID !== "string" || !Array.isArray(parsed.passers)) return undefined
    return parsed as AttemptGroupRecord
  } catch {
    return undefined
  }
}

export function listAttemptGroupRecords(targetDirectory: string): AttemptGroupRecord[] {
  const directory = path.join(targetDirectory, ".grist", "attempt-groups")
  let entries: string[]
  try {
    entries = fs.readdirSync(directory)
  } catch {
    return []
  }
  return entries
    .map((groupID) => readAttemptGroupRecord(targetDirectory, groupID))
    .filter((record) => record !== undefined)
    .toSorted((a, b) => a.createdAt - b.createdAt)
}

function removeAttemptGroup(targetDirectory: string, groupID: string): void {
  fs.rmSync(attemptGroupDirectory(targetDirectory, groupID), { recursive: true, force: true })
}

function discardRetainedCapture(targetDirectory: string, groupID: string, index: number): void {
  try {
    fs.unlinkSync(retainedPendingPath(targetDirectory, groupID, index))
  } catch {
    // Already gone — discarding is idempotent.
  }
}

/**
 * Settle a group's distillation: promote the adopted attempt's
 * retained capture (the winner's by default) and discard every other
 * passer's. Idempotent — an already-distilled group reports its
 * record with an empty promotion. When the target has no memory
 * store, nothing is promoted or discarded and the result is
 * `stranded`, so a later settle can retry instead of losing records.
 */
export async function settleAttemptGroup(input: {
  targetDirectory: string
  groupID: string
  createStore?: (cwd: string) => MemoryStore | undefined
}): Promise<SettleAttemptGroupResult | undefined> {
  const record = readAttemptGroupRecord(input.targetDirectory, input.groupID)
  if (!record) return undefined
  if (record.distilled) return { record, promotion: { promoted: [], skipped: 0, pending: 0 }, stranded: false }
  const index = record.adoptedIndex ?? record.winnerIndex
  const promotion = await promoteAttemptMemory({
    attemptDirectory: input.targetDirectory,
    targetDirectory: input.targetDirectory,
    pendingFile: retainedPendingPath(input.targetDirectory, input.groupID, index),
    ...(input.createStore ? { createStore: input.createStore } : {}),
  })
  const stranded = promotion.pending > 0 && promotion.promoted.length === 0 && promotion.skipped === 0
  if (stranded) return { record, promotion, stranded: true }
  for (const passer of record.passers) {
    if (passer.index !== index) discardRetainedCapture(input.targetDirectory, input.groupID, passer.index)
  }
  const settled: AttemptGroupRecord = { ...record, distilled: true }
  writeAttemptGroupRecord(input.targetDirectory, settled)
  return { record: settled, promotion, stranded: false }
}

/**
 * Adopt a passing attempt of a group: it becomes the one whose
 * capture distills, and distillation settles immediately — the
 * winner's retained records are discarded, never promoted. Adoption
 * is a distillation choice only; adopting the attempt's CODE stays
 * the manual `git merge <branch>` it always was.
 */
export async function adoptAttemptGroup(input: {
  targetDirectory: string
  groupID: string
  index: number
  createStore?: (cwd: string) => MemoryStore | undefined
}): Promise<SettleAttemptGroupResult> {
  const record = readAttemptGroupRecord(input.targetDirectory, input.groupID)
  if (!record) {
    throw new Error(
      `No attempt group ${input.groupID} is retained in this checkout (see .grist/attempt-groups). Adoption applies to a group from a multi-passer \`grist run --attempts\` run.`,
    )
  }
  if (record.distilled) {
    throw new Error(
      `Attempt group ${input.groupID} has already distilled (attempt ${record.adoptedIndex ?? record.winnerIndex}); which attempt distills can no longer be switched.`,
    )
  }
  if (!record.passers.some((passer) => passer.index === input.index)) {
    throw new Error(
      `Attempt ${input.index} did not pass in group ${input.groupID}; the passing attempts are ${record.passers.map((passer) => passer.index).join(", ")}.`,
    )
  }
  writeAttemptGroupRecord(input.targetDirectory, { ...record, adoptedIndex: input.index })
  const settled = await settleAttemptGroup(input)
  if (!settled) throw new Error(`Attempt group ${input.groupID} disappeared while adopting.`)
  return settled
}

/**
 * Close a group: settle its distillation, delete the kept
 * alsoVerified branches (the winner's branch belongs to its kept
 * environment and is never deleted here), and remove the group
 * record. A stranded distillation leaves the group open.
 */
export async function closeAttemptGroup(input: {
  targetDirectory: string
  groupID: string
  repoDirectory: string
  createStore?: (cwd: string) => MemoryStore | undefined
}): Promise<CloseAttemptGroupResult | undefined> {
  const settled = await settleAttemptGroup(input)
  if (!settled) return undefined
  if (settled.stranded) return { ...settled, deletedBranches: [], failedBranches: [], closed: false }
  const deletedBranches: string[] = []
  const failedBranches: string[] = []
  for (const passer of settled.record.passers) {
    if (passer.index === settled.record.winnerIndex || !passer.branch) continue
    if (deleteAttemptBranch(input.repoDirectory, passer.branch)) deletedBranches.push(passer.branch)
    else failedBranches.push(passer.branch)
  }
  removeAttemptGroup(input.targetDirectory, input.groupID)
  return { ...settled, deletedBranches, failedBranches, closed: true }
}

/** Close every retained group in this checkout (`grist attempts prune`). */
export async function pruneAttemptGroups(input: {
  targetDirectory: string
  repoDirectory: string
  createStore?: (cwd: string) => MemoryStore | undefined
}): Promise<CloseAttemptGroupResult[]> {
  const results: CloseAttemptGroupResult[] = []
  for (const record of listAttemptGroupRecords(input.targetDirectory)) {
    const result = await closeAttemptGroup({ ...input, groupID: record.groupID })
    if (result) results.push(result)
  }
  return results
}

/** Close the groups whose winner ran in the named environment — the
 * winner-environment cleanup path of D-AVR4, invoked when that
 * environment is removed. Groups of other environments are untouched. */
export async function closeAttemptGroupsForEnvironment(input: {
  targetDirectory: string
  repoDirectory: string
  environmentName: string
  createStore?: (cwd: string) => MemoryStore | undefined
}): Promise<CloseAttemptGroupResult[]> {
  const results: CloseAttemptGroupResult[] = []
  for (const record of listAttemptGroupRecords(input.targetDirectory)) {
    if (record.winnerName !== input.environmentName) continue
    const result = await closeAttemptGroup({ ...input, groupID: record.groupID })
    if (result) results.push(result)
  }
  return results
}
