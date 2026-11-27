/**
 * Workflows (next-block spec §6.4, slice S-WF1; decisions D15/D16).
 *
 * A workflow is a filesystem kind of its own — not an extension of
 * `agent_definition`. A definition is selected and run by a session; a
 * workflow INITIATES: it binds a trigger to a short declarative step
 * chain and carries the spend envelope its agent steps run under.
 *
 * The definition is a JSON document carried as the body of a
 * `workflow` team object, exactly as a listener's is:
 *
 *   {
 *     "version": 1,
 *     "trigger": { "listener": "<listener name>" }
 *              | { "schedule": <automation-shaped schedule> },
 *     "steps": [
 *       { "notify": { "template": "CI broke in {{repo}}." } },
 *       { "run": { "agent": "fixer", "prompt_template": "…",
 *                  "environment": "sandbox", "envelope": { … } } },
 *       { "notify": { "template": "Run {{outcome}}.", "when": "outcome" } }
 *     ],
 *     "enabled": true
 *   }
 *
 * That is the whole language in v1: two step kinds (`notify`, `run`),
 * steps in order, an agent step's outcome available to later templates
 * as facts — no branching, no loops, no expressions (spec §6.4). The
 * parser is therefore STRICT about keys in a way the listener parser
 * is not: a workflow is a step language, and a key the language does
 * not define (`if`, `loop`, `foreach`, `parallel`, …) must be a
 * rejection, never silently ignored while the author believes it
 * works. Every object in the document is checked against a closed key
 * allowlist.
 *
 * The schedule trigger reuses the automations module's schedule
 * shapes and due logic concepts (grist-logic `automation.ts`): the
 * gateway cannot import the harness package, so the shapes and the
 * due rule are mirrored here, semantics identical — interval elapsed,
 * daily/weekly once the scheduled local time has passed on a day the
 * workflow has not yet fired, never-fired is due immediately. "Local
 * time" is the gateway process's local time, as it is the runner
 * machine's for automations.
 *
 * Everything here is pure and deterministic — no model calls anywhere
 * in the workflow path.
 */

import { parseListenerEnvelope, type ListenerEnvelope } from "./listeners.js"

/** The automation schedule shapes (grist-logic automation.ts), reused
 * verbatim for the workflow schedule trigger (spec §6.4). */
export type WorkflowSchedule =
  | { kind: "interval"; everyMinutes: number }
  | { kind: "daily"; at: string } // "HH:MM", local time
  | { kind: "weekly"; weekday: number; at: string } // weekday: 0 = Sunday

export type WorkflowNotifyStep = {
  notify: { template: string; when?: "outcome" }
}

export type WorkflowRunStep = {
  run: {
    agent?: string
    prompt_template?: string
    environment?: string
    envelope: ListenerEnvelope
  }
}

export type WorkflowStep = WorkflowNotifyStep | WorkflowRunStep

export type WorkflowTrigger = { listener: string } | { schedule: WorkflowSchedule }

export type WorkflowDefinition = {
  version: 1
  trigger: WorkflowTrigger
  steps: WorkflowStep[]
  /** A workflow fires only when its current version says
   * `enabled: true` — the kill switch is a new version with
   * `enabled: false`, or remove, exactly as for listeners (§6.3).
   * Absent means not enabled: proposed, not live (§6.5). */
  enabled: boolean
}

/** Object-name slug, the same rule the gateway applies to every
 * filesystem object name (TEAM_OBJECT_NAME in http.ts) — a workflow's
 * listener trigger names a listener object, so the name must be one. */
const OBJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
const MAX_TEMPLATE = 8192
const MAX_STEPS = 20
const MAX_FIELD = 256
const AT_SHAPE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function text(value: unknown, max = MAX_FIELD): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) return undefined
  return trimmed
}

/** Closed key allowlist: every key present must be one the language
 * defines. This is the control-flow smuggling guard — an `if`, a
 * `loop`, a `foreach` anywhere in the document fails admission
 * instead of being silently ignored. */
function keysWithin(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

export function parseWorkflowSchedule(value: unknown): WorkflowSchedule | undefined {
  const schedule = record(value)
  if (!schedule) return undefined
  if (schedule.kind === "interval") {
    if (!keysWithin(schedule, ["kind", "everyMinutes"])) return undefined
    const every = schedule.everyMinutes
    if (typeof every !== "number" || !Number.isInteger(every) || every < 1 || every > 525_600) {
      return undefined
    }
    return { kind: "interval", everyMinutes: every }
  }
  if (schedule.kind === "daily" || schedule.kind === "weekly") {
    const allowed = schedule.kind === "daily" ? ["kind", "at"] : ["kind", "weekday", "at"]
    if (!keysWithin(schedule, allowed)) return undefined
    const at = schedule.at
    if (typeof at !== "string" || !AT_SHAPE.test(at)) return undefined
    if (schedule.kind === "daily") return { kind: "daily", at }
    const weekday = schedule.weekday
    if (typeof weekday !== "number" || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      return undefined
    }
    return { kind: "weekly", weekday, at }
  }
  return undefined
}

function parseNotifyStep(value: Record<string, unknown>): WorkflowNotifyStep | undefined {
  if (!keysWithin(value, ["template", "when"])) return undefined
  const template = text(value.template, MAX_TEMPLATE)
  if (!template) return undefined
  if (value.when !== undefined && value.when !== "outcome") return undefined
  return { notify: { template, ...(value.when ? { when: "outcome" as const } : {}) } }
}

function parseRunStep(value: Record<string, unknown>): WorkflowRunStep | undefined {
  if (!keysWithin(value, ["agent", "prompt_template", "environment", "envelope"])) {
    return undefined
  }
  const run: WorkflowRunStep["run"] = { envelope: undefined as never }
  for (const field of ["agent", "environment"] as const) {
    if (value[field] !== undefined) {
      const fieldValue = text(value[field])
      if (!fieldValue) return undefined
      run[field] = fieldValue
    }
  }
  if (value.prompt_template !== undefined) {
    const template = text(value.prompt_template, MAX_TEMPLATE)
    if (!template) return undefined
    run.prompt_template = template
  }
  const envelope = parseListenerEnvelope(value.envelope)
  if (!envelope) return undefined
  run.envelope = envelope
  return { run }
}

function parseStep(value: unknown, index: number, steps: WorkflowStep[]): WorkflowStep | undefined {
  const step = record(value)
  if (!step) return undefined
  const keys = Object.keys(step)
  if (keys.length !== 1) return undefined
  if (keys[0] === "notify") {
    const inner = record(step.notify)
    if (!inner) return undefined
    const parsed = parseNotifyStep(inner)
    if (!parsed) return undefined
    // `when: "outcome"` promises facts that only a preceding agent
    // step produces; before any run step there is no outcome to
    // report, so the placement itself is a schema error.
    if (
      parsed.notify.when === "outcome" &&
      !steps.slice(0, index).some((earlier) => "run" in earlier)
    ) {
      return undefined
    }
    return parsed
  }
  if (keys[0] === "run") {
    const inner = record(step.run)
    if (!inner) return undefined
    return parseRunStep(inner)
  }
  return undefined
}

/**
 * Parse and validate a workflow definition body. Returns undefined
 * for any shape failure — admission reports them all as one
 * `invalid_schema` reason, matching the other definition kinds. A
 * definition that parses is safe for the gateway to evaluate without
 * re-checking.
 */
export function parseWorkflowDefinition(body: string): WorkflowDefinition | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  const definition = record(parsed)
  if (!definition) return undefined
  if (!keysWithin(definition, ["version", "trigger", "steps", "enabled"])) return undefined
  if (definition.version !== undefined && definition.version !== 1) return undefined

  const triggerRaw = record(definition.trigger)
  if (!triggerRaw) return undefined
  let trigger: WorkflowTrigger
  if (keysWithin(triggerRaw, ["listener"]) && Object.keys(triggerRaw).length === 1) {
    const listener = text(triggerRaw.listener, 64)
    if (!listener || !OBJECT_NAME.test(listener)) return undefined
    trigger = { listener }
  } else if (keysWithin(triggerRaw, ["schedule"]) && Object.keys(triggerRaw).length === 1) {
    const schedule = parseWorkflowSchedule(triggerRaw.schedule)
    if (!schedule) return undefined
    trigger = { schedule }
  } else {
    return undefined
  }

  if (!Array.isArray(definition.steps) || definition.steps.length === 0) return undefined
  if (definition.steps.length > MAX_STEPS) return undefined
  const steps: WorkflowStep[] = []
  for (let i = 0; i < definition.steps.length; i++) {
    const step = parseStep(definition.steps[i], i, steps)
    if (!step) return undefined
    steps.push(step)
  }

  if (definition.enabled !== undefined && typeof definition.enabled !== "boolean") {
    return undefined
  }
  return { version: 1, trigger, steps, enabled: definition.enabled === true }
}

/** Every run-step envelope a workflow carries (admission checks each
 * against the team ceiling, §6.4/D16). */
export function workflowRunEnvelopes(definition: WorkflowDefinition): ListenerEnvelope[] {
  return definition.steps.flatMap((step) => ("run" in step ? [step.run.envelope] : []))
}

const MINUTE = 60_000

function atMinutes(at: string): number {
  const [hours, minutes] = at.split(":").map((part) => Number(part))
  return (Number.isFinite(hours) ? hours : 0) * 60 + (Number.isFinite(minutes) ? minutes : 0)
}

function startOfDay(ts: number): number {
  const date = new Date(ts)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/**
 * Whether a schedule trigger is due at `now`, given when this
 * workflow last fired — the automations due rule (grist-logic
 * automation.ts `isDue`), mirrored: never-fired is due immediately;
 * afterwards the schedule decides. Local time is the gateway
 * process's, as it is the runner machine's for automations.
 */
export function workflowScheduleDue(
  schedule: WorkflowSchedule,
  lastFiredAt: number | undefined,
  now: number,
): boolean {
  if (lastFiredAt === undefined) return true
  if (schedule.kind === "interval") return now - lastFiredAt >= schedule.everyMinutes * MINUTE
  const todayStart = startOfDay(now)
  const scheduledToday = todayStart + atMinutes(schedule.at) * MINUTE
  if (schedule.kind === "daily") return now >= scheduledToday && lastFiredAt < scheduledToday
  const daysSince = (new Date(now).getDay() - schedule.weekday + 7) % 7
  const scheduledThisWeek = todayStart - daysSince * 24 * 60 * MINUTE + atMinutes(schedule.at) * MINUTE
  return now >= scheduledThisWeek && lastFiredAt < scheduledThisWeek
}

/**
 * Render a step template with the facts an execution has accumulated
 * — the runner's placeholder rule (listener-runner.ts): `{{key}}`
 * takes the fact of that name; an unknown key is left as written,
 * never blanked. Facts are event facts plus, after an agent step,
 * its outcome (`outcome`, `spend_usd`, `session_id`).
 */
export function renderWorkflowTemplate(
  template: string,
  facts: Record<string, unknown>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => {
    const value = facts[key]
    if (typeof value === "string") return value
    if (typeof value === "number" || typeof value === "boolean") return String(value)
    if (Array.isArray(value)) {
      return value.filter((entry): entry is string => typeof entry === "string").join(", ")
    }
    return whole
  })
}
