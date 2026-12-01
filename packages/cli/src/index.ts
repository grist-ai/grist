#!/usr/bin/env bun

import { ensurePluginRuntime } from "@opencode/plugin/runtime"
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect } from "effect"
import { getErrorReported } from "effect/Runtime"
import { Commands } from "./commands/commands"
import { Runtime } from "./framework/runtime"
import { Observability } from "@opencode/util/observability"
import { Updater } from "./services/updater"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_LOCAL, OPENCODE_VERSION } from "./version"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Config } from "./config"
import { Npm } from "@opencode/util/npm"
import { EffectFlock } from "@opencode/util/effect-flock"
import { Heap } from "./heap"
import { CpuProfile } from "./cpu-profile"

ensurePluginRuntime()

declare const GRIST_BINARY: boolean | undefined

// The grist binary bakes the grist plugin in at build time (GRIST_BINARY
// define): register it as an always-on instance plugin so every `grist run`
// loads it without any user config. Builds without the define (upstream
// opencode) register nothing and behave exactly as before.
if (typeof GRIST_BINARY !== "undefined" && GRIST_BINARY) {
  const { registerInstancePlugin } = await import("@opencode/core/location-services")
  const { GristPlugin } = await import("@grist-ai/plugin")
  registerInstancePlugin(GristPlugin.Plugin)
}


if (process.env.OPENCODE_SSH_ASKPASS_PORT) {
  const { askpass } = await import("./ssh-askpass")
  process.exit(await Effect.runPromise(askpass.pipe(Effect.provide(NodeServices.layer))))
}

const Handlers = Runtime.handlers(Commands, {
  $: () => import("./commands/handlers/default"),
  upgrade: () => import("./commands/handlers/upgrade"),
  uninstall: () => import("./commands/handlers/uninstall"),
  acp: () => import("./commands/handlers/acp"),
  api: () => import("./commands/handlers/api"),
  auth: {
    list: () => import("./commands/handlers/auth/list"),
    status: () => import("./commands/handlers/auth/status"),
    login: () => import("./commands/handlers/auth/login"),
    logout: () => import("./commands/handlers/auth/logout"),
    export: () => import("./commands/handlers/auth/export"),
    import: () => import("./commands/handlers/auth/import"),
    switch: () => import("./commands/handlers/auth/switch"),
  },
  debug: {
    agents: () => import("./commands/handlers/debug/agents"),
    config: () => import("./commands/handlers/debug/config"),
    paths: () => import("./commands/handlers/debug/paths"),
  },
  mcp: {
    list: () => import("./commands/handlers/mcp/list"),
    add: () => import("./commands/handlers/mcp/add"),
    auth: () => import("./commands/handlers/mcp/auth"),
    logout: () => import("./commands/handlers/mcp/logout"),
    serve: () => import("./commands/handlers/mcp/serve"),
    skills: () => import("./commands/handlers/mcp/skills"),
    upstream: {
      list: () => import("./commands/handlers/mcp/upstream-list"),
      ack: () => import("./commands/handlers/mcp/upstream-ack"),
    },
    token: {
      mint: () => import("./commands/handlers/mcp/token-mint"),
      list: () => import("./commands/handlers/mcp/token-list"),
      end: () => import("./commands/handlers/mcp/token-end"),
    },
  },
  plugin: {
    list: () => import("./commands/handlers/plugin/list"),
    add: () => import("./commands/handlers/plugin/add"),
    check: () => import("./commands/handlers/plugin/check"),
    update: () => import("./commands/handlers/plugin/update"),
    remove: () => import("./commands/handlers/plugin/remove"),
  },
  models: () => import("./commands/handlers/models"),
  "team-memory": {
    enable: () => import("./commands/handlers/team-memory/enable"),
    disable: () => import("./commands/handlers/team-memory/disable"),
    status: () => import("./commands/handlers/team-memory/status"),
  },
  "team-objects": {
    publish: () => import("./commands/handlers/team-objects/publish"),
    status: () => import("./commands/handlers/team-objects/status"),
    export: () => import("./commands/handlers/team-objects/export"),
    acl: {
      list: () => import("./commands/handlers/team-objects/acl-list"),
      grant: () => import("./commands/handlers/team-objects/acl-grant"),
      revoke: () => import("./commands/handlers/team-objects/acl-revoke"),
    },
  },
  listener: {
    enable: () => import("./commands/handlers/listener/enable"),
    disable: () => import("./commands/handlers/listener/disable"),
    status: () => import("./commands/handlers/listener/status"),
    "run-once": () => import("./commands/handlers/listener/run-once"),
    watch: () => import("./commands/handlers/listener/watch"),
    ask: () => import("./commands/handlers/listener/ask"),
  },
  inbox: {
    list: () => import("./commands/handlers/inbox/list"),
    decide: () => import("./commands/handlers/inbox/decide"),
  },
  env: {
    list: () => import("./commands/handlers/env/list"),
    create: () => import("./commands/handlers/env/create"),
    remove: () => import("./commands/handlers/env/remove"),
    checkpoint: () => import("./commands/handlers/env/checkpoint"),
    checkpoints: () => import("./commands/handlers/env/checkpoints"),
    restore: () => import("./commands/handlers/env/restore"),
  },
  attempts: {
    adopt: () => import("./commands/handlers/attempts/adopt"),
    prune: () => import("./commands/handlers/attempts/prune"),
  },
  conversation: {
    list: () => import("./commands/handlers/conversation/list"),
    show: () => import("./commands/handlers/conversation/show"),
    pin: () => import("./commands/handlers/conversation/pin"),
  },
  actors: {
    detect: () => import("./commands/handlers/actors/detect"),
    list: () => import("./commands/handlers/actors/list"),
    decisions: () => import("./commands/handlers/actors/decisions"),
  },
  doctor: () => import("./commands/handlers/doctor"),
  stats: () => import("./commands/handlers/stats"),
  mini: () => import("./commands/handlers/mini"),
  run: () => import("./commands/handlers/run"),
  pair: () => import("./commands/handlers/pair"),
  reload: () => import("./commands/handlers/reload"),
  session: {
    list: () => import("./commands/handlers/session/list"),
    delete: () => import("./commands/handlers/session/delete"),
    export: () => import("./commands/handlers/session/export"),
    import: () => import("./commands/handlers/session/import"),
  },
  service: {
    start: () => import("./commands/handlers/service/start"),
    restart: () => import("./commands/handlers/service/restart"),
    status: () => import("./commands/handlers/service/status"),
    stop: () => import("./commands/handlers/service/stop"),
    get: () => import("./commands/handlers/service/get"),
    set: () => import("./commands/handlers/service/set"),
    unset: () => import("./commands/handlers/service/unset"),
  },
  serve: () => import("./commands/handlers/serve"),
})

Effect.gen(function* () {
  yield* Heap.listen
  yield* CpuProfile.listen
  const runFork = Effect.runForkWith(yield* Effect.context<never>())
  const uncaughtException = (cause: Error, origin: "uncaughtException" | "unhandledRejection") => {
    runFork(Effect.logError("uncaught exception", { cause, origin }))
  }
  const unhandledRejection = (cause: unknown) => {
    runFork(Effect.logError("unhandled rejection", { cause }))
  }
  process.on("uncaughtException", uncaughtException)
  process.on("unhandledRejection", unhandledRejection)
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      process.off("uncaughtException", uncaughtException)
      process.off("unhandledRejection", unhandledRejection)
    }),
  )
  yield* Effect.logInfo("cli starting", {
    version: OPENCODE_VERSION,
    channel: OPENCODE_CHANNEL,
    local: OPENCODE_LOCAL,
    args: process.argv.slice(2),
  })
  return yield* Runtime.run(Commands, Handlers, { version: OPENCODE_VERSION })
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logError("cli process failed", {
      cause,
      args: process.argv.slice(2),
    }).pipe(Effect.andThen(Effect.failCause(cause))),
  ),
  Effect.annotateLogs({ role: "cli" }),
  Effect.provide(Config.layer),
  Effect.provide(Updater.layer),
  Effect.provide(
    LayerNode.compile(LayerNode.group([Global.node, AppProcess.node, Npm.node, EffectFlock.node]), {
      replacements: [
        Global.node.replace(
          Global.layerWith(process.env.OPENCODE_CONFIG_DIR ? { config: process.env.OPENCODE_CONFIG_DIR } : {}),
        ),
      ],
    }),
  ),
  Effect.provide(
    Observability.layer({
      endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      headers: process.env.OTEL_EXPORTER_OTLP_HEADERS,
      client: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
      version: OPENCODE_VERSION,
      channel: OPENCODE_CHANNEL,
    }),
  ),
  Effect.provide(NodeServices.layer),
  Effect.scoped,
  Effect.tap(() => Effect.sync(() => process.exit(process.exitCode ?? 0))),
  // runMain's default reporter logs the fatal cause to stdout. Write it to stderr instead: the
  // desktop and `Service.ensure` only capture stderr from `serve --service`, so this is the only
  // channel through which a startup failure's reason reaches the user.
  Effect.tapCause((cause) =>
    Effect.sync(() => {
      if (Cause.hasInterruptsOnly(cause)) return
      if (!getErrorReported(Cause.squash(cause))) return
      process.stderr.write(Cause.pretty(cause) + "\n")
    }),
  ),
  NodeRuntime.runMain({ disableErrorReporting: true }),
)
