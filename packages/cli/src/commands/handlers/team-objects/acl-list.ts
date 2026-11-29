import { EOL } from "node:os"
import { Effect, Option } from "effect"
import {
  containerForDirectory,
  getTeamContainerAcl,
  loadInviteConfig,
  TEAM_GLOBAL_CONTAINER,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { formatTeamContainerAcl, teamContainerAclJson } from "./shared"

/**
 * `grist team-objects acl list [container] [--global]` — a container's
 * access list (S-FS4a): who holds read/write/admin, and the caller's
 * own effective access. Any member may look; changing the list is
 * `acl grant` / `acl revoke`.
 */
export default Runtime.handler(Commands.commands["team-objects"].commands.acl.commands.list, (input) =>
  Effect.promise(async () => {
    const config = loadInviteConfig()
    if (!config) {
      process.stdout.write("Not signed in to Grist — run: grist auth login --provider grist" + EOL)
      return
    }
    const container = input.global
      ? TEAM_GLOBAL_CONTAINER
      : (Option.getOrUndefined(input.container) ?? containerForDirectory(process.cwd()))
    try {
      const acl = await getTeamContainerAcl(config, container)
      process.stdout.write(
        (input.format === "json"
          ? JSON.stringify(teamContainerAclJson(acl), null, 2)
          : formatTeamContainerAcl(acl)) + EOL,
      )
    } catch (error) {
      process.stdout.write(
        (error instanceof Error ? error.message : "The access list could not be read.") + EOL,
      )
    }
  }),
)
