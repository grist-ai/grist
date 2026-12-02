import type { ActorCliDetection, ActorRegistration } from "@grist-ai/logic"

/**
 * The registration collectors moved to @grist-ai/logic in S-FAN1
 * (the server composes the same registry for the app's actor
 * picker); they are re-exported here so this module's importers
 * keep their paths.
 */
export {
  appendBuiltinActorRegistrations,
  BUILTIN_CONTAINER,
  collectActorRegistrations,
  collectBuiltinActorRegistrations,
  collectMaterializedActorRegistrations,
  mergeActorRegistrations,
  type ActorRegistration,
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
