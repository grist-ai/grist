import { EOL } from "node:os"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { Effect, Option } from "effect"
import {
  buildActorPolicyObject,
  buildAgentDefinitionObject,
  buildCodeMapObject,
  buildBotObject,
  buildListenerObject,
  buildMcpServerObject,
  buildSkillObject,
  buildWorkflowObject,
  CODE_MAP_OBJECT_NAME,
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

/** The HEAD commit a code-map snapshot is stamped with, or undefined outside a repo. */
function headCommitSha(cwd: string): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf-8" }).trim()
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : undefined
  } catch {
    return undefined
  }
}

/** The generator version a graph document stamps itself with, else the generator's name. */
function graphGeneratorVersion(content: string): string {
  try {
    const doc = JSON.parse(content) as { graph?: Record<string, unknown> }
    const stamped = doc.graph?.generator_version ?? doc.graph?.version
    return typeof stamped === "string" && stamped ? stamped : "graphify"
  } catch {
    return "graphify"
  }
}

/** Which JSON definition kind a `.json` file carries, by its shape. */
function sniffJsonDefinitionKind(
  content: string,
): "listener" | "workflow" | "bot" | "actor_policy" | "mcp_server" {
  try {
    const parsed: unknown = JSON.parse(content)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "workflow"
    const record = parsed as Record<string, unknown>
    // An MCP server registration (MCP spec §4.5) is the one carrying
    // a transport: a stdio command or a remote URL the endpoint
    // brokers. No other JSON kind has the field.
    if (
      record.transport &&
      typeof record.transport === "object" &&
      !Array.isArray(record.transport) &&
      ((record.transport as Record<string, unknown>).type === "stdio" ||
        (record.transport as Record<string, unknown>).type === "remote")
    ) {
      return "mcp_server"
    }
    // An actor policy (UNI spec §9) is the one carrying governance
    // lists or a metered cap — and none of the fields that make a
    // document a bot, a listener or a workflow.
    if (
      ("deny" in record || "allow" in record || "metered_cap_usd" in record) &&
      !("agent" in record) &&
      !("standing_instructions" in record) &&
      !("trigger" in record) &&
      !("steps" in record)
    ) {
      return "actor_policy"
    }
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
 * gateway
 * will, and push it as a new version of its (container, kind, name)
 * chain. A code map (S-FS4d) rides the same command: the graph file
 * is published under the canonical `code-map` chain, stamped with
 * this repo's HEAD commit. Re-publishing an edited file supersedes the last known head
 * automatically. With `--branch <label>` (skills and agent
 * definitions, S-FS4e) the publish instead forks a labeled line off
 * the current head, or continues that line when it already has one —
 * the variant-iteration path; the main line is untouched either way.
 * A gateway rejection (an over-ceiling envelope, an enabling publish
 * from a delegated key, an unresolvable bot reference, …) surfaces
 * with the gateway's own reason —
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
          // Listener, workflow and bot definitions are all JSON
          // documents (next-block spec §§6, 6.4; bot spec v1 §4);
          // the object takes the file's name. The shape tells them
          // apart: a bot carries `standing_instructions`, a
          // listener's trigger carries `source`/`event`, a
          // workflow's carries `listener` or `schedule` beside its
          // steps. Unparseable JSON falls to workflow, whose
          // validation reports the shape failure.
          // A Graphify graph file is a code-map snapshot instead
          // (S-FS4d): derived data under one canonical chain name.
          const base = path.basename(resolved)
          if (base === "graph.json" || base === "graph.aug.json") {
            inferred = "code_map"
            fallbackName = CODE_MAP_OBJECT_NAME
          } else {
            inferred = sniffJsonDefinitionKind(content)
            fallbackName = base.replace(/\.json$/, "")
          }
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
    // A code-map snapshot must name its commit (admission requires
    // it): stamp it with this repo's HEAD. Outside a git repo there
    // is no commit to stamp, and an unstamped snapshot is exactly
    // what the gateway refuses — so refuse here, with the reason.
    const commitSha = kind === "code_map" ? headCommitSha(cwd) : undefined
    if (kind === "code_map" && !commitSha) {
      return fail("a code map must be stamped with a commit — run this inside the git repository it maps")
    }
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
            : kind === "code_map"
              ? buildCodeMapObject({
                  ...shared,
                  content,
                  name: CODE_MAP_OBJECT_NAME,
                  commitSha: commitSha as string,
                  generatorVersion: graphGeneratorVersion(content),
                })
              : kind === "bot"
                ? buildBotObject({ ...shared, content, fallbackName })
                : kind === "actor_policy"
                  ? buildActorPolicyObject({ ...shared, content })
                  : kind === "mcp_server"
                    ? buildMcpServerObject({ ...shared, content, fallbackName })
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
