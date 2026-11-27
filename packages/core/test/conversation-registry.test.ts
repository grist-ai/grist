import { describe, expect } from "bun:test"
import fs from "fs/promises"
import { mkdtempSync } from "fs"
import os from "os"
import path from "path"
import { Cause, Effect, Exit, Option } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/core/schema"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { ConversationRegistry, groupedID } from "@opencode/core/conversation/registry"
import { SessionTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { Conversation } from "@opencode/schema/conversation"
import { Session } from "@opencode/schema/session"
import { initRepo } from "./fixture/git"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const data = mkdtempSync(path.join(os.tmpdir(), "opencode-conversation-registry-"))

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, Project.node, ConversationRegistry.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
    Global.node.replace(Global.layerWith({ data })),
    offlineModels,
  ]),
)

const setup = Effect.fnUntraced(function* () {
  const tmp = yield* tmpdirScoped()
  yield* Effect.promise(() => initRepo(tmp.path))
  const directory = AbsolutePath.make(yield* Effect.promise(() => fs.realpath(tmp.path)))
  const projects = yield* Project.Service
  const resolved = yield* projects.resolve(directory)
  return { directory, projectID: resolved.id }
})

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return undefined
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  if (!error) return undefined
  return (error as { _tag: string })._tag
}

describe("ConversationRegistry", () => {
  it.live("creates a conversation with defaults and reads it back", () =>
    Effect.gen(function* () {
      const { projectID } = yield* setup()
      const registry = yield* ConversationRegistry.Service
      const created = yield* registry.create({ projectID })
      expect(created.id.startsWith("conv_")).toBe(true)
      expect(created.title).toBe("Untitled conversation")
      expect(created.status).toBe("active")
      expect(created.sessionIDs).toEqual([])
      const fetched = yield* registry.get(created.id)
      expect(fetched).toEqual(created)
    }),
  )

  it.live("keeps an explicit title and creator", () =>
    Effect.gen(function* () {
      const { projectID } = yield* setup()
      const registry = yield* ConversationRegistry.Service
      const created = yield* registry.create({ projectID, title: "Fix the flaky test", createdBy: "cli" })
      expect(created.title).toBe("Fix the flaky test")
      expect(created.createdBy).toBe("cli")
    }),
  )

  it.live("lists conversations most recently created first", () =>
    Effect.gen(function* () {
      const { projectID } = yield* setup()
      const registry = yield* ConversationRegistry.Service
      const first = yield* registry.create({ projectID, title: "first" })
      const second = yield* registry.create({ projectID, title: "second" })
      const list = yield* registry.list({ projectID })
      expect(list.map((conversation) => conversation.id)).toEqual([second.id, first.id])
    }),
  )

  it.live("get returns undefined for an unknown conversation", () =>
    Effect.gen(function* () {
      yield* setup()
      const registry = yield* ConversationRegistry.Service
      expect(yield* registry.get(Conversation.ID.make("conv_00000000000000000000000000"))).toBeUndefined()
    }),
  )

  it.live("create in an unknown project fails with Project.NotFoundError", () =>
    Effect.gen(function* () {
      yield* setup()
      const registry = yield* ConversationRegistry.Service
      const exit = yield* Effect.exit(
        registry.create({ projectID: Project.ID.make("prj_00000000000000000000000000") }),
      )
      expect(failureTag(exit)).toBe("Project.NotFoundError")
    }),
  )

  it.live("grouped conversations are scoped to their project", () =>
    Effect.gen(function* () {
      const first = yield* setup()
      // A second project row seeded directly: two fixture repos created in
      // the same second share a root commit, hence a project id, so a
      // second resolved project cannot be told apart from the first here.
      const otherID = Project.ID.make("prj_00000000000000000000000001")
      yield* Database.Service.use(({ db }) =>
        db
          .insert(ProjectTable)
          .values({ id: otherID, worktree: first.directory, sandboxes: [] })
          .run()
          .pipe(Effect.orDie),
      )
      const seed = (projectID: Project.ID) =>
        Effect.gen(function* () {
          const id = Session.ID.create()
          yield* Database.Service.use(({ db }) =>
            db
              .insert(SessionTable)
              .values({ id, project_id: projectID, slug: "seed", directory: first.directory, version: "0" })
              .run()
              .pipe(Effect.orDie),
          )
          return id
        })
      const firstSessionID = yield* seed(first.projectID)
      yield* seed(otherID)
      const registry = yield* ConversationRegistry.Service
      const firstList = yield* registry.list({ projectID: first.projectID })
      expect(firstList.map((entry) => entry.id)).toEqual([groupedID(firstSessionID)])
      const secondList = yield* registry.list({ projectID: otherID })
      expect(secondList).toHaveLength(1)
      expect(secondList[0].id).not.toBe(groupedID(firstSessionID))
    }),
  )
})
