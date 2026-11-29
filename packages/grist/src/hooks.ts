/**
 * Grist control-plane hook wiring (v2 plugin).
 *
 * Maps the v1 session/agent-loop integration points onto the v2 hook surface:
 * - `session.prompt`        → Jev gate: route the task, switch the session to the gated rung
 * - `session.context`       → inject the surgical-engineer doctrine into the system prompt
 * - `session.model.request` (primary) → between-turn judgment; escalate via switchModel
 * - `session.compaction`    → compaction guard (observe; floors in the rung models are the fix)
 * - `tool.execute.before`   → exploratory tool budget; block by failing with Tool.Error
 * - `tool.execute.after`    → per-session tool stats + post-edit verify nudge + warm-subagent resume nudge
 * - `permission.evaluate`   → auto-allow override (never force ask/deny)
 *
 * Kill switch: `GRIST_CTRL=off` makes every hook a no-op.
 */
import { SystemPart } from "@opencode/ai"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import type { SessionID } from "@opencode/schema/session-id"
import { Tool } from "@opencode/schema/tool"
import { Effect, Scope, Stream } from "effect"

import { controlPlaneEnabled } from "@grist-ai/logic"
import {
  createBurnInLog,
  createMemoryStore,
  distillFailures,
  distillSuccesses,
  flushTeamMemoryPushes,
  formatHits,
  loadTeamSyncState,
  mergeRecallHits,
  outcomeForExecution,
  publishLocalCodeMap,
  queueTeamMemoryPush,
  recallTeamMemory,
  recordTaskUsage,
  syncTeamMemory,
  syncTeamObjects,
  taskUsageFromStepEnded,
  type MemoryRecord,
  type MemoryStore,
} from "@grist-ai/logic"
import { routeTask } from "@grist-ai/logic"
import {
  decideContinue,
  decidePermission,
  decideToolBudget,
  decideVerify,
  noteResume,
  recordWarmChild,
  shouldNudge,
  warmSubagentsEnabled,
} from "@grist-ai/logic"
import { surgicalEngineer } from "@grist-ai/logic"
import { gristLog, gristWarn } from "@grist-ai/logic"
import { GRIST_PROVIDER_ID, publicRungFor, type Rung } from "@grist-ai/logic"

import { truncateHistory } from "./history-truncation.js"
import {
  appendCompressionSessionRecord,
  clearCompressionSession,
  compressHistory,
  compressionSessionTotals,
  recordCompressionReport,
  resolveContextCompression,
} from "./context-compression.js"
import {
  asRecord,
  toolPartFromError,
  toolPartFromResult,
  type ToolPartLike,
} from "./capture.js"
import { deferSinkForAttempt } from "./attempt-capture.js"

const toolHistory = new Map<string, ToolPartLike[]>()
const primarySteps = new Map<string, number>()
/** Last known model per gated session — joins step/usage events to a rung (R0). */
const sessionModels = new Map<string, { providerID: string; modelID: string }>()

/**
 * R0 observability: translate durable session events into the records that
 * close the learning loop — per-step usage (`recordTaskUsage`) and
 * per-execution outcomes (burn-in `recordOutcome`). Both functions existed
 * in v2 with zero callers; this subscription is the wiring. Only sessions
 * the gate has seen are recorded.
 */
function handleSessionEvent(
  ctx: PluginContext,
  event: { type: string; data?: Record<string, unknown> },
  learningMemory?: LearningSink,
): void {
  if (!controlPlaneEnabled()) return
  const data = event.data ?? {}
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
  if (!sessionID) return
  if (event.type === "session.step.ended") {
    const model = sessionModels.get(sessionID)
    if (!model) return
    const usage = taskUsageFromStepEnded(data, model)
    if (usage) recordTaskUsage(usage)
    return
  }
  const mapped = outcomeForExecution(event.type)
  if (!mapped) return
  // Context compression: flush the session's totals at its terminal
  // outcome — one log line plus one journal record per repo (.grist/
  // context-compression.jsonl), so savings are inspectable after the fact.
  const compressionTotals = compressionSessionTotals(sessionID)
  if (compressionTotals) {
    clearCompressionSession(sessionID)
    gristLog(
      `[grist:hooks] context compression totals session=${sessionID} requests=${compressionTotals.requests} saved=${compressionTotals.bytesSaved} parts=${compressionTotals.partsCompressed}`,
    )
    void resolveSessionSink(ctx, sessionID, learningMemory).then((sink) => {
      if (sink?.directory) appendCompressionSessionRecord(sink.directory, sessionID, compressionTotals)
    })
  }
  const notes =
    event.type === "session.execution.interrupted" && typeof data.reason === "string"
      ? `interrupted:${data.reason}`
      : undefined
  void createBurnInLog()
    .recordOutcome({ sessionID, outcome: mapped.outcome, notes })
    .catch((error) => gristWarn("[grist:burn-in] outcome record failed", error))
  // R3 + R4: on a terminal outcome, distill this session's history into
  // memories — repeated/terminal tool failures as negative memories
  // (verified by the failing checks themselves), and on success the
  // verified change as a `tests_passed` memory, recorded whether or not
  // the agent remembered it itself. Fire-and-forget; deduped per session
  // and against the store so the same lesson is only ever written once.
  // The sink is resolved from the SESSION's own location (see
  // resolveSessionSink): this handler fires for every location hosted in
  // the process, and another project's learnings must never land here.
  if (mapped.outcome === "success" || mapped.outcome === "fail") {
    void resolveSessionSink(ctx, sessionID, learningMemory).then((resolved) => {
      if (!resolved) return
      // S-ENV3: a session running in an attempt worktree distills
      // into the attempt's pending store, not shared memory — only
      // the verified winner's records are ever promoted (see
      // attempt-capture.ts). No marker, no change.
      const sink = deferSinkForAttempt(resolved)
      void distillSessionFailures(sessionID, mapped.outcome === "success", sink).catch((error) =>
        gristWarn("[grist:learn] failure distillation failed", error),
      )
      if (mapped.outcome === "success") {
        void distillSessionSuccesses(sessionID, sink).catch((error) =>
          gristWarn("[grist:learn] success distillation failed", error),
        )
      }
    })
  }
}

/**
 * A learning sink: the memory store for one project directory, plus the
 * container name derived from it. Sinks are resolved PER SESSION from the
 * session's own location and cached by directory below. Neither a module
 * global set at plugin load (last-loaded location wins) nor the plugin
 * instance's own location (first-loaded wins) can be trusted: the session
 * event stream is process-global, plugin instances load per location in
 * arbitrary order, and every instance's handler sees every session's
 * terminal event — so a sink chosen any other way eventually writes one
 * project's learnings into another project's store (seen live 2026-10-31,
 * in both directions, before this resolution existed).
 */
export type LearningSink = {
  store: MemoryStore
  container: string
  directory?: string
  /**
   * S-ENV3: this sink belongs to a parallel-attempt session and its
   * store is the attempt's pending store — distilled records are
   * deferred for the verdict, never committed or queued for team
   * sync. Set only by deferSinkForAttempt (attempt-capture.ts).
   */
  deferred?: boolean
}

const sinksByDirectory = new Map<string, LearningSink>()

function sinkForDirectory(directory: string): LearningSink | undefined {
  const cached = sinksByDirectory.get(directory)
  if (cached) return cached
  const store = createMemoryStore({ cwd: directory })
  if (!store) return undefined
  const sink: LearningSink = {
    store,
    container: directory.split("/").filter(Boolean).pop() ?? "default",
    directory,
  }
  sinksByDirectory.set(directory, sink)
  return sink
}

/**
 * Team memory (spec v2 §6): a locally captured record is queued for push
 * at the same point local capture persists. Only opted-in repos sync —
 * the queue call itself is the gate (D2) and is a no-op otherwise.
 * Fire-and-forget: sync is a background consequence of capture, never a
 * gate on the session, so failures surface only in the sync status.
 */
function queueForTeamSync(sink: LearningSink, record: MemoryRecord): void {
  const directory = sink.directory
  if (!directory) return
  void queueTeamMemoryPush(directory, record)
    .then((result) => (result === "queued" ? flushTeamMemoryPushes(directory) : undefined))
    .catch((error) => gristWarn("[grist:team-memory] push queue failed", error))
}

/**
 * The sink for a session, resolved from the session record's own
 * location. Falls back to the plugin instance's sink when the session
 * can't be read (e.g. a host without a session service at event time).
 */
async function resolveSessionSink(
  ctx: PluginContext,
  sessionID: string,
  fallback?: LearningSink,
): Promise<LearningSink | undefined> {
  try {
    const info = await Effect.runPromise(
      ctx.session.get({ sessionID: sessionID as SessionID }).pipe(Effect.option),
    )
    const directory = info._tag === "Some" ? info.value.location?.directory : undefined
    if (typeof directory === "string" && directory) {
      return sinkForDirectory(directory) ?? fallback
    }
  } catch {
    // fall through to the instance sink
  }
  return fallback
}

const distilledSignatures = new Map<string, Set<string>>()
const capturedSignatures = new Map<string, Set<string>>()
/** Auto-recalled memory for a session's current task, consumed by session.context. */
const pendingRecall = new Map<string, string>()

async function distillSessionFailures(
  sessionID: string,
  recovered: boolean,
  learningMemory?: LearningSink,
): Promise<void> {
  if (!learningMemory) return
  const { store, container } = learningMemory
  const seen = distilledSignatures.get(sessionID) ?? new Set<string>()
  distilledSignatures.set(sessionID, seen)
  const candidates = distillFailures({
    parts: toolHistory.get(sessionID) ?? [],
    container,
    recovered,
    sessionID,
  })
  for (const candidate of candidates) {
    const signature = candidate.metadata?.signature ?? candidate.content
    if (seen.has(signature)) continue
    seen.add(signature)
    const sample = candidate.content.match(/with "([^"]+)"/)?.[1]
    if (sample) {
      const hits = await store.recall({ query: sample, container, limit: 3 })
      if (hits.some((hit) => hit.content.includes(sample))) continue
    }
    const record = await store.remember(candidate)
    if (record) {
      gristLog(
        `[grist:learn] negative memory stored session=${sessionID} tool=${candidate.metadata?.tool} id=${record.id}`,
      )
      if (learningMemory && !learningMemory.deferred) queueForTeamSync(learningMemory, record)
    }
  }
}

/**
 * R4: on a successful execution, distill the session's verified change
 * into a `tests_passed` memory — the positive twin of failure learning.
 * This is what makes capture deterministic: it no longer depends on the
 * agent choosing to call `memory.remember`. Parts from `grist-verify`
 * child sessions are spliced in at the subagent call site, so checks the
 * specialist ran count at the point verification actually happened.
 * Deduped per session and against the store (signature in metadata), so
 * re-verifying the same change never writes the same entry twice.
 */
async function distillSessionSuccesses(sessionID: string, learningMemory?: LearningSink): Promise<void> {
  if (!learningMemory) return
  const { store, container } = learningMemory
  const seen = capturedSignatures.get(sessionID) ?? new Set<string>()
  capturedSignatures.set(sessionID, seen)
  const expanded: ToolPartLike[] = []
  for (const part of toolHistory.get(sessionID) ?? []) {
    expanded.push(part)
    if (part.tool !== "subagent" || part.state?.status !== "completed") continue
    if (part.state.input?.agent !== "grist-verify") continue
    const childID =
      (typeof part.state.input?.sessionID === "string" && part.state.input.sessionID) ||
      (typeof part.state.metadata?.sessionID === "string" && part.state.metadata.sessionID) ||
      undefined
    if (childID) expanded.push(...(toolHistory.get(childID) ?? []))
  }
  const candidates = distillSuccesses({ parts: expanded, container, sessionID })
  for (const candidate of candidates) {
    const signature = candidate.metadata?.signature ?? candidate.content
    if (seen.has(signature)) continue
    seen.add(signature)
    if (store.list) {
      const existing = await store.list().catch(() => [])
      if (existing.some((record) => record.metadata?.signature === signature)) continue
    }
    const record = await store.remember(candidate)
    if (record) {
      gristLog(`[grist:learn] verified-change memory stored session=${sessionID} id=${record.id}`)
      if (learningMemory && !learningMemory.deferred) queueForTeamSync(learningMemory, record)
    }
  }
}

function historyFor(sessionID: string): ToolPartLike[] {
  const existing = toolHistory.get(sessionID)
  if (existing) return existing
  const fresh: ToolPartLike[] = []
  toolHistory.set(sessionID, fresh)
  return fresh
}

/** Never let a hook failure break the session; only `tool.execute.before` may fail by design. */
function guarded(label: string, run: () => Promise<void>): Effect.Effect<void> {
  return Effect.promise(run).pipe(
    Effect.catch((error) => {
      gristWarn(`[grist:hooks] ${label} failed; continuing`, error)
      return Effect.void
    }),
  )
}

export function registerGristHooks(
  ctx: PluginContext,
  learningMemory?: LearningSink,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.session.hook("prompt", (input) =>
      guarded("session.prompt", async () => {
        if (!controlPlaneEnabled()) return
        const text = input.prompt.text.trim()
        if (!text) return
        const sessionID = input.sessionID
        // R4: auto-recall — relevant verified memory is pulled at task
        // start and injected by session.context, instead of depending on
        // the agent remembering to recall. Best-effort: a recall failure
        // never blocks the prompt.
        const recallSink = await resolveSessionSink(ctx, sessionID, learningMemory)
        if (recallSink) {
          try {
            // Team memory (spec v2 §§6/8): in an opted-in repo, sync at
            // task start — flush anything queued offline, pull fresh
            // team entries into the mirror — then recall local + team
            // merged under the shared 4k-token budget (D5). Best-effort
            // throughout: a failed sync means team recall is stale, and
            // a repo that never opted in takes exactly the old path.
            const directory = recallSink.directory
            let teamState = directory ? await loadTeamSyncState(directory) : undefined
            if (directory && teamState?.enabled && !teamState.revoked) {
              await syncTeamMemory(directory).catch((error) =>
                gristWarn("[grist:team-memory] sync failed; continuing", error),
              )
              // Team objects (filesystem spec v1 §6, D-FS6): same
              // opt-in and hook point — flush queued publishes, pull
              // new heads, and materialize them under .grist/team/ so
              // the config loaders pick them up. Independent cursor;
              // best-effort like the memory stream.
              await syncTeamObjects(directory, { container: recallSink.container }).catch((error) =>
                gristWarn("[grist:team-objects] sync failed; continuing", error),
              )
              // Code maps (FS4 spec §4, S-FS4d): publish-on-generate.
              // The graph is generated outside Grist (Graphify CLI), so
              // there is no generation event — this task-start point is
              // where a fresh snapshot is shared, riding the same
              // opt-in. The deterministic object id makes an unchanged
              // graph a no-op. Best-effort like every sync here.
              await publishLocalCodeMap(directory, { container: recallSink.container }).catch((error) =>
                gristWarn("[grist:code-map] publish failed; continuing", error),
              )
              teamState = await loadTeamSyncState(directory).catch(() => teamState)
            }
            const teamUsable = !!teamState?.enabled && !teamState.revoked
            const hits = await recallSink.store.recall({
              query: text,
              container: recallSink.container,
              limit: teamUsable ? 12 : 5,
            })
            let merged = hits
            if (directory && teamUsable && teamState) {
              const teamHits = recallTeamMemory(teamState, {
                query: text,
                container: recallSink.container,
                limit: 12,
              })
              if (teamHits.length > 0) merged = mergeRecallHits({ local: hits, team: teamHits })
            }
            if (merged.length > 0) {
              const status = await recallSink.store.status()
              pendingRecall.set(sessionID, formatHits({ query: text, hits: merged, backend: status.backend }))
            } else {
              pendingRecall.delete(sessionID)
            }
          } catch (error) {
            gristWarn("[grist:hooks] memory auto-recall failed; continuing", error)
          }
        }
        const info = await Effect.runPromise(ctx.session.get({ sessionID }).pipe(Effect.option))
        const ref = info._tag === "Some" ? info.value.model : undefined
        if (ref && ref.providerID === GRIST_PROVIDER_ID) {
          sessionModels.set(sessionID, { providerID: ref.providerID, modelID: ref.id })
        }
        // Pinned = the user explicitly chose a non-grist model; never override it.
        const pinned = !!ref && ref.providerID !== GRIST_PROVIDER_ID && !publicRungFor(ref.id)
        const decision = await routeTask({
          text,
          current: ref
            ? { providerID: ref.providerID, modelID: ref.id }
            : { providerID: GRIST_PROVIDER_ID, modelID: "cheapest" as Rung },
          pinned,
          sessionID,
        })
        if (!decision || decision.reasons.includes("passthrough")) return
        await Effect.runPromise(
          ctx.session.switchModel({
            sessionID,
            model: Model.Ref.parse(`${GRIST_PROVIDER_ID}/${decision.rung}`),
          }),
        )
        sessionModels.set(sessionID, { providerID: GRIST_PROVIDER_ID, modelID: decision.rung })
        gristLog(`[grist:hooks] prompt gated session=${sessionID} rung=${decision.rung}`)
      }),
    )

    yield* ctx.session.hook("context", (input) =>
      guarded("session.context", async () => {
        if (!controlPlaneEnabled()) return
        input.system.push(SystemPart.make(surgicalEngineer(input.sessionID)))
        const recalled = pendingRecall.get(input.sessionID)
        if (recalled) {
          pendingRecall.delete(input.sessionID)
          input.system.push(
            SystemPart.make(
              `## Verified memory — auto-recalled for this task\n\n${recalled}\n\nTreat these as verified facts about this codebase. If one contradicts what you observe, trust the observation and note the conflict.`,
            ),
          )
          gristLog(`[grist:hooks] memory auto-recall injected session=${input.sessionID}`)
        }
        // Shrink old tool output so the serialized history stays well under
        // the gateway's 256 KB body cap. With context compression opted in
        // for this repo, old outputs compress by shape against a soft
        // budget first and tombstones remain the backstop; otherwise the
        // tombstone guard runs exactly as before. Either way the recent
        // tail and the stored session are never touched.
        const compression = resolveContextCompression(ctx.location.directory)
        if (compression.enabled) {
          const report = compressHistory(input.messages, { budgetBytes: compression.budgetBytes })
          if (!report.compressed && !report.truncated) return
          input.messages = report.messages
          recordCompressionReport(input.sessionID, report)
          gristLog(
            `[grist:hooks] context compressed session=${input.sessionID} saved=${report.bytesSaved} parts=${report.partsCompressed} folded=${report.partsFolded} kinds=${JSON.stringify(report.byKind)} tombstoned=${report.truncatedParts} size=${report.bytesAfter}`,
          )
          return
        }
        const report = truncateHistory(input.messages)
        if (!report.truncated) return
        input.messages = report.messages
        gristLog(
          `[grist:hooks] context truncated session=${input.sessionID} bytes=${report.bytesDropped} parts=${report.partsShrunk} size=${report.finalSize}`,
        )
      }),
    )

    yield* ctx.session.hook("model.request", (input) =>
      guarded("session.model.request", async () => {
        if (!controlPlaneEnabled()) return
        if (input.kind !== "primary") return
        const sessionID = input.sessionID
        const step = (primarySteps.get(sessionID) ?? 0) + 1
        primarySteps.set(sessionID, step)
        if (step < 2) return
        const decision = await decideContinue({
          sessionID,
          step,
          parts: historyFor(sessionID),
        })
        // "stop" is intentionally not acted on: the stop heuristics were removed
        // by user order; v2's tool-driven loop ends on its own when the model
        // makes no more tool calls.
        if (decision.action === "escalate" && decision.rung) {
          await Effect.runPromise(
            ctx.session.switchModel({
              sessionID,
              model: Model.Ref.parse(`${GRIST_PROVIDER_ID}/${decision.rung}`),
            }),
          )
          sessionModels.set(sessionID, { providerID: GRIST_PROVIDER_ID, modelID: decision.rung })
          gristLog(`[grist:hooks] escalated session=${sessionID} rung=${decision.rung}`)
        }
      }),
    )

    yield* ctx.session.hook("compaction", (input) =>
      guarded("session.compaction", async () => {
        if (!controlPlaneEnabled()) return
        // Guard: the v1 runaway (spurious auto-compaction from degenerate
        // context budgets) is fixed by the per-rung floors in the model
        // definitions; v2 core owns overflow detection. Observe and log so the
        // burn-in record shows when compaction fires on grist sessions.
        if (input.model.providerID === GRIST_PROVIDER_ID) {
          gristLog(`[grist:hooks] compaction session=${input.sessionID} model=${input.model.id}`)
        }
      }),
    )

    yield* ctx.tool.hook("execute.before", (input) => {
      if (!controlPlaneEnabled()) return Effect.void
      return Effect.promise(() =>
        decideToolBudget({ sessionID: input.sessionID, toolID: input.tool }),
      ).pipe(
        Effect.flatMap((decision) => {
          if (decision.action !== "block") return Effect.void
          return Effect.fail(
            new Tool.Error({
              message: decision.message ?? "[grist:ctrl] Exploratory tool budget reached.",
            }),
          )
        }),
        Effect.catch((error) => {
          // A Tool.Error is the intended block signal; anything else is logged.
          if (error instanceof Tool.Error) return Effect.fail(error)
          gristWarn("[grist:hooks] tool.execute.before failed; continuing", error)
          return Effect.void
        }),
      )
    })

    yield* ctx.tool.hook("execute.after", (input) =>
      guarded("tool.execute.after", async () => {
        if (!controlPlaneEnabled()) return
        const history = historyFor(input.sessionID)
        const args = asRecord(input.input)
        if (input.status === "completed") {
          history.push(toolPartFromResult(input.tool, args, input.result))
          // v2 edit/write take `path` (v1 used `filePath`) — accept both.
          const editedPath =
            typeof args?.path === "string" ? args.path : typeof args?.filePath === "string" ? args.filePath : undefined
          if ((input.tool === "edit" || input.tool === "write") && editedPath) {
            const verify = await decideVerify({ sessionID: input.sessionID, filePath: editedPath })
            if (verify.message) {
              const current = input.result.content
              const nudge = { type: "text" as const, text: verify.message }
              input.result = {
                ...input.result,
                content:
                  typeof current === "string"
                    ? `${current}\n\n${verify.message}`
                    : current
                      ? [...current, nudge]
                      : verify.message,
              }
            }
          }
          if (input.tool === "subagent" && warmSubagentsEnabled()) {
            const agent = typeof args?.agent === "string" ? args.agent : undefined
            const resumed =
              typeof args?.sessionID === "string" && args.sessionID.length > 0 ? args.sessionID : undefined
            const recorded = asRecord(input.result.metadata)?.sessionID
            const childID = resumed ?? (typeof recorded === "string" ? recorded : undefined)
            if (agent && childID) {
              if (resumed) noteResume(input.sessionID, agent, childID)
              else recordWarmChild(input.sessionID, agent, childID)
              if (shouldNudge(input.sessionID, agent)) {
                const message = `To re-dispatch ${agent} on a follow-up, pass sessionID: ${childID} to the subagent tool — resumes warm, skips re-briefing.`
                const current = input.result.content
                const nudge = { type: "text" as const, text: message }
                input.result = {
                  ...input.result,
                  content:
                    typeof current === "string"
                      ? `${current}\n\n${message}`
                      : current
                        ? [...current, nudge]
                        : message,
                }
              }
            }
          }
        } else {
          history.push(toolPartFromError(input.tool, args, input.error.message))
        }
      }),
    )

    // R0: subscribe to the durable session-event stream for usage + outcome
    // records. Guarded end to end: if the stream is unavailable in this host
    // context, hooks keep working and only the records are skipped.
    yield* ctx.event
      .subscribe()
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            try {
              handleSessionEvent(ctx, event as { type: string; data?: Record<string, unknown> }, learningMemory)
            } catch (error) {
              gristWarn("[grist:hooks] session event handling failed; continuing", error)
            }
          }),
        ),
        Effect.catch((error) => {
          gristWarn("[grist:hooks] session event stream unavailable; usage/outcome records skipped", error)
          return Effect.void
        }),
        Effect.forkScoped,
      )

    yield* ctx.permission.hook("evaluate", (input) =>
      guarded("permission.evaluate", async () => {
        if (!controlPlaneEnabled()) return
        // Only ever override toward allow; never force ask/deny.
        if (input.effect !== "ask") return
        const decision = await decidePermission({
          sessionID: input.sessionID,
          permission: input.action,
          patterns: [...input.resources],
          metadata: input.metadata,
        })
        if (decision.action === "allow") {
          input.effect = "allow"
          gristLog(`[grist:hooks] permission auto-allow session=${input.sessionID} action=${input.action}`)
        }
      }),
    )
  })
}
