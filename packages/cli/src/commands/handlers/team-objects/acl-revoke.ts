import { EOL } from "node:os"
import { Effect, Option } from "effect"
import {
  containerForDirectory,
  loadInviteConfig,
  revokeTeamContainerAcl,
  TEAM_GLOBAL_CONTAINER,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { formatTeamContainerAclChange, teamContainerAclChangeJson } from "./shared"

/**
 * `grist team-objects acl revoke <user-id> [--container <c>]
 * [--global]`. Same account-holder rule as granting. Revoking the
 * last grant on a container dissolves its access list: the container
 * returns to the membership baseline, and the output says so.
 */
export default Runtime.handler(Commands.commands["team-objects"].commands.acl.commands.revoke, (input) =>
  Effect.promise(async () => {
    const json = input.format === "json"
    const fail = (message: string) => {
      process.exitCode = 1
      process.stdout.write((json ? JSON.stringify({ error: message }, null, 2) : message) + EOL)
    }
    const config = loadInviteConfig()
    if (!config) return fail("Not signed in to Grist — run: grist auth login --provider grist")
    const container = input.global
      ? TEAM_GLOBAL_CONTAINER
      : (Option.getOrUndefined(input.container) ?? containerForDirectory(process.cwd()))
    try {
      const change = await revokeTeamContainerAcl(config, { container, userId: input.user })
      process.stdout.write(
        (json
          ? JSON.stringify(teamContainerAclChangeJson(change), null, 2)
          : formatTeamContainerAclChange(
              change,
              `Revoked ${input.user}'s grant in container ${container}.`,
            )) + EOL,
      )
    } catch (error) {
      fail(error instanceof Error ? error.message : "The grant could not be revoked.")
    }
  }),
)
