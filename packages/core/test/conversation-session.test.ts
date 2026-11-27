import { describe, expect, setSystemTime } from "bun:test"
import path from "path"
import { eq } from "drizzle-orm"
import { DateTime, Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable } from "@opencode/core/session/sql"
import { ConversationRegistry, groupedID } from "@opencode/core/conversation/registry"
import { ConversationTable } from "@opencode/core/conversation/sql"
import { initGit } from "./fixture/git"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Project.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      ConversationRegistry.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      offlineModels,
    ],
  ),
)

const withRepo = <A, E, R>(f: (location: Location.Ref) => Effect.Effect<A, E, R>) =>
  tmpdirScoped().pipe(
    Effect.flatMap((tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => initGit(tmp.path))
        return yield* f(Location.Ref.make({ directory: AbsolutePath.make(path.resolve(tmp.path)) }))
      }),
    ),
  )

const storedConversation = (sessionID: Session.Info["id"]) =>
  Database.Service.use(({ db }) =>
    db
      .select({ conversation_id: SessionTable.conversation_id })
      .from(SessionTable)
      .where(eq(SessionTable.id, sessionID))
      .get()
      .pipe(Effect.orDie, Effect.map((row) => row?.conversation_id ?? null)),
  )

describe("Session conversation association", () => {
  it.live("records the conversation a session was created in", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const projects = yield* Project.Service
        const project = yield* projects.resolve(location.directory)
        const conversations = yield* ConversationRegistry.Service
        const conversation = yield* conversations.create({ projectID: project.id, title: "linked" })
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location, conversationID: conversation.id })
        expect(created.conversationID).toBe(conversation.id)
        expect((yield* sessions.get(created.id)).conversationID).toBe(conversation.id)
        expect(yield* storedConversation(created.id)).toBe(conversation.id)
      }),
    ),
  )

  it.live("untargeted sessions record no conversation", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const created = yield* sessions.create({ location })
        expect(created.conversationID).toBeUndefined()
        expect((yield* sessions.get(created.id)).conversationID).toBeUndefined()
        // The stored shape of every pre-conversation session: NULL, with no
        // migration rewrite of historical rows.
        expect(yield* storedConversation(created.id)).toBeNull()
      }),
    ),
  )

  it.live("children inherit the parent conversation; an explicit conversation wins", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const projects = yield* Project.Service
        const project = yield* projects.resolve(location.directory)
        const conversations = yield* ConversationRegistry.Service
        const parentConversation = yield* conversations.create({ projectID: project.id, title: "parent" })
        const ownConversation = yield* conversations.create({ projectID: project.id, title: "own" })
        const sessions = yield* Session.Service
        const parent = yield* sessions.create({ location, conversationID: parentConversation.id })
        const child = yield* sessions.create({ parentID: parent.id })
        expect(child.conversationID).toBe(parentConversation.id)
        const targeted = yield* sessions.create({ parentID: parent.id, conversationID: ownConversation.id })
        expect(targeted.conversationID).toBe(ownConversation.id)
      }),
    ),
  )

  it.live("the registry composes a conversation's sessions in creation order", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const projects = yield* Project.Service
        const project = yield* projects.resolve(location.directory)
        const conversations = yield* ConversationRegistry.Service
        const conversation = yield* conversations.create({ projectID: project.id, title: "composed" })
        const sessions = yield* Session.Service
        const first = yield* sessions.create({ location, conversationID: conversation.id })
        const second = yield* sessions.create({ location, conversationID: conversation.id })
        yield* sessions.create({ location })
        const fetched = yield* conversations.get(conversation.id)
        expect(fetched?.sessionIDs).toEqual([first.id, second.id])
        const list = yield* conversations.list({ projectID: project.id })
        expect(list.find((entry) => entry.id === conversation.id)?.sessionIDs).toEqual([first.id, second.id])
      }),
    ),
  )
})

const snapshotRows = Database.Service.use(({ db }) =>
  Effect.gen(function* () {
    const sessions = yield* db.select().from(SessionTable).all().pipe(Effect.orDie)
    const conversations = yield* db.select().from(ConversationTable).all().pipe(Effect.orDie)
    return { sessions, conversations }
  }),
)

const setSessionTitle = (sessionID: Session.Info["id"], title: string) =>
  Database.Service.use(({ db }) =>
    db.update(SessionTable).set({ title }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie),
  )

describe("Conversation grouping (S-CONV2)", () => {
  it.live("an unlinked session appears in list under its auto-created conversation", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const projects = yield* Project.Service
        const project = yield* projects.resolve(location.directory)
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location })
        yield* setSessionTitle(session.id, "Fix the parser")
        const conversations = yield* ConversationRegistry.Service
        const list = yield* conversations.list({ projectID: project.id })
        const grouped = list.find((entry) => entry.id === groupedID(session.id))
        expect(grouped).toBeDefined()
        expect(grouped?.projectID).toBe(project.id)
        expect(grouped?.title).toBe("Fix the parser")
        expect(grouped?.status).toBe("active")
        expect(grouped?.sessionIDs).toEqual([session.id])
        expect(grouped && DateTime.toEpochMillis(grouped.time.created)).toBe(
          DateTime.toEpochMillis(session.time.created),
        )
      }),
    ),
  )

  it.live("get resolves an auto-created conversation id and nothing else changes", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const projects = yield* Project.Service
        const project = yield* projects.resolve(location.directory)
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location })
        const conversations = yield* ConversationRegistry.Service
        const fetched = yield* conversations.get(groupedID(session.id))
        expect(fetched?.sessionIDs).toEqual([session.id])
        const listed = (yield* conversations.list({ projectID: project.id })).find(
          (entry) => entry.id === groupedID(session.id),
        )
        expect(fetched).toEqual(listed)
      }),
    ),
  )

  it.live("grouping writes nothing: session and conversation rows are byte-identical across list and get", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const projects = yield* Project.Service
        const project = yield* projects.resolve(location.directory)
        const conversations = yield* ConversationRegistry.Service
        const stored = yield* conversations.create({ projectID: project.id, title: "stored" })
        const sessions = yield* Session.Service
        yield* sessions.create({ location, conversationID: stored.id })
        const unlinked = yield* sessions.create({ location })
        yield* sessions.create({ location, conversationID: groupedID(unlinked.id) })
        const before = yield* snapshotRows
        yield* conversations.list({ projectID: project.id })
        yield* conversations.get(groupedID(unlinked.id))
        yield* conversations.get(stored.id)
        const after = yield* snapshotRows
        expect(after).toEqual(before)
        expect(after.conversations).toHaveLength(1)
      }),
    ),
  )

  it.live("stored conversations and grouped sessions merge in creation order", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const projects = yield* Project.Service
        const project = yield* projects.resolve(location.directory)
        const conversations = yield* ConversationRegistry.Service
        const sessions = yield* Session.Service
        setSystemTime(new Date("2026-11-24T10:00:00.000Z"))
        const stored = yield* conversations.create({ projectID: project.id, title: "stored" })
        setSystemTime(new Date("2026-11-24T11:00:00.000Z"))
        const unlinked = yield* sessions.create({ location })
        setSystemTime(new Date("2026-11-24T12:00:00.000Z"))
        const newer = yield* conversations.create({ projectID: project.id, title: "newer" })
        setSystemTime()
        const list = yield* conversations.list({ projectID: project.id })
        expect(list.map((entry) => entry.id)).toEqual([newer.id, groupedID(unlinked.id), stored.id])
      }),
    ),
  )

  it.live("a session created into a grouped conversation joins its seed's group", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const projects = yield* Project.Service
        const project = yield* projects.resolve(location.directory)
        const sessions = yield* Session.Service
        const seed = yield* sessions.create({ location })
        const continuation = yield* sessions.create({ location, conversationID: groupedID(seed.id) })
        const conversations = yield* ConversationRegistry.Service
        const list = yield* conversations.list({ projectID: project.id })
        expect(list).toHaveLength(1)
        expect(list[0].id).toBe(groupedID(seed.id))
        expect(list[0].sessionIDs).toEqual([seed.id, continuation.id])
        const fetched = yield* conversations.get(groupedID(seed.id))
        expect(fetched?.sessionIDs).toEqual([seed.id, continuation.id])
        // The group is still not a stored conversation.
        expect((yield* snapshotRows).conversations).toHaveLength(0)
      }),
    ),
  )

  it.live("an archived unlinked session groups as an archived conversation", () =>
    withRepo((location) =>
      Effect.gen(function* () {
        const projects = yield* Project.Service
        const project = yield* projects.resolve(location.directory)
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location })
        yield* Database.Service.use(({ db }) =>
          db
            .update(SessionTable)
            .set({ time_archived: Date.now() })
            .where(eq(SessionTable.id, session.id))
            .run()
            .pipe(Effect.orDie),
        )
        const conversations = yield* ConversationRegistry.Service
        const list = yield* conversations.list({ projectID: project.id })
        expect(list.find((entry) => entry.id === groupedID(session.id))?.status).toBe("archived")
      }),
    ),
  )

})
