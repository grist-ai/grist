import { EOL } from "node:os"
import { Effect } from "effect"
import { listGateDecisions, type GateDecisionRecord } from "@grist-ai/logic"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/**
 * `grist actors decisions` — Gate v2's audit trail for this project
 * (UNI spec §7): every recorded actor decision, newest first, with
 * the chosen actor, how it came to run (Auto, a conversation pin, or
 * an explicit --actor pick), the one-line reason, and, in JSON, the
 * full candidate scoring. Local state only, like `grist actors
 * list`: what prints is exactly what the project's gate log holds.
 */
export default Runtime.handler(Commands.commands.actors.commands.decisions, (input) =>
  Effect.promise(async () => {
    const decisions = listGateDecisions(process.cwd())
    process.stdout.write(
      (input.format === "json" ? JSON.stringify({ decisions }, null, 2) : formatDecisions(decisions)) + EOL,
    )
  }),
)

export function formatDecisions(decisions: readonly GateDecisionRecord[]): string {
  if (decisions.length === 0) return "No gate decisions recorded for this project"
  return decisions
    .map((decision) =>
      [
        new Date(decision.at).toISOString(),
        decision.source,
        decision.chosen,
        decision.conversationID ?? "-",
        decision.reason,
      ].join("\t"),
    )
    .join("\n")
}
