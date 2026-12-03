/**
 * In-flight actor and fan-out runs, keyed by the conversation they
 * are running in, so the stop endpoint (grist.runs.stop) can reach
 * them. A run registers its AbortController when it starts — under
 * the payload's conversation when the caller named one, and under
 * the resolved conversation inside the host's resolveConversation
 * for runs that create their conversation on the way in — and
 * unregisters when it settles, however it settles.
 *
 * Process-local by design: the server that accepted the run is the
 * only one that can stop it, and the app talks to exactly that
 * server (its embedded engine).
 */
const inFlight = new Map<string, Set<AbortController>>()

/** Register one run's controller under a conversation; returns the
 * unregister function, which the run's host calls on settle. */
export function trackRun(conversationID: string, controller: AbortController): () => void {
  let set = inFlight.get(conversationID)
  if (!set) {
    set = new Set()
    inFlight.set(conversationID, set)
  }
  set.add(controller)
  return () => {
    set.delete(controller)
    if (set.size === 0 && inFlight.get(conversationID) === set) inFlight.delete(conversationID)
  }
}

/** Abort every run in flight in a conversation; returns how many
 * the stop actually reached (already-aborted controllers do not
 * count, and a settled run has already unregistered itself). */
export function stopRuns(conversationID: string): number {
  const set = inFlight.get(conversationID)
  if (!set) return 0
  let stopped = 0
  for (const controller of set) {
    if (controller.signal.aborted) continue
    controller.abort()
    stopped++
  }
  return stopped
}
