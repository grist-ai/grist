import fs from "node:fs"
import path from "node:path"
import {
  ACTOR_CLIS,
  BUILTIN_ACTORS,
  installedBuiltinActors,
  type AdapterCostClass,
  type AdapterDriver,
  type AdapterTier,
  type AgentAdapter,
} from "./actors.js"
import { agentAdapterFromFrontmatter, parseAgentAdapter } from "./actors.js"
import {
  TEAM_GLOBAL_CONTAINER,
  containerForDirectory,
  parseObjectFrontmatter,
  teamGlobalObjectsRoot,
  teamObjectChainKey,
  teamObjectsRoot,
} from "./memory/team-objects.js"
import { loadTeamSyncState, type TeamObjectManifestEntry, type TeamSyncState } from "./memory/team-sync.js"

/**
 * The actor registry read model: who can run here, from every source
 * (S-UNI1, S-FAN1). The collectors lived in the CLI's actors command
 * until S-FAN1, when the server needed the same composition for the
 * app's actor picker; they moved here unchanged, and the CLI
 * re-exports them. Sources, in precedence order: the team sync
 * journal's pending wires, the materialized definition files on
 * disk, and the built-in Tier 1 actors (installed ones for the CLI
 * list; all of them, with availability, for the picker).
 */

/** One external actor registration read from the local team-objects mirror. */
export type ActorRegistration = {
  name: string
  container: string
  adapter: AgentAdapter
}

/**
 * Collect external actor registrations from a team sync state
 * (UNI spec §4.2 / S-UNI1): agent_definition objects whose
 * metadata.adapter parses as an adapter block.
 *
 * The objects journal (state.objects) stores two candidate sets:
 * - `pending` — full wire objects queued for push; these are the
 *   only journal entries that carry metadata. A wire another stored
 *   wire supersedes is not a live head and is skipped.
 * - `manifest` — the materialized mirror's live heads, one per
 *   chain by construction. The journal records no metadata for
 *   manifest entries today, so a head contributes only if a future
 *   journal shape carries metadata.adapter on the entry.
 * When both sets name the same chain, the pending wire wins: it is
 * the newer local version of that registration.
 */
export function collectActorRegistrations(state: TeamSyncState): ActorRegistration[] {
  const journal = state.objects
  const candidates: { name: string; container: string; adapter: unknown }[] = []
  for (const entry of Object.values(journal.manifest)) {
    if (entry.kind !== "agent_definition") continue
    const metadata = (entry as TeamObjectManifestEntry & { metadata?: Record<string, unknown> }).metadata
    candidates.push({ name: entry.name, container: entry.container, adapter: metadata?.adapter })
  }
  const superseded = new Set(
    journal.pending.map((wire) => wire.supersedes).filter((id): id is string => typeof id === "string"),
  )
  for (const wire of journal.pending) {
    if (wire.kind !== "agent_definition") continue
    if (superseded.has(wire.id)) continue
    candidates.push({ name: wire.name, container: wire.container, adapter: wire.metadata.adapter })
  }
  const byChain = new Map<string, ActorRegistration>()
  for (const candidate of candidates) {
    const adapter = parseAgentAdapter(candidate.adapter)
    if (!adapter) continue
    byChain.set(teamObjectChainKey("agent_definition", candidate.container, candidate.name), {
      name: candidate.name,
      container: candidate.container,
      adapter,
    })
  }
  return [...byChain.values()].toSorted((a, b) =>
    teamObjectChainKey("agent_definition", a.container, a.name).localeCompare(
      teamObjectChainKey("agent_definition", b.container, b.name),
    ),
  )
}

/**
 * Collect registrations from the materialized mirror on disk: pulled
 * agent definitions live as files under `.grist/team/agent_definition/`
 * and `.grist/team-global/agent_definition/`, and the adapter rides in
 * their flat frontmatter fields (renderAgentDefinitionFile writes it
 * there). The journal's manifest records no metadata, so the files
 * themselves are the pulled registrations' only local record — this
 * reads exactly the files the harness's definition loaders read.
 */
export function collectMaterializedActorRegistrations(cwd: string): ActorRegistration[] {
  const registrations: ActorRegistration[] = []
  const roots = [
    { root: teamObjectsRoot(cwd), container: containerForDirectory(cwd) },
    { root: teamGlobalObjectsRoot(cwd), container: TEAM_GLOBAL_CONTAINER },
  ]
  for (const { root, container } of roots) {
    const dir = path.join(root, "agent_definition")
    if (!fs.existsSync(dir)) continue
    for (const file of fs.readdirSync(dir).toSorted()) {
      if (!file.endsWith(".md")) continue
      const frontmatter = parseObjectFrontmatter(fs.readFileSync(path.join(dir, file), "utf-8"))
      const adapter = agentAdapterFromFrontmatter(frontmatter.fields)
      if (!adapter) continue
      registrations.push({ name: file.replace(/\.md$/, ""), container, adapter })
    }
  }
  return registrations
}

/** Container label for built-in actor registrations (not a team container: they exist on this machine only). */
export const BUILTIN_CONTAINER = "built-in"

/**
 * Built-in actor registrations: the Tier 1 CLIs Grist drives with no
 * registration at all, limited to the ones installed on this machine.
 */
export function collectBuiltinActorRegistrations(pathEnv?: string): ActorRegistration[] {
  return installedBuiltinActors(pathEnv).map((actor) => ({
    name: actor.name,
    container: BUILTIN_CONTAINER,
    adapter: actor.adapter,
  }))
}

/**
 * Append the built-ins a registration does not already cover. A
 * registered actor shadows the built-in of the same name, so what is
 * listed (and what the gate scores) is the registration, never both.
 */
export function appendBuiltinActorRegistrations(
  registered: ActorRegistration[],
  pathEnv?: string,
): ActorRegistration[] {
  const names = new Set(registered.map((registration) => registration.name))
  return [...registered, ...collectBuiltinActorRegistrations(pathEnv).filter((builtin) => !names.has(builtin.name))]
}

/** Merge registration sources by chain; earlier sources win (the local journal outranks the pulled mirror). */
export function mergeActorRegistrations(
  ...sources: ReadonlyArray<ReadonlyArray<ActorRegistration>>
): ActorRegistration[] {
  const byChain = new Map<string, ActorRegistration>()
  for (const source of sources) {
    for (const registration of source) {
      const key = teamObjectChainKey("agent_definition", registration.container, registration.name)
      if (!byChain.has(key)) byChain.set(key, registration)
    }
  }
  return [...byChain.values()].toSorted((a, b) =>
    teamObjectChainKey("agent_definition", a.container, a.name).localeCompare(
      teamObjectChainKey("agent_definition", b.container, b.name),
    ),
  )
}

// ---------------------------------------------------------------------------
// The picker's view (S-FAN1): every actor a run could name here, with
// whether it can actually run on this machine right now.
// ---------------------------------------------------------------------------

export type AvailableActor = {
  name: string
  driver: AdapterDriver
  tier: AdapterTier
  costClass: AdapterCostClass
  /** True when the entry is one of the built-in Tier 1 actors rather than a registration. */
  builtin: boolean
  /** The executable the actor needs (its own adapter command's program, or the driver's known CLI). */
  command?: string
  /**
   * Runnable here and now: a local_cli actor whose executable is on
   * PATH. Presence-only, like detection — an installed CLI says
   * nothing about whether it is logged in, and this surface never
   * reads credential or login state to find out.
   */
  available: boolean
}

function executablePresent(command: string): boolean {
  const program = command.split(/\s+/)[0]
  if (!program) return false
  const usable = (candidate: string): boolean => {
    try {
      if (!fs.existsSync(candidate)) return false
      fs.accessSync(candidate, fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  }
  if (program.includes("/")) return usable(program)
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((dir) => dir.length > 0)
    .some((dir) => usable(path.join(dir, program)))
}

/**
 * Every actor the app can offer for this directory: the registrations
 * (journal first, then the materialized mirror, exactly the CLI
 * list's composition) followed by the built-ins they do not shadow,
 * each with its availability on this machine. Unlike the CLI list,
 * uninstalled built-ins are included with `available: false` — the
 * picker shows them greyed with the missing command named, which is
 * the GUI answer to the CLI's "CLI is not installed" error.
 */
export async function listAvailableActors(directory: string): Promise<AvailableActor[]> {
  const state = await loadTeamSyncState(directory)
  const registered = mergeActorRegistrations(
    state.enabled ? collectActorRegistrations(state) : [],
    collectMaterializedActorRegistrations(directory),
  )
  const registeredNames = new Set(registered.map((registration) => registration.name))
  const entries: { name: string; adapter: AgentAdapter; builtin: boolean }[] = [
    ...registered.map((registration) => ({
      name: registration.name,
      adapter: registration.adapter,
      builtin: false,
    })),
    ...BUILTIN_ACTORS.filter((actor) => !registeredNames.has(actor.name)).map((actor) => ({
      name: actor.name,
      adapter: actor.adapter,
      builtin: true,
    })),
  ]
  return entries.map((entry) => {
    const command =
      entry.adapter.command ?? ACTOR_CLIS.find((cli) => cli.driver === entry.adapter.driver)?.command
    return {
      name: entry.name,
      driver: entry.adapter.driver,
      tier: entry.adapter.tier,
      costClass: entry.adapter.cost_class,
      builtin: entry.builtin,
      ...(command !== undefined ? { command } : {}),
      available: entry.adapter.tier === "local_cli" && command !== undefined && executablePresent(command),
    }
  })
}
