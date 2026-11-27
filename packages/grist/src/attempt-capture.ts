/**
 * The plugin side of verified-winner-only distillation (spec §4.6,
 * S-ENV3): when a session's location directory carries an attempt
 * marker (written by the parallel-attempts orchestrator before the
 * run started), the session's learning sink is swapped for the
 * attempt's pending store, so everything it distills — successes and
 * failures alike — accumulates inside the attempt worktree instead of
 * the project's shared memory. The orchestrator promotes exactly the
 * verified winner's pending records at the verdict; losers' pending
 * records are discarded with their worktrees, never promoted.
 *
 * Without a marker this returns the sink untouched — capture behaves
 * byte-for-byte as it always has (the invariant
 * test/capture-integrity.test.ts pins). Team-sync queueing is part of
 * the swap: a deferred sink never queues, so attempt records cannot
 * reach team memory ahead of the verdict either.
 */
import { createPendingMemoryStore, readAttemptMarker } from "@grist-ai/logic"
import type { LearningSink } from "./hooks.js"

export function deferSinkForAttempt(sink: LearningSink): LearningSink {
  if (!sink.directory || sink.deferred) return sink
  if (!readAttemptMarker(sink.directory)) return sink
  return { ...sink, store: createPendingMemoryStore(sink.directory), deferred: true }
}
