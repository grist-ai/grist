import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { asc, desc, eq } from "drizzle-orm"
import { Node } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Conversation } from "@opencode/schema/conversation"
import { Session } from "@opencode/schema/session"
import { Database } from "../database/database.js"
import { Project } from "../project.js"
import { ProjectTable } from "../project/sql.js"
import { SessionTable, SessionMessageTable } from "../session/sql.js"
import { ConversationTable } from "./sql.js"

export const ID = Conversation.ID
export type ID = typeof ID.Type

export const Info = Conversation.Info
export type Info = typeof Info.Type

export const CreateInput = Conversation.CreateInput
export type CreateInput = typeof CreateInput.Type

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Conversation.NotFoundError", {
  conversationID: Conversation.ID,
}) {}

export type Error = Project.NotFoundError | NotFoundError

/** One stored session message row, in the raw {type, data} shape the thread model projects. */
export type StoredMessage = {
  type: string
  data: Record<string, unknown>
}

export interface Interface {
  /**
   * All conversations for a project, most recently created first, with their
   * session links composed. Stored conversations are merged with the lazy
   * grouping (S-CONV2, spec §5.4): every session that belongs to no stored
   * conversation appears under an auto-created one-session conversation,
   * derived at read time — no session or conversation rows are ever written
   * by grouping.
   */
  readonly list: (input: { projectID: Project.ID }) => Effect.Effect<Conversation.List, Project.NotFoundError>
  readonly create: (input: CreateInput) => Effect.Effect<Info, Project.NotFoundError>
  /**
   * One conversation by id, with its session links composed; undefined when
   * it does not exist. Grouped (auto-created) conversation ids resolve too.
   */
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  /** Raw stored messages for a session, in seq order — the posted stream's input. */
  readonly messages: (input: { sessionID: Session.ID }) => Effect.Effect<StoredMessage[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ConversationRegistry") {}

type ConversationRow = typeof ConversationTable.$inferSelect
type SessionRow = typeof SessionTable.$inferSelect

/**
 * The auto-created conversation id for an unlinked session (S-CONV2 lazy
 * grouping, spec §5.4): derived deterministically from the session id, so
 * the grouping is a pure read-side derivation — it needs no stored row and
 * no write to the session. Session ids are `ses_` + 26 chars and
 * conversation ids `conv_` + 26 chars from the same generator, so the
 * derived id is well-formed and, carrying the session suffix's random
 * bytes, cannot collide with a minted conversation id in practice.
 */
export const groupedID = (sessionID: Session.ID): Conversation.ID =>
  Conversation.ID.make("conv_" + sessionID.slice(4))

/** The session id a grouped conversation id was derived from, if it has that shape. */
const groupedSeedID = (id: Conversation.ID): Session.ID | undefined =>
  id.startsWith("conv_") ? Session.ID.make("ses_" + id.slice(5)) : undefined

/**
 * One grouped (auto-created) conversation over existing session rows. The
 * seed is the session the conversation is derived from — for a one-session
 * group, the session itself; members are in creation order with the seed
 * first. Title and times come from the sessions; an archived seed reads as
 * an archived conversation. Nothing here is stored.
 */
function groupedInfo(id: Conversation.ID, seed: SessionRow, members: readonly SessionRow[]): Info {
  return Conversation.Info.make({
    id,
    projectID: Project.ID.make(seed.project_id),
    title: seed.title ? seed.title : "Untitled conversation",
    status: seed.time_archived ? "archived" : "active",
    sessionIDs: members.map((member) => member.id),
    time: {
      created: DateTime.makeUnsafe(seed.time_created),
      updated: DateTime.makeUnsafe(Math.max(...members.map((member) => member.time_updated))),
    },
  })
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db

    const project = Effect.fnUntraced(function* (projectID: Project.ID) {
      const row = yield* db.select().from(ProjectTable).where(eq(ProjectTable.id, projectID)).get().pipe(Effect.orDie)
      if (!row) return yield* new Project.NotFoundError({ projectID })
      return row
    })

    // The link lives on the session rows; a conversation's session list is
    // composed from them in creation order, never stored on the conversation.
    const sessionIDs = Effect.fnUntraced(function* (conversationID: Conversation.ID) {
      const rows = yield* db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(eq(SessionTable.conversation_id, conversationID))
        .orderBy(asc(SessionTable.time_created), asc(SessionTable.id))
        .all()
        .pipe(Effect.orDie)
      return rows.map((row) => row.id)
    })

    const fromRow = Effect.fnUntraced(function* (row: ConversationRow) {
      return Conversation.Info.make({
        id: Conversation.ID.make(row.id),
        projectID: Project.ID.make(row.project_id),
        title: row.title,
        createdBy: row.created_by ?? undefined,
        status: row.status,
        sessionIDs: yield* sessionIDs(Conversation.ID.make(row.id)),
        time: {
          created: DateTime.makeUnsafe(row.time_created),
          updated: DateTime.makeUnsafe(row.time_updated),
        },
      })
    })

    const projectSessions = Effect.fnUntraced(function* (projectID: Project.ID) {
      return yield* db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.project_id, projectID))
        .orderBy(asc(SessionTable.time_created), asc(SessionTable.id))
        .all()
        .pipe(Effect.orDie)
    })

    /**
     * The lazy grouping (S-CONV2): grouped conversations for a project's
     * sessions that no stored conversation claims. A session with no link is
     * the seed of its own one-session group; sessions linked to a grouped id
     * (a grouped conversation that was continued, recording the derived id)
     * join their seed's group; links to ids with no seed and no stored row
     * group under that id with the earliest session as seed. Read-only:
     * grouping never writes a session or conversation row.
     */
    const grouped = Effect.fnUntraced(function* (projectID: Project.ID, storedIDs: ReadonlySet<string>) {
      const sessions = yield* projectSessions(projectID)
      const dangling = new Map<string, SessionRow[]>()
      for (const session of sessions) {
        if (!session.conversation_id || storedIDs.has(session.conversation_id)) continue
        const group = dangling.get(session.conversation_id) ?? []
        group.push(session)
        dangling.set(session.conversation_id, group)
      }
      const infos: Info[] = []
      for (const session of sessions) {
        if (session.conversation_id) continue
        const id = groupedID(session.id)
        infos.push(groupedInfo(id, session, [session, ...(dangling.get(id) ?? [])]))
        dangling.delete(id)
      }
      for (const [id, members] of dangling) {
        infos.push(groupedInfo(Conversation.ID.make(id), members[0], members))
      }
      return infos
    })

    /** A grouped conversation by id, composed from session rows; undefined when no session derives or claims it. */
    const groupedGet = Effect.fnUntraced(function* (id: ID) {
      const seedID = groupedSeedID(id)
      const seed = seedID
        ? yield* db.select().from(SessionTable).where(eq(SessionTable.id, seedID)).get().pipe(Effect.orDie)
        : undefined
      const linked = yield* db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.conversation_id, id))
        .orderBy(asc(SessionTable.time_created), asc(SessionTable.id))
        .all()
        .pipe(Effect.orDie)
      // A seed linked to a stored conversation belongs to that conversation,
      // not to its derived group; a seed linked to this very id is the
      // group's own continuation and stays.
      if (seed && (!seed.conversation_id || seed.conversation_id === id)) {
        return groupedInfo(id, seed, [seed, ...linked.filter((session) => session.id !== seed.id)])
      }
      if (linked.length > 0) return groupedInfo(id, linked[0], linked)
      return undefined
    })

    return Service.of({
      list: Effect.fn("ConversationRegistry.list")(function* (input) {
        yield* project(input.projectID)
        const rows = yield* db
          .select()
          .from(ConversationTable)
          .where(eq(ConversationTable.project_id, input.projectID))
          .orderBy(desc(ConversationTable.time_created), desc(ConversationTable.id))
          .all()
          .pipe(Effect.orDie)
        const stored = yield* Effect.forEach(rows, fromRow)
        const merged = [...stored, ...(yield* grouped(input.projectID, new Set(rows.map((row) => row.id))))]
        return merged.toSorted((a, b) => {
          const byCreated = DateTime.toEpochMillis(b.time.created) - DateTime.toEpochMillis(a.time.created)
          if (byCreated !== 0) return byCreated
          return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
        })
      }),
      create: Effect.fn("ConversationRegistry.create")(function* (input: CreateInput) {
        yield* project(input.projectID)
        const id = Conversation.ID.create()
        const inserted = yield* db
          .insert(ConversationTable)
          .values({
            id,
            project_id: input.projectID,
            title: input.title ?? "Untitled conversation",
            created_by: input.createdBy,
            status: "active",
          })
          .returning()
          .get()
          .pipe(Effect.orDie)
        return yield* fromRow(inserted)
      }),
      get: Effect.fn("ConversationRegistry.get")(function* (id: ID) {
        const row = yield* db
          .select()
          .from(ConversationTable)
          .where(eq(ConversationTable.id, id))
          .get()
          .pipe(Effect.orDie)
        if (row) return yield* fromRow(row)
        return yield* groupedGet(id)
      }),
      messages: Effect.fn("ConversationRegistry.messages")(function* (input: { sessionID: Session.ID }) {
        const rows = yield* db
          .select({ type: SessionMessageTable.type, data: SessionMessageTable.data })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.session_id, input.sessionID))
          .orderBy(asc(SessionMessageTable.seq))
          .all()
          .pipe(Effect.orDie)
        return rows.map((row) => ({
          type: row.type,
          data: (row.data ?? {}) as Record<string, unknown>,
        }))
      }),
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node],
})

export * as ConversationRegistry from "./registry.js"
