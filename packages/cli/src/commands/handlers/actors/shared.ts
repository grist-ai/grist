import fs from "node:fs"
import path from "node:path"
import {
  agentAdapterFromFrontmatter,
  containerForDirectory,
  installedBuiltinActors,
  parseAgentAdapter,
  parseObjectFrontmatter,
  teamGlobalObjectsRoot,
  teamObjectChainKey,
  teamObjectsRoot,
  TEAM_GLOBAL_CONTAINER,
  type ActorCliDetection,
  type AgentAdapter,
  type TeamObjectManifestEntry,
  type TeamSyncState,
} from "@grist-ai/logic"

/**
 * Pure rendering of `grist actors detect` — one line per known Tier 1
 * CLI. Detection is presence-only (UNI spec §11): the login column
 * always reads "not checked", because an installed binary says
 * nothing here about whether it is logged in, and this surface never
 * reads credential or login state to find out.
 */
export function formatActorDetection(detection: ActorCliDetection): string {
  return [
    detection.command,
    detection.installed ? "installed" : "not installed",
    detection.version ?? "-",
    "login: not checked",
  ].join("\t")
}

export function formatActorDetections(detections: ReadonlyArray<ActorCliDetection>): string {
  return detections.map(formatActorDetection).join("\n")
}

export function actorDetectionsJson(detections: ReadonlyArray<ActorCliDetection>) {
  return { actors: [...detections] }
}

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
export function mergeActorRegistrations(...sources: ReadonlyArray<ReadonlyArray<ActorRegistration>>): ActorRegistration[] {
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

/**
 * Pure rendering of `grist actors list` — one tab-separated line per
 * registration: name, driver, tier, cost class, and the
 * comma-joined capability tags.
 */
export function formatActorRegistration(registration: ActorRegistration): string {
  return [
    registration.name,
    registration.adapter.driver,
    registration.adapter.tier,
    registration.adapter.cost_class,
    registration.adapter.capabilities.join(","),
  ].join("\t")
}

export function formatActorRegistrations(registrations: ReadonlyArray<ActorRegistration>): string {
  if (registrations.length === 0) return "No external actors registered"
  return registrations.map(formatActorRegistration).join("\n")
}

export function actorRegistrationsJson(registrations: ReadonlyArray<ActorRegistration>) {
  return {
    actors: registrations.map((registration) => ({
      name: registration.name,
      container: registration.container,
      adapter: registration.adapter,
    })),
  }
}
