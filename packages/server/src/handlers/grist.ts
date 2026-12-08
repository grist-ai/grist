import { Location } from "@opencode/core/location"
import { Session } from "@opencode/core/session"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionID } from "@opencode/schema/session-id"
import { SessionMessage } from "@opencode/schema/session-message"
import { Conversation } from "@opencode/schema/conversation"
import { CheckpointID } from "@opencode/schema/environment-id"
import { Project } from "@opencode/core/project"
import { ConversationRegistry } from "@opencode/core/conversation/registry"
import { EnvironmentRegistry } from "@opencode/core/environment/registry"
import { EnvironmentCheckpoint } from "@opencode/core/environment/checkpoint"
import { InvalidRequestError } from "@opencode/protocol/errors"
import {
  buildCodeMap,
  buildDisplayGraph,
  containerForDirectory,
  createFileStore,
  createGraphifyProvider,
  createMemoryStore,
  DEFAULT_GATEWAY_URL,
  draftFanoutProposal,
  executeActorRun,
  executeFanoutRun,
  listAttested,
  listAvailableActors,
  loadActorPolicy,
  loadGraphifyDocument,
  loadInviteConfig,
  memoryForConversation,
  meteredSpendFromOutcomes,
  postedStream,
  saveActorPolicy,
  summarizeGraph,
  type ActorPolicy,
  type ActorSessionTransfer,
  type MemoryRecord,
} from "@grist-ai/logic"
import { Cause, Effect, Schema } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { readFile } from "node:fs/promises"
import { Api } from "../api"
import { pollLogin, startLogin } from "./login-session"
import { stopRuns, trackRun } from "./run-registry"

/**
 * D5 — Grist surfaces over the location's project: the memory store
 * (file backend; `<project>/.grist/memory.json` is the source of truth)
 * and the code map (Graphify graph at `<project>/graphify-out/`).
 */
export const GristHandler = HttpApiBuilder.group(Api, "server.grist", (handlers) =>
  Effect.gen(function* () {
    const sessionService = yield* Session.Service
    const transfer = yield* SessionTransfer.Service
    const environments = yield* EnvironmentRegistry.Service
    const checkpoints = yield* EnvironmentCheckpoint.Service
    const conversations = yield* ConversationRegistry.Service
    // Recording a settled run as a session is bookkeeping: the
    // run's result is already true (and its graded memory record
    // already written by the spine) before this step runs. The
    // import resolves the project through spawned git calls, and
    // on macOS a spawned git's completion signal can be lost — the
    // child exits and the run never returns — which wedged this
    // import past every in-process timeout (seen live 2026-12-03
    // and 2026-12-04: the run settled and recorded its memory
    // entry in ~0.1s while the response never came back, leaving
    // the composer showing the run as in flight). So handlers
    // return the run's result FIRST and record through
    // recordDetached; the recording itself stays bounded and
    // logged on failure, and the git reads beneath it now carry
    // their own timeouts.
    const recordSession = (raw: ActorSessionTransfer, directory: string) =>
      Schema.decodeUnknownEffect(SessionTransfer.Data)(raw).pipe(
        Effect.flatMap((data) =>
          transfer.import({
            data: { info: data.info, messages: data.messages },
            location: { directory: AbsolutePath.make(directory) },
          }),
        ),
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () =>
            Effect.logError("grist: recording a settled run as a session timed out; the run result stands", {
              sessionID: raw.info.id,
            }),
        }),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logError("grist: recording a settled run as a session failed; the run result stands", {
                cause,
                sessionID: raw.info.id,
              }),
        ),
        Effect.asVoid,
      )
    // Fire-and-forget recording: the fiber is detached, so even a
    // recording that wedges below Effect's interruption (the lost
    // git completion above) cannot hold the response that has
    // already been returned.
    const recordDetached = (raw: ActorSessionTransfer, directory: string) =>
      recordSession(raw, directory).pipe(Effect.forkDetach, Effect.asVoid)
    return handlers
      .handle("grist.actor.list", () =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          // The picker's read model (S-FAN1): registrations and
          // built-ins for this location's project, each with its
          // presence-only availability on this machine.
          const actors = yield* Effect.promise(() => listAvailableActors(location.project.directory))
          return { actors }
        }),
      )
      .handle("grist.actor.run", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const directory = location.project.directory
          // The stop registry (grist.runs.stop): this run's
          // controller is reachable by conversation — the payload's
          // when named, the resolved one otherwise — until the run
          // settles (the finally on the spine call untracks it).
          const controller = new AbortController()
          const untracks: Array<() => void> = []
          if (ctx.payload.conversationID !== undefined)
            untracks.push(trackRun(ctx.payload.conversationID, controller))
          // The spine is promise-based (it spawns processes); the
          // host hooks it needs from this server are Effects, bridged
          // through the request's own context so they run with the
          // same services and location as this handler.
          const run = Effect.runPromiseWith(yield* Effect.context())
          const result = yield* Effect.tryPromise({
            try: () =>
              executeActorRun({
                directory,
                actor: ctx.payload.actor,
                message: ctx.payload.message,
                ...(ctx.payload.conversationID !== undefined ? { conversationID: ctx.payload.conversationID } : {}),
                ...(ctx.payload.title !== undefined ? { title: ctx.payload.title } : {}),
                signal: controller.signal,
                newSessionID: () => SessionID.create(),
                newMessageID: () => SessionMessage.ID.create(),
                host: {
                  projectID: location.project.id,
                  recordDirectory: directory,
                  resolveConversation: async ({ conversationID, title }) => {
                    const resolved = await run(
                      Effect.gen(function* () {
                        if (conversationID !== undefined) {
                          const found = yield* conversations.get(Conversation.ID.make(conversationID))
                          if (!found || found.projectID !== location.project.id)
                            return { error: `Conversation not found: ${conversationID}` }
                          return { id: found.id, title: found.title }
                        }
                        const created = yield* conversations
                          .create({ projectID: location.project.id, title })
                          .pipe(Effect.mapError(conversationError))
                        return { id: created.id, title: created.title }
                      }).pipe(
                        Effect.catch((error) =>
                          Effect.succeed({
                            error: error instanceof InvalidRequestError ? error.message : "Conversation could not be resolved",
                          }),
                        ),
                      ),
                    )
                    // From here the run is stoppable under the
                    // conversation it is actually running in.
                    if (!("error" in resolved)) untracks.push(trackRun(resolved.id, controller))
                    return resolved
                  },
                  conversationView: (conversationID) =>
                    run(
                      Effect.gen(function* () {
                        const conversation = yield* conversations.get(Conversation.ID.make(conversationID))
                        if (!conversation) return undefined
                        const sessions = yield* Effect.forEach(conversation.sessionIDs, (sessionID) =>
                          Effect.gen(function* () {
                            const messages = yield* conversations.messages({ sessionID })
                            const info = yield* Effect.option(sessionService.get(sessionID))
                            const actorValue = info._tag === "Some" ? info.value.metadata?.actor : undefined
                            const gradeValue = info._tag === "Some" ? info.value.metadata?.outcome_grade : undefined
                            return {
                              sessionID,
                              actor: typeof actorValue === "string" && actorValue ? actorValue : undefined,
                              outcomeGrade: (["verified", "attested", "failed"] as const).find(
                                (grade) => grade === gradeValue,
                              ),
                              messages,
                            }
                          }),
                        )
                        const store = createFileStore({ cwd: directory })
                        const records = yield* Effect.promise(() => store.list!())
                        return {
                          stream: postedStream(sessions),
                          memory: memoryForConversation(records, conversation.sessionIDs),
                        }
                      }).pipe(Effect.catch(() => Effect.succeed(undefined))),
                    ),
                },
              }).finally(() => {
                for (const untrack of untracks) untrack()
              }),
            catch: (error) =>
              new InvalidRequestError({
                message: error instanceof Error ? error.message : "Actor run failed",
              }),
          })
          if (result.kind === "error") return yield* new InvalidRequestError({ message: result.message })
          // The response below carries the run's result; recording
          // the settled transcript happens in the background (see
          // recordDetached) and can never hold it back.
          yield* recordDetached(result.transfer, directory)
          return {
            sessionID: result.sessionID,
            conversationID: result.conversationID,
            actor: result.actor,
            driver: result.driver,
            status: result.status,
            grade: result.grade,
            ...(result.text !== undefined ? { text: result.text } : {}),
            ...(result.error !== undefined ? { error: result.error } : {}),
          }
        }),
      )
      .handle("grist.runs.stop", (ctx) => Effect.sync(() => ({ stopped: stopRuns(ctx.payload.conversationID) })))
      .handle("grist.actorPolicy.get", () =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const directory = location.project.directory
          const own = containerForDirectory(directory)
          const loaded = yield* Effect.promise(() => loadActorPolicy(directory).catch(() => undefined))
          const store = createMemoryStore({ cwd: directory })
          const records = store?.list
            ? yield* Effect.promise(() => store.list!().catch(() => [] as MemoryRecord[]))
            : ([] as MemoryRecord[])
          const spend = meteredSpendFromOutcomes({
            records,
            attested: listAttested({ cwd: directory, container: own }),
            container: own,
          })
          const policy = loaded?.policy
          return {
            present: policy !== undefined,
            container: loaded?.container ?? own,
            own: loaded ? loaded.container === own : true,
            deny: policy?.deny ?? [],
            allow: policy?.allow ?? [],
            ...(policy?.metered_cap_usd !== undefined ? { meteredCapUsd: policy.metered_cap_usd } : {}),
            denyMcpServers: policy?.deny_mcp_servers ?? [],
            denyMcpTools: policy?.deny_mcp_tools ?? [],
            denyMcpEffects: policy?.deny_mcp_effects ?? [],
            meteredSpendUsd: spend.spendUsd,
            meteredRuns: spend.meteredRuns,
            unpricedRuns: spend.unpricedRuns,
          }
        }),
      )
      .handle("grist.actorPolicy.set", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const p = ctx.payload
          const policy: ActorPolicy = {
            version: 1,
            deny: [...p.deny],
            ...(p.allow.length > 0 ? { allow: [...p.allow] } : {}),
            ...(p.meteredCapUsd !== undefined ? { metered_cap_usd: p.meteredCapUsd } : {}),
            ...(p.denyMcpServers.length > 0 ? { deny_mcp_servers: [...p.denyMcpServers] } : {}),
            ...(p.denyMcpTools.length > 0 ? { deny_mcp_tools: [...p.denyMcpTools] } : {}),
            ...(p.denyMcpEffects.length > 0 ? { deny_mcp_effects: [...p.denyMcpEffects] } : {}),
          }
          const result = yield* Effect.promise(() => saveActorPolicy(location.project.directory, policy))
          if (!result.ok) return yield* new InvalidRequestError({ message: result.error })
          return { stored: result.stored, container: result.container }
        }),
      )
      .handle("grist.account.get", () =>
        Effect.sync(() => {
          const config = loadInviteConfig()
          return {
            signedIn: config !== undefined,
            ...(config ? { kind: config.kind } : {}),
            gatewayUrl: config?.gatewayUrl ?? (process.env.GRIST_GATEWAY_URL?.trim() || DEFAULT_GATEWAY_URL),
          }
        }),
      )
      .handle("grist.account.loginStart", () =>
        Effect.gen(function* () {
          const gatewayUrl = process.env.GRIST_GATEWAY_URL?.trim() || DEFAULT_GATEWAY_URL
          return yield* Effect.tryPromise({
            try: () => startLogin(gatewayUrl),
            catch: (error) =>
              new InvalidRequestError({
                message: `Couldn't reach the gateway at ${gatewayUrl}: ${error instanceof Error ? error.message : "unknown error"}`,
              }),
          })
        }),
      )
      .handle("grist.account.loginPoll", () =>
        Effect.promise(() => pollLogin()).pipe(Effect.map((status) => ({ status }))),
      )
      .handle("grist.fanout.propose", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const directory = location.project.directory
          const actors = yield* Effect.promise(() => listAvailableActors(directory))
          const available = actors.filter((actor) => actor.available).map((actor) => actor.name)
          if (available.length === 0)
            return yield* new InvalidRequestError({
              message: "No actor is available on this machine — install an agent CLI (Codex, Cursor, Antigravity, …) before fanning out",
            })
          const conversation =
            ctx.payload.conversationID !== undefined
              ? yield* conversations
                  .get(Conversation.ID.make(ctx.payload.conversationID))
                  .pipe(
                    Effect.flatMap((found) =>
                      found && found.projectID === location.project.id
                        ? Effect.succeed(found)
                        : Effect.fail(
                            new InvalidRequestError({ message: `Conversation not found: ${ctx.payload.conversationID}` }),
                          ),
                    ),
                  )
              : yield* conversations
                  .create({
                    projectID: location.project.id,
                    title: ctx.payload.title ?? ctx.payload.message.split("\n")[0]?.slice(0, 80) ?? "Fan-out",
                  })
                  .pipe(Effect.mapError(conversationError))
          // The draft is generated against the conversation's latest
          // session when one exists (generate does not enter its
          // history); a fresh conversation gets a session of its own,
          // which the subtask sessions then join.
          const existing = conversation.sessionIDs.at(-1)
          const sessionID = existing
            ? existing
            : (yield* sessionService
                .create({
                  location: { directory: AbsolutePath.make(directory) },
                  conversationID: conversation.id,
                  title: "Fan-out split",
                })
                .pipe(
                  Effect.mapError(
                    () => new InvalidRequestError({ message: "Could not create a session to draft the split" }),
                  ),
                )).id
          // The drafting step lives with the prompts and the parser
          // in the logic package (ask, one repair pass, one retry of
          // the whole step); generations bridge through the request's
          // own context like the fan-out engine's host hooks do.
          const run = Effect.runPromiseWith(yield* Effect.context())
          const drafted = yield* Effect.tryPromise({
            try: () =>
              draftFanoutProposal(
                (prompt) =>
                  run(
                    sessionService.generate({ sessionID, prompt }).pipe(
                      Effect.mapError(
                        (error) =>
                          new InvalidRequestError({
                            message: `The drafting session failed: ${error instanceof Error ? error.message : "unknown error"}`,
                          }),
                      ),
                    ),
                  ),
                ctx.payload.message,
                available,
              ),
            catch: (error) =>
              error instanceof InvalidRequestError
                ? error
                : new InvalidRequestError({
                    message: `The drafting session failed: ${error instanceof Error ? error.message : "unknown error"}`,
                  }),
          })
          if (!drafted.subtasks) {
            // Keep the raw replies in the server log: without them
            // this failure is a black box (three unparseable drafts
            // in a row on a real Mac, none reproducible on the VM).
            console.error(
              "[fanout-propose] unparseable drafting replies:",
              JSON.stringify({ first: drafted.firstText.slice(0, 1000), repair: drafted.repairText.slice(0, 1000) }),
            )
            return yield* new InvalidRequestError({
              message: "The drafting session did not return a usable split — try again, or rephrase the task",
            })
          }
          return { conversationID: conversation.id, sessionID, subtasks: drafted.subtasks }
        }),
      )
      .handle("grist.fanout.run", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const directory = location.project.directory
          // The stop registry, as on the actor run: the fan-out's
          // controller is reachable by conversation until it settles.
          const controller = new AbortController()
          const untracks: Array<() => void> = []
          if (ctx.payload.conversationID !== undefined)
            untracks.push(trackRun(ctx.payload.conversationID, controller))
          // The fan-out engine is promise-based like the spine; the
          // host hooks bridge through the request's own context, and
          // each settled subtask session is recorded through the
          // transfer service as it completes.
          const run = Effect.runPromiseWith(yield* Effect.context())
          // Subtask and summary sessions are recorded in the
          // background like the actor run's (see recordDetached):
          // the engine already treats recordTransfer as
          // best-effort, and each import is an independent session
          // row, so landing order between them does not matter.
          const importOne = (raw: ActorSessionTransfer) => recordDetached(raw, directory)
          const result = yield* Effect.tryPromise({
            try: () =>
              executeFanoutRun({
                directory,
                message: ctx.payload.message,
                ...(ctx.payload.conversationID !== undefined ? { conversationID: ctx.payload.conversationID } : {}),
                ...(ctx.payload.title !== undefined ? { title: ctx.payload.title } : {}),
                subtasks: ctx.payload.subtasks.map((subtask) => ({
                  title: subtask.title,
                  message: subtask.message,
                  actor: subtask.actor,
                })),
                newFanoutID: () => SessionID.create(),
                newSessionID: () => SessionID.create(),
                newMessageID: () => SessionMessage.ID.create(),
                signal: controller.signal,
                host: {
                  projectID: location.project.id,
                  recordDirectory: directory,
                  resolveConversation: async ({ conversationID, title }) => {
                    const resolved = await run(
                      Effect.gen(function* () {
                        if (conversationID !== undefined) {
                          const found = yield* conversations.get(Conversation.ID.make(conversationID))
                          if (!found || found.projectID !== location.project.id)
                            return { error: `Conversation not found: ${conversationID}` }
                          return { id: found.id, title: found.title }
                        }
                        const created = yield* conversations
                          .create({ projectID: location.project.id, title })
                          .pipe(Effect.mapError(conversationError))
                        return { id: created.id, title: created.title }
                      }).pipe(
                        Effect.catch((error) =>
                          Effect.succeed({
                            error: error instanceof InvalidRequestError ? error.message : "Conversation could not be resolved",
                          }),
                        ),
                      ),
                    )
                    // From here the fan-out is stoppable under the
                    // conversation it is actually running in.
                    if (!("error" in resolved)) untracks.push(trackRun(resolved.id, controller))
                    return resolved
                  },
                  conversationView: (conversationID) =>
                    run(
                      Effect.gen(function* () {
                        const conversation = yield* conversations.get(Conversation.ID.make(conversationID))
                        if (!conversation) return undefined
                        const sessions = yield* Effect.forEach(conversation.sessionIDs, (sessionID) =>
                          Effect.gen(function* () {
                            const messages = yield* conversations.messages({ sessionID })
                            const info = yield* Effect.option(sessionService.get(sessionID))
                            const actorValue = info._tag === "Some" ? info.value.metadata?.actor : undefined
                            const gradeValue = info._tag === "Some" ? info.value.metadata?.outcome_grade : undefined
                            return {
                              sessionID,
                              actor: typeof actorValue === "string" && actorValue ? actorValue : undefined,
                              outcomeGrade: (["verified", "attested", "failed"] as const).find(
                                (grade) => grade === gradeValue,
                              ),
                              messages,
                            }
                          }),
                        )
                        const store = createFileStore({ cwd: directory })
                        const records = yield* Effect.promise(() => store.list!())
                        return {
                          stream: postedStream(sessions),
                          memory: memoryForConversation(records, conversation.sessionIDs),
                        }
                      }).pipe(Effect.catch(() => Effect.succeed(undefined))),
                    ),
                  recordTransfer: async (transferData) => {
                    await run(importOne(transferData))
                  },
                },
              }).finally(() => {
                for (const untrack of untracks) untrack()
              }),
            catch: (error) =>
              new InvalidRequestError({
                message: error instanceof Error ? error.message : "Fan-out failed",
              }),
          })
          if (result.kind === "error") return yield* new InvalidRequestError({ message: result.message })
          // The lineage summary session is recorded in the
          // background, like the subtask sessions handed to
          // recordTransfer during the run.
          yield* importOne(result.summaryTransfer)
          return {
            fanoutID: result.fanoutID,
            conversationID: result.conversationID,
            status: result.status,
            subtasks: result.subtasks,
          }
        }),
      )
      .handle("grist.conversation.list", () =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const list = yield* conversations
            .list({ projectID: location.project.id })
            .pipe(Effect.mapError(conversationError))
          return { conversations: list }
        }),
      )
      .handle("grist.conversation.create", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          return yield* conversations
            .create({ projectID: location.project.id, title: ctx.payload.title, createdBy: ctx.payload.createdBy })
            .pipe(Effect.mapError(conversationError))
        }),
      )
      .handle("grist.conversation.show", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const conversation = yield* conversations.get(ctx.params.id)
          if (!conversation)
            return yield* new InvalidRequestError({
              message: `Conversation not found: ${ctx.params.id}`,
              field: "id",
            })
          // The posted stream is derived here, per read, from the linked
          // sessions' stored messages via the thread-model classification —
          // it is never stored. The memory join is the same read-side join:
          // entries whose session is one of the conversation's sessions.
          const sessions = yield* Effect.forEach(conversation.sessionIDs, (sessionID) =>
            Effect.gen(function* () {
              const messages = yield* conversations.messages({ sessionID })
              // Actor attribution (S-UNI1): a session recorded by an
              // external run carries its actor's name in metadata; a
              // native session carries none, and none is shown.
              const info = yield* Effect.option(sessionService.get(sessionID))
              const actorValue = info._tag === "Some" ? info.value.metadata?.actor : undefined
              // Outcome grade (S-UNI2): an external run's session
              // carries its §4.4 grade in metadata, read back here
              // exactly like the actor name. Anything outside the
              // three grades is not a grade and is not shown.
              const gradeValue = info._tag === "Some" ? info.value.metadata?.outcome_grade : undefined
              return {
                sessionID,
                actor: typeof actorValue === "string" && actorValue ? actorValue : undefined,
                outcomeGrade: (["verified", "attested", "failed"] as const).find((grade) => grade === gradeValue),
                messages,
              }
            }),
          )
          const store = createFileStore({ cwd: location.project.directory })
          const records = yield* Effect.promise(() => store.list!())
          return {
            conversation,
            stream: postedStream(sessions).map((item) => ({ ...item, sessionID: SessionID.make(item.sessionID) })),
            memory: memoryForConversation(records, conversation.sessionIDs),
          }
        }),
      )
      .handle("grist.environment.list", () =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const list = yield* environments
            .list({ projectID: location.project.id })
            .pipe(Effect.mapError(environmentError))
          return { environments: list }
        }),
      )
      .handle("grist.environment.create", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          return yield* environments
            .create({ projectID: location.project.id, name: ctx.payload.name, kind: ctx.payload.kind })
            .pipe(Effect.mapError(environmentError))
        }),
      )
      .handle("grist.environment.remove", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          yield* environments
            .remove({ projectID: location.project.id, name: ctx.payload.name, force: ctx.payload.force ?? false })
            .pipe(Effect.mapError(environmentError))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle("grist.environment.checkpoint.create", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          return yield* checkpoints
            .create({
              projectID: location.project.id,
              name: ctx.payload.name,
              message: ctx.payload.message,
              sessionID: ctx.payload.sessionID,
            })
            .pipe(Effect.mapError(checkpointError))
        }),
      )
      .handle("grist.environment.checkpoint.list", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const list = yield* checkpoints
            .list({ projectID: location.project.id, name: ctx.params.name })
            .pipe(Effect.mapError(checkpointError))
          return { checkpoints: list }
        }),
      )
      .handle("grist.environment.checkpoint.restore", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          if (!/^chk_[A-Za-z0-9_-]+$/.test(ctx.payload.checkpointID))
            return yield* new InvalidRequestError({
              message: `Invalid checkpoint id: ${ctx.payload.checkpointID}`,
              field: "checkpointID",
            })
          return yield* checkpoints
            .restore({
              projectID: location.project.id,
              name: ctx.payload.name,
              checkpointID: CheckpointID.make(ctx.payload.checkpointID),
              force: ctx.payload.force ?? false,
            })
            .pipe(Effect.mapError(checkpointError))
        }),
      )
      .handle("grist.memory.list", () =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const store = createFileStore({ cwd: location.project.directory })
          const status = yield* Effect.promise(() => store.status())
          const records = yield* Effect.promise(() => store.list!())
          return { backend: status.backend, records }
        }),
      )
      .handle("grist.memory.forget", (ctx) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const store = createFileStore({ cwd: location.project.directory })
          const removed = yield* Effect.promise(() => store.forget!(ctx.payload.id))
          if (!removed)
            return yield* new InvalidRequestError({ message: "Memory record not found", field: "id" })
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle("grist.codeMap.get", () =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const provider = createGraphifyProvider({ cwd: location.project.directory })
          const status = yield* Effect.promise(() => provider.status())
          if (!status.available || !status.graphPath)
            return { available: false, detail: status.detail, nodes: 0, edges: 0, top: [] }
          const summary = yield* Effect.tryPromise(() =>
            readFile(status.graphPath!, "utf8").then((raw) =>
              summarizeGraph(loadGraphifyDocument(JSON.parse(raw) as Parameters<typeof loadGraphifyDocument>[0])),
            ),
          ).pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (!summary) return { available: false, detail: "Code map graph could not be read", nodes: 0, edges: 0, top: [] }
          return { available: true, detail: status.detail, ...summary }
        }),
      )
      .handle("grist.codeMap.graph", () =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const provider = createGraphifyProvider({ cwd: location.project.directory })
          const status = yield* Effect.promise(() => provider.status())
          if (!status.available || !status.graphPath)
            return { available: false, detail: status.detail, totalNodes: 0, totalEdges: 0, communities: 0, nodes: [], edges: [] }
          const display = yield* Effect.tryPromise(() =>
            readFile(status.graphPath!, "utf8").then((raw) =>
              buildDisplayGraph(loadGraphifyDocument(JSON.parse(raw) as Parameters<typeof loadGraphifyDocument>[0])),
            ),
          ).pipe(Effect.catch(() => Effect.succeed(undefined)))
          if (!display)
            return {
              available: false,
              detail: "Code map graph could not be read",
              totalNodes: 0,
              totalEdges: 0,
              communities: 0,
              nodes: [],
              edges: [],
            }
          return { available: true, detail: status.detail, ...display }
        }),
      )
      .handle("grist.codeMap.build", () =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          const result = yield* Effect.promise(() => buildCodeMap({ directory: location.project.directory }))
          if (!result.ok) return yield* new InvalidRequestError({ message: result.error })
          return { nodes: result.nodes, edges: result.edges, communities: result.communities }
        }),
      )
  }),
)

function conversationError(error: ConversationRegistry.Error): InvalidRequestError {
  if (error instanceof Project.NotFoundError)
    return new InvalidRequestError({ message: `Project not found: ${error.projectID}` })
  return new InvalidRequestError({ message: `Conversation not found: ${error.conversationID}`, field: "id" })
}

function checkpointError(error: EnvironmentCheckpoint.Error): InvalidRequestError {
  if (error instanceof Project.NotFoundError)
    return new InvalidRequestError({ message: `Project not found: ${error.projectID}` })
  if (error instanceof EnvironmentRegistry.NotFoundError)
    return new InvalidRequestError({ message: `Environment not found: ${error.name}`, field: "name" })
  if (error instanceof EnvironmentCheckpoint.CheckpointNotFoundError)
    return new InvalidRequestError({
      message: `Checkpoint not found: ${error.checkpointID} for environment ${error.environmentName}`,
      field: "checkpointID",
    })
  if (error instanceof EnvironmentCheckpoint.MissingWorktreeError)
    return new InvalidRequestError({
      message: `Environment ${error.environmentName} has no worktree at ${error.directory}; restore a checkpoint to recreate it`,
      field: "name",
    })
  if (error instanceof EnvironmentCheckpoint.DirtyTreeError)
    return new InvalidRequestError({
      message:
        `Environment ${error.environmentName} has changes that are not in the checkpoint: ${error.paths.slice(0, 10).join(", ")}` +
        (error.paths.length > 10 ? ` (and ${error.paths.length - 10} more)` : "") +
        `. Checkpoint them first, or re-run with --force to discard them`,
      field: "name",
    })
  if (error instanceof EnvironmentCheckpoint.VerificationError)
    return new InvalidRequestError({
      message:
        `Restore of checkpoint ${error.checkpointID} for environment ${error.environmentName} failed verification: ` +
        error.differences.slice(0, 10).join("; ") +
        (error.differences.length > 10 ? `; (and ${error.differences.length - 10} more)` : ""),
      field: "checkpointID",
    })
  return new InvalidRequestError({ message: error.message })
}

function environmentError(error: EnvironmentRegistry.Error): InvalidRequestError {
  if (error instanceof Project.NotFoundError)
    return new InvalidRequestError({ message: `Project not found: ${error.projectID}` })
  if (error instanceof EnvironmentRegistry.NotFoundError)
    return new InvalidRequestError({ message: `Environment not found: ${error.name}`, field: "name" })
  if (error instanceof EnvironmentRegistry.NameTakenError)
    return new InvalidRequestError({ message: `Environment name already in use: ${error.name}`, field: "name" })
  if (error instanceof EnvironmentRegistry.LocalImmutableError)
    return new InvalidRequestError({
      message:
        error.operation === "create"
          ? "The local environment always exists and cannot be created"
          : "The local environment cannot be removed",
    })
  if (error instanceof EnvironmentRegistry.SandboxUnavailableError)
    return new InvalidRequestError({ message: "Sandbox environments are not available on this machine" })
  return new InvalidRequestError({
    message:
      "message" in error && typeof error.message === "string" ? error.message : `Environment operation failed: ${error._tag}`,
  })
}
