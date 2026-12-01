import { EOL } from "node:os"
import { Effect } from "effect"
import { loadTeamSyncState } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import {
  actorRegistrationsJson,
  appendBuiltinActorRegistrations,
  collectActorRegistrations,
  collectMaterializedActorRegistrations,
  formatActorRegistrations,
  mergeActorRegistrations,
} from "./shared"

/**
 * `grist actors list` — the external actors usable here: registered
 * agent_definitions (UNI spec §4.2 / S-UNI1) plus the built-in Tier 1
 * CLIs installed on this machine, which need no registration. Two
 * registered sources, journal first: the sync journal's pending wires
 * (the only journal entries carrying metadata) and the materialized
 * definition files on disk (pulled registrations; the journal
 * manifest records no metadata, so the files' frontmatter is their
 * record). Like the team-objects status/list handlers, this reads
 * local state only — no pull or sync refresh runs first, so what
 * prints is exactly what the local mirror last recorded. Team sync
 * being off only means the journal contributes nothing; the
 * materialized files and the built-ins list either way.
 */
export default Runtime.handler(Commands.commands.actors.commands.list, (input) =>
  Effect.promise(async () => {
    const cwd = process.cwd()
    const json = input.format === "json"

    const state = await loadTeamSyncState(cwd)
    const registrations = appendBuiltinActorRegistrations(
      mergeActorRegistrations(
        state.enabled ? collectActorRegistrations(state) : [],
        collectMaterializedActorRegistrations(cwd),
      ),
    )
    process.stdout.write(
      (json
        ? JSON.stringify(actorRegistrationsJson(registrations), null, 2)
        : formatActorRegistrations(registrations)) + EOL,
    )
  }),
)
