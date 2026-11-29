import { EOL } from "node:os"
import fs from "node:fs"
import path from "node:path"
import { Effect, Option } from "effect"
import {
  buildAgentDefinitionObject,
  buildListenerObject,
  buildSkillObject,
  buildWorkflowObject,
  containerForDirectory,
  loadTeamSyncState,
  newTeamObjectId,
  publishTeamObject,
  TEAM_GLOBAL_CONTAINER,
  validateTeamObject,
  wireTeamObjectSupersedes,
  type TeamObjectKind,
  type TeamObjectWire,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/** Which JSON definition kind a `.json` file carries, by its trigger shape. */
function sniffJsonDefinitionKind(content: string): "listener" | "workflow" {
  try {
    const parsed: unknown = JSON.parse(content)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "workflow"
    const trigger = (parsed as Record<string, unknown>).trigger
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
 * definition, listener or workflow, validate it the way the gateway
 * will, and push it as a new version of its (container, kind, name)
 * chain. Re-publishing an edited file supersedes the last known head
 * automatically. With `--branch <label>` (skills and agent
 * definitions, S-FS4e) the publish instead forks a labeled line off
 * the current head, or continues that line when it already has one —
 * the variant-iteration path; the main line is untouched either way.
 * A gateway rejection (an over-ceiling envelope, an enabling publish
 * from a delegated key, …) surfaces with the gateway's own reason —
 * never folded into a generic failure.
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
          // Listener and workflow definitions are both JSON documents
          // (next-block spec §§6, 6.4); the object takes the file's
          // name. The trigger tells them apart: a listener's carries
          // `source`/`event`, a workflow's carries `listener` or
          // `schedule` beside its steps. Unparseable JSON falls to
          // workflow, whose validation reports the shape failure.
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
    const branch = Option.getOrUndefined(input.branch)
    if (branch !== undefined && kind !== "skill" && kind !== "agent_definition") {
      // Branching is for authored variants (S-FS4e); a listener or
      // workflow head governs behavior and stays single-line — the
      // gateway's own reason, surfaced before anything is built.
      return fail(`the gateway would reject this ${kind} (branch_not_supported) — fix the file and retry`)
    }
    const container = input.global ? TEAM_GLOBAL_CONTAINER : containerForDirectory(cwd)
    const shared = { container, id: newTeamObjectId() }
    const built: TeamObjectWire =
      kind === "skill"
        ? buildSkillObject({
            ...shared,
            content,
            fallbackName,
            description: Option.getOrUndefined(input.description),
            branch,
          })
        : kind === "workflow"
          ? buildWorkflowObject({ ...shared, content, fallbackName })
          : kind === "listener"
            ? buildListenerObject({ ...shared, content, fallbackName })
            : buildAgentDefinitionObject({ ...shared, content, fallbackName, branch })

    // Wire the supersedes the queue will use (the line's last known
    // head; for a first branch publish, the main head it forks from)
    // so the local admission below judges the push as it will travel.
    const object = wireTeamObjectSupersedes(state.objects, built)
    const invalid = validateTeamObject(object)
    if (invalid) return fail(`the gateway would reject this ${kind} (${invalid}) — fix the file and retry`)

    const supersedes = object.supersedes ?? null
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
      ...(branch ? { branch } : {}),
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
