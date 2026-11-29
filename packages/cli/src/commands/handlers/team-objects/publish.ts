import { EOL } from "node:os"
import fs from "node:fs"
import path from "node:path"
import { Effect, Option } from "effect"
import {
  buildAgentDefinitionObject,
  buildBotObject,
  buildListenerObject,
  buildSkillObject,
  buildWorkflowObject,
  containerForDirectory,
  loadTeamSyncState,
  newTeamObjectId,
  publishTeamObject,
  TEAM_GLOBAL_CONTAINER,
  validateTeamObject,
  type TeamObjectKind,
  type TeamObjectWire,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/** Which JSON definition kind a `.json` file carries, by its shape. */
function sniffJsonDefinitionKind(content: string): "listener" | "workflow" | "bot" {
  try {
    const parsed: unknown = JSON.parse(content)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "workflow"
    const record = parsed as Record<string, unknown>
    // A bot definition (bot spec v1 §4) is the one carrying standing
    // instructions for a named agent — no other kind has the field.
    if ("standing_instructions" in record || "agent" in record) return "bot"
    const trigger = record.trigger
    if (!trigger || typeof trigger !== "object" || Array.isArray(trigger)) return "workflow"
    const keys = Object.keys(trigger as Record<string, unknown>)
    return keys.includes("source") || keys.includes("event") ? "listener" : "workflow"
  } catch {
    return "workflow"
  }
}

/**
 * `grist team-objects publish <path>` — the v1 authoring path for the
 * team filesystem (filesystem spec v1 §6): read a local skill, agent
 * definition, listener, workflow or bot, validate it the way the
 * gateway will, and push it as a new version of its (container, kind,
 * name) chain. Re-publishing an edited file supersedes the last known
 * head automatically. A gateway rejection (an over-ceiling envelope,
 * an enabling publish from a delegated key, an unresolvable bot
 * reference, …) surfaces with the gateway's own reason — never folded
 * into a generic failure.
 */
export default Runtime.handler(Commands.commands["team-objects"].commands.publish, (input) =>
  Effect.promise(async () => {
    const cwd = process.cwd()
    const json = input.format === "json"
    const fail = (message: string) => {
      process.exitCode = 1
      process.stdout.write((json ? JSON.stringify({ error: message }, null, 2) : `Cannot publish: ${message}`) + EOL)
    }

    const resolved = path.resolve(cwd, input.path)
    let content: string
    let inferred: TeamObjectKind
    let fallbackName: string
    try {
      const stat = fs.statSync(resolved)
      if (stat.isDirectory()) {
        const skillFile = path.join(resolved, "SKILL.md")
        content = fs.readFileSync(skillFile, "utf-8")
        inferred = "skill"
        fallbackName = path.basename(resolved)
      } else {
        content = fs.readFileSync(resolved, "utf-8")
        if (path.basename(resolved) === "SKILL.md") {
          inferred = "skill"
          fallbackName = path.basename(path.dirname(resolved))
        } else if (["skills", "skill"].includes(path.basename(path.dirname(resolved)))) {
          inferred = "skill"
          fallbackName = path.basename(resolved).replace(/\.md$/, "")
        } else if (resolved.endsWith(".json")) {
          // Listener, workflow and bot definitions are all JSON
          // documents (next-block spec §§6, 6.4; bot spec v1 §4); the
          // object takes the file's name. The shape tells them apart:
          // a bot carries `standing_instructions`, a listener's
          // trigger carries `source`/`event`, a workflow's carries
          // `listener` or `schedule` beside its steps. Unparseable
          // JSON falls to workflow, whose validation reports the
          // shape failure.
          inferred = sniffJsonDefinitionKind(content)
          fallbackName = path.basename(resolved).replace(/\.json$/, "")
        } else {
          inferred = "agent_definition"
          fallbackName = path.basename(resolved).replace(/\.md$/, "")
        }
      }
    } catch {
      return fail(`cannot read ${input.path} (a skill directory must contain a SKILL.md)`)
    }

    const state = await loadTeamSyncState(cwd)
    if (!state.enabled) {
      return fail(`team sync is off for ${cwd} — opt in first: grist team-memory enable`)
    }

    const kind = Option.getOrUndefined(input.kind) ?? inferred
    const container = input.global ? TEAM_GLOBAL_CONTAINER : containerForDirectory(cwd)
    const shared = { container, id: newTeamObjectId() }
    const object: TeamObjectWire =
      kind === "skill"
        ? buildSkillObject({
            ...shared,
            content,
            fallbackName,
            description: Option.getOrUndefined(input.description),
          })
        : kind === "workflow"
          ? buildWorkflowObject({ ...shared, content, fallbackName })
          : kind === "listener"
            ? buildListenerObject({ ...shared, content, fallbackName })
            : kind === "bot"
              ? buildBotObject({ ...shared, content, fallbackName })
              : buildAgentDefinitionObject({ ...shared, content, fallbackName })

    const invalid = validateTeamObject(object)
    if (invalid) return fail(`the gateway would reject this ${kind} (${invalid}) — fix the file and retry`)

    const chainKey = `${object.kind}:${object.container}:${object.name}`
    const supersedes = state.objects.pushedHeads[chainKey] ?? state.objects.manifest[chainKey]?.id ?? null
    const { queue, push } = await publishTeamObject(cwd, object)
    if (queue === "rejected") {
      const reason = (await loadTeamSyncState(cwd)).objects.rejected[object.id]?.reason ?? "rejected"
      return fail(`held locally (${reason})`)
    }
    const after = await loadTeamSyncState(cwd)
    const gatewayRejection = after.objects.rejected[object.id]?.reason
    if (gatewayRejection) return fail(`the gateway rejected this ${kind} (${gatewayRejection})`)

    const stored = push.stored > 0
    const report = {
      id: object.id,
      kind: object.kind,
      name: object.name,
      container: object.container,
      supersedes,
      stored,
      queued: !stored,
      ...(push.error ? { error: push.error } : {}),
    }
    if (json) {
      process.stdout.write(JSON.stringify(report, null, 2) + EOL)
      return
    }
    process.stdout.write(
      stored
        ? `Published ${object.kind} "${object.name}" (${object.id}) to your team · container ${object.container}` + EOL
        : `Queued ${object.kind} "${object.name}" (${object.id}) — the gateway was unreachable (${push.error ?? "offline"}); it will push on the next sync.` +
            EOL,
    )
  }),
)
