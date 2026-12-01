/**
 * `grist run --attempts N` (spec §4.6, S-ENV3): one task, N parallel
 * attempts in fresh environments, verified-winner landing and
 * distillation. The policy core is `runAttempts` in @grist-ai/logic;
 * this module is the wiring the listener runner's executor
 * established: environments through the server client, runs as child
 * `grist run` processes, verification as a fresh command in each
 * attempt's worktree.
 *
 * Bases: every attempt starts from the same commit — the current
 * HEAD, or the commit of a named checkpoint of the source environment
 * (--checkpoint, of --env or of local). A checkpoint base contributes
 * its commit only: the checkpoint's `.grist` state snapshot is not
 * replayed into attempt worktrees in v1, so attempts start with fresh
 * `.grist` state (plus the attempt marker) regardless of base.
 */
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import { EOL } from "node:os"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import {
  MAX_ATTEMPTS,
  detectVerifyCommand,
  formatAttemptDiffstat,
  formatAttemptsSummary,
  gatewayAuthHeaders,
  loadInviteConfig,
  pendingMemoryPath,
  runAttempts,
  writeAttemptMarker,
  type AttemptEnv,
  type AttemptVerifyResult,
  type AttemptsSummary,
} from "@grist-ai/logic"
import type { ServerConnection } from "../services/server-connection"
import { selfCommand } from "../util/process"

export type AttemptsCommandInput = {
  server: ServerConnection.Resolved
  message: string[]
  attempts: number
  attemptKind: "worktree" | "sandbox"
  verify?: string
  checkpoint?: string
  env?: string
  agent?: string
  model?: string
  format: "default" | "json"
  auto: boolean
  title?: string
}

const VERIFY_TIMEOUT_MS = 600_000
const SETTLE_TIMEOUT_MS = 30_000

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

async function inviteSpentUsd(): Promise<number | undefined> {
  const config = loadInviteConfig()
  if (!config) return undefined
  try {
    const res = await fetch(`${config.gatewayUrl}/v1/usage`, { headers: gatewayAuthHeaders(config) })
    if (!res.ok) return undefined
    const body = (await res.json()) as { spent_usd?: unknown }
    return typeof body.spent_usd === "number" ? body.spent_usd : undefined
  } catch {
    return undefined
  }
}

/** Poll the winner's pending-memory file until its writes settle —
 * session-end distillation is fire-and-forget server-side, so the
 * verdict waits for the file to exist and stop changing (or accepts
 * that the trajectory distilled nothing when no file ever appears). */
async function settlePendingMemory(directory: string): Promise<void> {
  const file = pendingMemoryPath(directory)
  const deadline = Date.now() + SETTLE_TIMEOUT_MS
  let lastSignature: string | undefined
  let stablePolls = 0
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    let signature: string | undefined
    try {
      const stat = fs.statSync(file)
      signature = `${stat.size}:${stat.mtimeMs}`
    } catch {
      signature = undefined
    }
    if (signature !== undefined && signature === lastSignature) {
      stablePolls++
      if (stablePolls >= 3) return
    } else {
      stablePolls = 0
      lastSignature = signature
    }
  }
}

function execAttemptRun(input: {
  directory: string
  message: string[]
  environment: string
  conversationID: string
  agent?: string
  model?: string
  auto: boolean
}): Promise<{ sessionID?: string; ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const args = [
      "run",
      "--format",
      "json",
      "--env",
      input.environment,
      "--conversation",
      input.conversationID,
      ...(input.agent ? ["--agent", input.agent] : []),
      ...(input.model ? ["--model", input.model] : []),
      ...(input.auto ? ["--auto"] : []),
      "--",
      ...input.message,
    ]
    const command = selfCommand()
    const child = spawn(command[0] as string, [...command.slice(1), ...args], {
      cwd: input.directory,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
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
      let sessionID: string | undefined
      let streamError: string | undefined
      for (const line of stdout.split("\n")) {
        if (!line.trim().startsWith("{")) continue
        try {
          const event = JSON.parse(line) as {
            type?: string
            sessionID?: string
            error?: { data?: { message?: string }; name?: string }
          }
          if (typeof event.sessionID === "string") sessionID = event.sessionID
          if (event.type === "error") {
            streamError = event.error?.data?.message ?? event.error?.name ?? "the run reported an error"
          }
        } catch {
          // Non-JSON lines are not run events; the exit code decides.
        }
      }
      if (code === 0 && !streamError) {
        resolve({ ...(sessionID ? { sessionID } : {}), ok: true })
        return
      }
      const tail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 500)
      resolve({
        ...(sessionID ? { sessionID } : {}),
        ok: false,
        error: streamError ?? (tail || `grist run exited with code ${code ?? "unknown"}`),
      })
    })
  })
}

function verifyAttempt(directory: string, command: string): Promise<AttemptVerifyResult> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], {
      cwd: directory,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    })
    let output = ""
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-8192)
    }
    child.stdout.on("data", append)
    child.stderr.on("data", append)
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolve({ status: "errored", error: `verification timed out after ${VERIFY_TIMEOUT_MS / 1000}s` })
    }, VERIFY_TIMEOUT_MS)
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ status: "errored", error: error.message })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      const outputTail = output.trim().split("\n").slice(-12).join("\n").slice(-2000)
      if (code === 0) resolve({ status: "passed", ...(outputTail ? { outputTail } : {}) })
      else resolve({ status: "failed", ...(outputTail ? { outputTail } : {}) })
    })
  })
}

function conversationTitle(message: string): string {
  const line = message.split("\n").find((part) => part.trim().length > 0)?.trim() ?? ""
  return line.length > 80 ? line.slice(0, 77) + "..." : line
}

/** Runs the whole attempts command; returns the process exit code. */
export async function runAttemptsCommand(input: AttemptsCommandInput): Promise<number> {
  const cwd = process.cwd()
  const json = input.format === "json"
  const progress = (line: string) => (json ? process.stderr : process.stdout).write(line + EOL)
  const fail = (message: string): number => {
    process.stderr.write(message + EOL)
    return 1
  }

  if (input.attempts > MAX_ATTEMPTS) {
    return fail(`--attempts is capped at ${MAX_ATTEMPTS} (got ${input.attempts}): each attempt is a full run, and the cap keeps the multiplier honest.`)
  }
  const prompt = input.message.join(" ").trim()
  if (!prompt) return fail("No message given: grist run --attempts <n> \"<task>\"")

  const verify = input.verify
    ? { command: input.verify, source: "--verify" }
    : detectVerifyCommand(cwd)
  if (!verify) {
    return fail(
      "No verification command found: this repo declares no test or check script in package.json, and no --verify command was given. Without a check there is no verified winner, so attempts would be meaningless.",
    )
  }

  const client = OpenCode.make({
    baseUrl: input.server.endpoint.url,
    headers: Service.headers(input.server.endpoint),
  })
  const location = { location: { directory: cwd } }

  // The shared base: a named checkpoint's commit, else current HEAD.
  let base: string
  let baseDescription: string
  if (input.checkpoint) {
    const source = input.env ?? "local"
    const result = await client.grist.environment.checkpoint.list({ ...location, name: source }).catch((error: unknown) => {
      throw new Error(`Could not list checkpoints for environment ${source}: ${error instanceof Error ? error.message : String(error)}`)
    })
    const found = result.checkpoints.find((checkpoint) => checkpoint.id === input.checkpoint)
    if (!found) return fail(`Checkpoint not found: ${input.checkpoint} (see: grist env checkpoints ${source})`)
    if (!found.commit) return fail(`Checkpoint ${input.checkpoint} records no commit to start attempts from.`)
    base = found.commit
    baseDescription = `checkpoint ${found.id} of ${source}`
  } else {
    try {
      base = git(cwd, ["rev-parse", "HEAD"])
    } catch {
      return fail("Could not resolve HEAD: attempts need a git repository with at least one commit.")
    }
    baseDescription = "current HEAD"
  }

  progress(
    `Running ${input.attempts} parallel attempts of this task — each is a full run, so expect roughly ${input.attempts}× the cost of one run.`,
  )
  progress(`Base: ${base.slice(0, 12)} (${baseDescription}) · kind: ${input.attemptKind} · verification: \`${verify.command}\` (${verify.source})`)

  const groupID = `grp_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
  const suffix = groupID.slice(4, 10)
  const created: AttemptEnv[] = []
  try {
    const conversation = await client.grist.conversation.create({
      ...location,
      title: input.title ?? conversationTitle(prompt),
    })
    for (let index = 1; index <= input.attempts; index++) {
      const name = `attempt-${suffix}-${index}`
      const environment = await client.grist.environment.create({ ...location, name, kind: input.attemptKind })
      if (!environment.directory) throw new Error(`Environment ${name} was created without a directory`)
      // Align the fresh worktree to the shared base when it differs
      // (a checkpoint base): the worktree is brand new and clean, so
      // a hard reset is exact, and untracked .grist state is untouched.
      if (git(environment.directory, ["rev-parse", "HEAD"]) !== base) {
        git(environment.directory, ["reset", "--hard", base])
      }
      // The marker goes in BEFORE any run starts: it is what defers
      // this worktree's session distillation to the verdict.
      writeAttemptMarker(environment.directory, { groupID, index })
      created.push({
        index,
        name,
        directory: environment.directory,
        ...(environment.branch ? { branch: environment.branch } : {}),
      })
      progress(`Attempt ${index}: environment ${name}${environment.branch ? ` on ${environment.branch}` : ""}`)
    }

    const before = await inviteSpentUsd()
    const summary: AttemptsSummary = await runAttempts(
      { groupID, attempts: created, verifyCommand: verify.command, targetDirectory: cwd, base },
      {
        execRun: (attempt) =>
          execAttemptRun({
            directory: cwd,
            message: input.message,
            environment: attempt.name,
            conversationID: conversation.id,
            ...(input.agent ? { agent: input.agent } : {}),
            ...(input.model ? { model: input.model } : {}),
            auto: input.auto,
          }),
        verify: (attempt) => verifyAttempt(attempt.directory, verify.command),
        settle: (attempt) => settlePendingMemory(attempt.directory),
        removeAttempt: async (attempt) => {
          try {
            await client.grist.environment.remove({ ...location, name: attempt.name, force: true })
            return { removed: true }
          } catch (error) {
            return { removed: false, error: error instanceof Error ? error.message : String(error) }
          }
        },
        onProgress: (event) => {
          if (event.type === "attempt_finished") progress(`Attempt ${event.index} finished (run ${event.ok ? "succeeded" : "errored"}).`)
          if (event.type === "attempt_verified") progress(`Attempt ${event.index} verification: ${event.status}.`)
          if (event.type === "winner") progress(`Attempt ${event.index} is the verified winner.`)
          if (event.type === "attempt_passing") {
            // Incremental review (S-ENV4): the passing attempt's
            // branch and diffstat are announced at its verdict, while
            // slower attempts may still be running.
            progress(
              `Attempt ${event.index} verified${event.winner ? " (winner)" : ""} — review it now: ${event.branch ? `git diff ${base.slice(0, 12)}...${event.branch}` : "diff unavailable"}${event.diffstat ? ` · ${formatAttemptDiffstat(event.diffstat)}` : ""}`,
            )
          }
          if (event.type === "distillation_deferred") {
            progress(
              `Several attempts passed: distillation is deferred for review (winner attempt ${event.winnerIndex} by default; switch with: grist attempts adopt ${event.groupID} <index>).`,
            )
          }
        },
      },
    )
    const after = await inviteSpentUsd()
    const spendUsd =
      before !== undefined && after !== undefined ? Math.max(0, Math.round((after - before) * 1_000_000) / 1_000_000) : undefined

    if (json) {
      process.stdout.write(
        JSON.stringify(
          {
            group: groupID,
            conversation: conversation.id,
            base,
            verify_command: verify.command,
            winner: summary.winnerIndex ?? null,
            distillation_deferred: summary.distillationDeferred,
            ...(spendUsd !== undefined ? { spend_usd: spendUsd } : {}),
            attempts: summary.attempts.map((attempt) => ({
              index: attempt.index,
              environment: attempt.name,
              branch: attempt.branch ?? null,
              session: attempt.sessionID ?? null,
              run: attempt.run,
              ...(attempt.runError ? { run_error: attempt.runError } : {}),
              verification: attempt.verification,
              winner: attempt.winner,
              also_verified: attempt.alsoVerified,
              ...(attempt.diffstat
                ? {
                    diffstat: {
                      files: attempt.diffstat.files,
                      additions: attempt.diffstat.additions,
                      deletions: attempt.diffstat.deletions,
                      tests_added: attempt.diffstat.testsAdded,
                      tests_modified: attempt.diffstat.testsModified,
                    },
                  }
                : {}),
              branch_kept: attempt.branchKept,
              ...(attempt.retentionError ? { retention_error: attempt.retentionError } : {}),
              distillation: attempt.distillation,
              promoted_memories: attempt.promoted,
              environment_removed: attempt.removed,
            })),
          },
          null,
          2,
        ) + EOL,
      )
    } else {
      process.stdout.write(
        formatAttemptsSummary(summary, {
          conversationID: conversation.id,
          ...(spendUsd !== undefined ? { spendUsd } : {}),
        }) + EOL,
      )
    }
    return summary.winnerIndex !== undefined ? 0 : 1
  } catch (error) {
    // Setup or cycle failure: never leave attempt environments behind.
    for (const attempt of created) {
      await client.grist.environment
        .remove({ ...location, name: attempt.name, force: true })
        .catch(() => undefined)
    }
    return fail(`Attempts failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
