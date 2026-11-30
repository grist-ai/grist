import { EOL } from "node:os"
import { Effect } from "effect"
import { loadTeamSyncState } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import {
  actorRegistrationsJson,
  collectActorRegistrations,
  collectMaterializedActorRegistrations,
  formatActorRegistrations,
  mergeActorRegistrations,
} from "./shared"

/**
 * `grist actors list` — external agent registrations from the LOCAL
 * team-objects mirror (UNI spec §4.2 / S-UNI1): agent_definitions
 * whose adapter block parses. Two local sources, journal first: the
 * sync journal's pending wires (the only journal entries carrying
 * metadata) and the materialized definition files on disk (pulled
 * registrations; the journal manifest records no metadata, so the
 * files' frontmatter is their record). Like the team-objects
 * status/list handlers, this reads local state only — no pull or
 * sync refresh runs first, so what prints is exactly what the local
 * mirror last recorded.
 */
export default Runtime.handler(Commands.commands.actors.commands.list, (input) =>
  Effect.promise(async () => {
    const cwd = process.cwd()
    const json = input.format === "json"
    const fail = (message: string) => {
      process.exitCode = 1
      process.stdout.write((json ? JSON.stringify({ actors: [], error: message }, null, 2) : message) + EOL)
    }

    const state = await loadTeamSyncState(cwd)
    if (!state.enabled) {
      return fail(`team sync is off for ${cwd} — opt in first: grist team-memory enable`)
    }

    const registrations = mergeActorRegistrations(
      collectActorRegistrations(state),
      collectMaterializedActorRegistrations(cwd),
    )
    process.stdout.write(
      (json
        ? JSON.stringify(actorRegistrationsJson(registrations), null, 2)
        : formatActorRegistrations(registrations)) + EOL,
    )
  }),
)
