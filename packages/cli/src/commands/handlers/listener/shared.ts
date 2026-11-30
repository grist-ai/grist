import { spawn } from "node:child_process"
import type { ListenerCycleResult, ListenerExecRun, ListenerRunnerStatus } from "@grist-ai/logic"
import { resolveActor } from "../../../run/actor"
import { selfCommand } from "../../../util/process"

/**
 * Pure rendering of `grist listener status` — the per-repo, per-machine
 * runner opt-in (D14). Never includes any credential.
 */
export function formatListenerStatus(status: ListenerRunnerStatus, cwd: string): string {
  if (!status.enabled) {
    return [
      `Listener runner: off for ${cwd} on this machine (${status.machine})`,
      "  Opt in with: grist listener enable",
      "  Only requests for this repo run here; runs execute as each listener's creator.",
    ].join("\n")
  }
  const lines = [
    `Listener runner: on for ${cwd} on this machine (${status.machine})`,
    "  Claim work with: grist listener run-once   or stay polling: grist listener watch",
  ]
  if (status.lastRunAt) lines.push(`  Last run: ${new Date(status.lastRunAt).toISOString()}`)
  if (status.lastError) lines.push(`  Last error: ${status.lastError}`)
  lines.push(`  State: ${status.path}`)
  return lines.join("\n")
}

export function listenerStatusJson(status: ListenerRunnerStatus, cwd: string) {
  return {
    enabled: status.enabled,
    machine: status.machine,
    directory: cwd,
    ...(status.lastRunAt ? { last_run_at: new Date(status.lastRunAt).toISOString() } : {}),
    ...(status.lastError ? { last_error: status.lastError } : {}),
    state_path: status.path,
  }
}

/** One line per cycle outcome, for run-once and watch output. */
export function formatCycleResult(result: ListenerCycleResult): string {
  switch (result.status) {
    case "disabled":
      return "Listener runner is off for this repo on this machine — run: grist listener enable"
    case "no_config":
      return "Not signed in to Grist — run: grist auth login --provider grist"
    case "no_repo_identity":
      return "This repo has no GitHub origin remote, so listener requests cannot be matched to it."
    case "idle":
      return "No queued listener requests for this repo."
    case "contended":
      return `Request ${result.requestId} was claimed by another runner first.`
    case "refused":
      return `Request ${result.requestId} refused at claim: ${result.reason} (the creator was notified).`
    case "parked":
      return `Request ${result.requestId} parked in the approvals inbox (${result.inboxItemId}): ${result.reason} — a human decides; approval makes it claimable again.`
    case "question_parked":
      return `Request ${result.requestId} stopped on an unanswered ask — the question is parked in the approvals inbox (${result.itemId}); the answer resumes session ${result.sessionId ?? ""}.`
    case "resumed":
      return `Inbox answer resumed session ${result.sessionId ?? ""}: the run ${result.ok ? "completed" : "failed"} (item ${result.itemId}).`
    case "expired":
      return `Request ${result.requestId} expired before it could be claimed.`
    case "completed":
      return (
        `Request ${result.requestId} ${result.outcome}: spend $${result.spendUsd.toFixed(4)}` +
        (result.sessionId ? ` · session ${result.sessionId}` : "") +
        (result.overRunCap ? " · over the listener's per-run cap (recorded on the audit trail)" : "")
      )
    case "error":
      return `Runner error: ${result.message}`
  }
}

/**
 * The real executor: a claimed request runs as a child `grist run` in
 * this repo, inheriting this process's environment — so the run
 * presents the same gateway credential the operator signed in with,
 * and the gateway meters it exactly like an interactive run (team key
 * sharing included). The request's environment/conversation/agent
 * targets map to the run's own flags. Success = clean exit with no
 * error event in the JSON stream.
 *
 * Bot bridge (S-UNI5): when the claim resolved a bot binding, the
 * run fires as the bot. If the bot's agent (or, without a bot, the
 * request target's agent) resolves to a registration with an
 * adapter, the child run goes through the actor spine
 * (`grist run --actor <name>`) instead of the native loop — the
 * smallest honest bridge: the same child-process seam, the same
 * JSON stream contract, the same completion and spend reporting.
 * Its limits, stated plainly:
 * - Envelope and claim-time governance are unchanged: the gateway
 *   judged the envelope (and team policy) before the claim, so
 *   breaches park and denials refuse exactly as for native runs.
 * - The actor spine enforces team policy again in the child, so a
 *   policy that changed between claim and execution still refuses;
 *   the refusal surfaces as this run's error.
 * - External actors run in the repo directory: the actor spine
 *   takes no environment, so a bot's environment applies to native
 *   dispatches only. A bot's home conversation (S-BOT2) is not
 *   built; the run joins the request target's conversation when
 *   one is named, else the actor run creates its own.
 * - Resumed runs (a session id is present) always go native: an
 *   external actor's session cannot be resumed by the native loop,
 *   and pretending otherwise would corrupt the thread.
 * - In-run cross-boundary permission asks cannot park for an
 *   external actor: Grist does not mediate the external CLI's tool
 *   calls, so there is no ask event to park. The external CLI runs
 *   under its own permission posture inside the repo.
 */
export const execListenerRun: ListenerExecRun = async (input) => {
  const effectiveAgent = input.bot?.agent ?? input.agent
  const actor =
    !input.sessionId && effectiveAgent
      ? await resolveActor(input.directory, effectiveAgent).catch(() => undefined)
      : undefined
  const args = actor
    ? [
        "run",
        "--format",
        "json",
        "--actor",
        effectiveAgent as string,
        ...(input.conversation ? ["--conversation", input.conversation] : []),
        input.prompt,
      ]
    : [
        "run",
        "--format",
        "json",
        ...(input.environment ?? input.bot?.environment.name
          ? ["--env", (input.environment ?? input.bot?.environment.name) as string]
          : []),
        ...(input.conversation ? ["--conversation", input.conversation] : []),
        ...(input.agent ? ["--agent", input.agent] : []),
        ...(input.sessionId ? ["--session", input.sessionId] : []),
        input.prompt,
      ]
  return new Promise((resolve) => {
    const command = selfCommand()
    const child = spawn(command[0] as string, [...command.slice(1), ...args], {
      cwd: input.directory,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // How a run links its inbox questions back to the claimed
        // request (and, on a resume, to the session being resumed).
        ...(input.requestId ? { GRIST_LISTENER_REQUEST_ID: input.requestId } : {}),
        ...(input.sessionId ? { GRIST_LISTENER_SESSION_ID: input.sessionId } : {}),
      },
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4096)
    })
    child.on("error", (error) => resolve({ ok: false, error: error.message }))
    child.on("close", (code) => {
      let sessionId: string | undefined
      let streamError: string | undefined
      let permissionAsk: { action: string; resources: string[] } | undefined
      for (const line of stdout.split("\n")) {
        if (!line.trim().startsWith("{")) continue
        try {
          const event = JSON.parse(line) as {
            type?: string
            sessionID?: string
            action?: string
            resources?: unknown
            properties?: { action?: string; resources?: unknown }
            error?: { data?: { message?: string }; name?: string; message?: string }
          }
          if (typeof event.sessionID === "string") sessionId = event.sessionID
          if (event.type === "error") {
            // The actor spine's error lines carry the message at the
            // top level (a policy refusal reads exactly as it was
            // refused); native error events nest it under data.
            streamError =
              event.error?.data?.message ?? event.error?.message ?? event.error?.name ?? "the run reported an error"
          }
          // A permission ask in a headless run is never answered —
          // the deferred fails and the run stops. Remember the ask
          // so the cycle can park it in the approvals inbox.
          if (event.type === "permission.asked") {
            const action = event.action ?? event.properties?.action
            const rawResources = event.resources ?? event.properties?.resources
            if (typeof action === "string") {
              permissionAsk = {
                action,
                resources: Array.isArray(rawResources)
                  ? rawResources.filter((r): r is string => typeof r === "string")
                  : [],
              }
            }
          }
        } catch {
          // Non-JSON lines are not run events; the exit code decides.
        }
      }
      if (code === 0 && !streamError) {
        resolve({ ...(sessionId ? { sessionId } : {}), ok: true })
        return
      }
      const tail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 500)
      // Only the outside-the-environment ask maps onto a
      // cross-boundary kind in v1 (spec §7): the run wanted paths
      // beyond its environment and nobody was present to answer.
      const escalation =
        permissionAsk?.action === "external_directory"
          ? {
              boundary: "write-outside-environment" as const,
              question:
                `An unattended run stopped on an unanswered permission ask: it wanted access outside its environment` +
                (permissionAsk.resources.length > 0 ? ` (${permissionAsk.resources.join(", ")})` : "") +
                ` and nobody was present to answer. Your answer resumes the session — say what it may do, or what to do instead.`,
            }
          : undefined
      resolve({
        ...(sessionId ? { sessionId } : {}),
        ok: false,
        error: streamError ?? tail ?? `grist run exited with code ${code ?? "unknown"}`,
        ...(escalation ? { escalation } : {}),
      })
    })
  })
}
