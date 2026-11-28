import { EOL } from "node:os"
import { Effect, Option } from "effect"
import {
  containerForDirectory,
  grantTeamContainerAcl,
  loadInviteConfig,
  TEAM_CONTAINER_ACCESS_LEVELS,
  TEAM_GLOBAL_CONTAINER,
  type TeamContainerAccess,
} from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { formatTeamContainerAclChange, teamContainerAclChangeJson } from "./shared"

/**
 * `grist team-objects acl grant <user-id> <read|write|admin>
 * [--container <c>] [--global]`. Account-holder-only at the gateway:
 * a delegated API key is refused there with
 * `acl_change_requires_account_auth`, surfaced here as-is — the same
 * posture as enabling a listener or deciding an inbox item.
 */
export default Runtime.handler(Commands.commands["team-objects"].commands.acl.commands.grant, (input) =>
  Effect.promise(async () => {
    const json = input.format === "json"
    const fail = (message: string) => {
      process.exitCode = 1
      process.stdout.write((json ? JSON.stringify({ error: message }, null, 2) : message) + EOL)
    }
    if (!(TEAM_CONTAINER_ACCESS_LEVELS as readonly string[]).includes(input.access)) {
      return fail(`Access must be "read", "write" or "admin", not "${input.access}".`)
    }
    const config = loadInviteConfig()
    if (!config) return fail("Not signed in to Grist — run: grist auth login --provider grist")
    const container = input.global
      ? TEAM_GLOBAL_CONTAINER
      : (Option.getOrUndefined(input.container) ?? containerForDirectory(process.cwd()))
    try {
      const change = await grantTeamContainerAcl(config, {
        container,
        userId: input.user,
        access: input.access as TeamContainerAccess,
      })
      process.stdout.write(
        (json
          ? JSON.stringify(teamContainerAclChangeJson(change), null, 2)
          : formatTeamContainerAclChange(
              change,
              `Granted ${input.user} ${input.access} access to container ${container}.`,
            )) + EOL,
      )
    } catch (error) {
      fail(error instanceof Error ? error.message : "The grant could not be recorded.")
    }
  }),
)
