import { EOL } from "node:os"
import { Effect } from "effect"
import { detectActorClis } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { actorDetectionsJson, formatActorDetections } from "./shared"

/**
 * `grist actors detect` — purely local Tier 1 CLI detection
 * (UNI spec §11, S-UNI1): no server connection, no credential or
 * login reads. Prints one line per known CLI with its install state
 * and probed version; login is always reported as not checked.
 */
export default Runtime.handler(Commands.commands.actors.commands.detect, (input) =>
  Effect.sync(() => {
    const detections = detectActorClis()
    process.stdout.write(
      (input.format === "json"
        ? JSON.stringify(actorDetectionsJson(detections), null, 2)
        : formatActorDetections(detections)) + EOL,
    )
  }),
)
