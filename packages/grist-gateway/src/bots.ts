/**
 * Bots (bot spec v1, slice S-BOT1): the gateway-side domain module for
 * the `bot` filesystem kind — the composition object.
 *
 * A bot is not a new runtime. Its definition is a JSON document carried
 * as the body of a `bot` team object — config-as-data, versioned and
 * diffable like every other filesystem object — that binds pieces the
 * team already has: an `agent_definition` (the role), listener and
 * workflow objects (the triggers), an environment (the workspace), and
 * the listener envelope shape (the spend boundary, D16). Admission (in
 * http.ts) validates the body through `parseBotDefinition`, and checks
 * the references and the enabling policy against the store, exactly as
 * listener admission checks its envelope against the team ceiling.
 *
 * S-BOT1 records the binding only: bound listeners and workflows
 * execute exactly as they do standalone. Attributing their runs to the
 * bot, and the bot's home conversation, are S-BOT2.
 */

import { parseListenerEnvelope, type ListenerEnvelope } from "./listeners.js"

export type BotTriggerRef = { kind: "listener" | "workflow"; name: string }

export type BotEnvironmentKind = "worktree" | "sandbox"

export type BotDefinition = {
  version: 1
  /** Name of an `agent_definition` object in the same team filesystem
   * (and the same container — object names address within a container)
   * — the bot's role. Must resolve to a live chain head at admission. */
  agent: string
  /** The bot's ongoing mandate: what it is for, in the author's words. */
  standing_instructions: string
  /** The listeners/workflows bound to this bot. May be empty — a bot
   * with no triggers is inert until a version binds some. */
  triggers: BotTriggerRef[]
  /** The workspace the bot's runs use (S-BOT2): a named environment of
   * one of the two shipped kinds. */
  environment: { kind: BotEnvironmentKind; name: string }
  /** The spend boundary, in the listener envelope shape (D16):
   * required, no defaults that spend. */
  envelope: ListenerEnvelope
  /** A bot acts only when its current version says `enabled: true` —
   * the kill switch is a new version with `enabled: false`, or remove,
   * exactly as for listeners. Absent means not enabled: proposed, not
   * live. Enabling is account-holder-only (D16). */
  enabled: boolean
}

/** Object-name slug, the same rule the gateway applies to every
 * filesystem object name (TEAM_OBJECT_NAME in http.ts) — a bot's agent
 * and trigger fields name filesystem objects, so they must be ones. */
const OBJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** Standing instructions cap: the listener prompt-template precedent. */
const MAX_STANDING_INSTRUCTIONS = 8192
const MAX_ENVIRONMENT_NAME = 256
const MAX_TRIGGERS = 50

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) return undefined
  return trimmed
}

function objectName(value: unknown): string | undefined {
  const name = text(value, 64)
  if (!name || !OBJECT_NAME.test(name)) return undefined
  return name
}

/**
 * Parse and validate a bot definition body. Returns undefined for any
 * shape failure — admission reports them all as one `invalid_schema`
 * reason, matching the other definition kinds. Reference resolution
 * (the named agent and triggers exist as live heads) and the ceiling /
 * enabling policy are NOT shape: they are checked in the push handler
 * against the store, like artifact provenance and the listener
 * ceiling.
 */
export function parseBotDefinition(body: string): BotDefinition | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  const definition = record(parsed)
  if (!definition) return undefined
  if (definition.version !== undefined && definition.version !== 1) return undefined

  const agent = objectName(definition.agent)
  if (!agent) return undefined

  const standingInstructions = text(definition.standing_instructions, MAX_STANDING_INSTRUCTIONS)
  if (!standingInstructions) return undefined

  if (!Array.isArray(definition.triggers) || definition.triggers.length > MAX_TRIGGERS) {
    return undefined
  }
  const triggers: BotTriggerRef[] = []
  for (const raw of definition.triggers) {
    const trigger = record(raw)
    if (!trigger) return undefined
    if (trigger.kind !== "listener" && trigger.kind !== "workflow") return undefined
    const name = objectName(trigger.name)
    if (!name) return undefined
    triggers.push({ kind: trigger.kind, name })
  }

  const environment = record(definition.environment)
  if (!environment) return undefined
  if (environment.kind !== "worktree" && environment.kind !== "sandbox") return undefined
  const environmentName = text(environment.name, MAX_ENVIRONMENT_NAME)
  if (!environmentName) return undefined

  const envelope = parseListenerEnvelope(definition.envelope)
  if (!envelope) return undefined
  if (definition.enabled !== undefined && typeof definition.enabled !== "boolean") {
    return undefined
  }
  return {
    version: 1,
    agent,
    standing_instructions: standingInstructions,
    triggers,
    environment: { kind: environment.kind, name: environmentName },
    envelope,
    enabled: definition.enabled === true,
  }
}
