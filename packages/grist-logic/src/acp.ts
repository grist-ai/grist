import { spawn, type ChildProcess } from "node:child_process"
import type { ActorRun, AgentAdapter } from "./actors.js"

/**
 * The ACP transport (UNI spec §§5.1, 14; S-UNI6): the Agent Client
 * Protocol spoken as a client, so any agent that serves ACP over
 * stdio runs under Grist with the full spine — handoff packet,
 * session recording, outcome grading, Gate v2, team policy — with
 * no per-agent code. Two drivers ride it:
 *
 * - `acp` (generic): the registration supplies the command; coverage
 *   is open-ended rather than a fixed provider list.
 * - `antigravity`: Google's agent CLI `agy`, whose `acp` subcommand
 *   is an ACP server. T3 Code drives Antigravity exactly this way
 *   (spawn `agy acp`, speak ACP), plus profile machinery of its own
 *   that Grist deliberately does not copy: Grist spawns the CLI
 *   plainly, so the run uses the user's own default Antigravity
 *   profile and login, like every other actor.
 *
 * The client is hand-rolled, for the reason mcp-upstream.ts gives:
 * this package carries no runtime dependencies, and T3's ACP
 * adapter (the §14 port candidate) is built on Effect services
 * whose shape does not transplant. What is ported from T3's
 * research is the protocol knowledge: the initialize / session/new
 * / session/prompt flow, and Antigravity's session system-prompt
 * channel (below). No T3 code, and none of its telemetry, is
 * carried over.
 *
 * Honest capabilities, declared at initialize: this client serves
 * no filesystem and no terminal to the agent (`fs` and `terminal`
 * capabilities are false — the agent works with its own tools, as
 * every ACP coding agent does), and it never approves the agent's
 * tool calls: a `session/request_permission` is answered
 * `cancelled`, because a Grist run has no user present to ask and
 * Grist does not mediate an external agent's internal tool calls
 * (the docs' stated limit). An agent whose own configured posture
 * asks before edits will therefore report what it could not do;
 * an agent configured by its owner to work autonomously is
 * unaffected. Modes are never set by this client: the agent's own
 * current mode governs.
 */

function recordValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

const AUTH_REQUIRED_CODE = -32000

/**
 * One ACP session over a child's stdio: newline-delimited JSON-RPC,
 * requests from this client, notifications and requests from the
 * agent. Only the surface the runner needs is implemented —
 * initialize, authenticate, session/new, session/prompt,
 * session/cancel, session/update folding, and the permission
 * answer. Everything else the agent asks for is refused as an
 * unsupported method, which is the honest answer for capabilities
 * this client declared false.
 */
class AcpConnection {
  private buffer = ""
  private nextID = 1
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  closed = false
  spawnError: Error | undefined
  stderrTail = ""
  /** Assistant text folded from `agent_message_chunk` updates. */
  text = ""
  /** The last session cost the agent reported in a `usage_update`, when it named USD. */
  costUSD: number | undefined

  constructor(private readonly child: ChildProcess) {
    child.stdout?.on("data", (chunk: Buffer) => this.onData(chunk))
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf-8")).slice(-2000)
    })
    child.on("error", (error) => {
      this.spawnError = error
    })
    child.on("close", () => {
      this.closed = true
      const error = this.spawnError ?? new Error("the agent process exited before the run completed")
      for (const entry of this.pending.values()) entry.reject(error)
      this.pending.clear()
    })
  }

  private onData(chunk: Buffer) {
    this.buffer += chunk.toString("utf-8")
    for (;;) {
      const newline = this.buffer.indexOf("\n")
      if (newline < 0) return
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line) this.onLine(line)
    }
  }

  private onLine(line: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return // Not JSON: the agent's stray stdout is not protocol, and must not sink the run.
    }
    const message = recordValue(parsed)
    if (!message) return
    const id = typeof message.id === "number" ? message.id : undefined
    if (id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const entry = this.pending.get(id)
      if (!entry) return
      this.pending.delete(id)
      const error = recordValue(message.error)
      if (error) {
        const rpcError = new Error(
          typeof error.message === "string" && error.message.length > 0 ? error.message : `JSON-RPC error ${String(error.code)}`,
        ) as Error & { code?: number }
        if (typeof error.code === "number") rpcError.code = error.code
        entry.reject(rpcError)
      } else {
        entry.resolve(message.result)
      }
      return
    }
    if (typeof message.method === "string" && (typeof message.id === "number" || typeof message.id === "string")) {
      this.onAgentRequest(message.id, message.method)
      return
    }
    if (message.method === "session/update") {
      this.onSessionUpdate(recordValue(message.params))
    }
  }

  private onAgentRequest(id: number | string, method: string) {
    if (method === "session/request_permission") {
      // No user is present in a run, and Grist does not approve an
      // external agent's tool calls: the answer is the protocol's
      // own "cancelled" outcome, never an allow option.
      this.write({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } })
      return
    }
    this.write({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `${method} is not served by this client (its capabilities were declared at initialize)` },
    })
  }

  private onSessionUpdate(params: Record<string, unknown> | undefined) {
    const update = recordValue(params?.update)
    if (!update) return
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = recordValue(update.content)
      if (content?.type === "text" && typeof content.text === "string") this.text += content.text
      return
    }
    if (update.sessionUpdate === "usage_update") {
      const cost = recordValue(update.cost)
      const amount = cost ? finiteNumber(cost.amount) : undefined
      if (amount !== undefined && cost?.currency === "USD") this.costUSD = amount
    }
  }

  private write(message: Record<string, unknown>) {
    try {
      this.child.stdin?.write(JSON.stringify(message) + "\n")
    } catch {
      // The process is gone; the close handler settles the run.
    }
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextID++
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ jsonrpc: "2.0", id, method, params })
    })
  }

  notify(method: string, params: Record<string, unknown>) {
    this.write({ jsonrpc: "2.0", method, params })
  }

  kill() {
    try {
      this.child.kill("SIGTERM")
    } catch {
      // Already gone.
    }
  }
}

/**
 * Run one prompt through an ACP agent process and fold the session
 * into the shared run shape. The process discipline mirrors the CLI
 * runners': the child runs in the target directory, an abort sends
 * the protocol's cancel and then SIGTERM (the contract's Cancel
 * operation), a spawn failure grades "unavailable", and the agent
 * process — a long-lived server, unlike the one-shot CLIs — is
 * terminated when the run ends, because the run owns it.
 */
async function runAcpSession(input: {
  /** The full argv: executable plus its arguments. */
  argv: string[]
  /** How the command names itself in error messages. */
  label: string
  directory: string
  prompt: string
  instructions?: string
  signal?: AbortSignal
  /** Extra environment for the agent process, merged over the inherited one (tests steer stub agents this way). */
  env?: Record<string, string>
  /** Auth method to authenticate with before session/new when the agent advertises it (Antigravity's posture in T3). */
  eagerAuthMethod?: string
  /** Auth methods in preference order when session/new demands authentication. */
  authPreference?: string[]
  /**
   * The driver's session/new `_meta`, computed from the initialize
   * result — the channel a genuine instruction path rides. When it
   * returns undefined while instructions were supplied, the runner
   * falls back to prefixing the prompt with them, so the packet is
   * delivered either way.
   */
  sessionMeta?: (initializeResult: Record<string, unknown>, instructions: string) => Record<string, unknown> | undefined
}): Promise<ActorRun> {
  const [command, ...args] = input.argv
  if (!command) return { status: "unavailable", text: "", error: "no command configured for this actor" }
  if (input.signal?.aborted) return { status: "interrupted", text: "", error: "aborted before start" }

  const child = spawn(command, args, {
    cwd: input.directory,
    ...(input.env ? { env: { ...process.env, ...input.env } } : {}),
  })
  const connection = new AcpConnection(child)
  let aborted = false
  let sessionID: string | undefined
  const onAbort = () => {
    aborted = true
    if (sessionID) connection.notify("session/cancel", { sessionId: sessionID })
    connection.kill()
  }
  input.signal?.addEventListener("abort", onAbort, { once: true })

  const fail = (error: unknown): ActorRun => {
    const message = error instanceof Error ? error.message : String(error)
    return {
      status: "failed",
      text: connection.text,
      ...(sessionID ? { externalSessionID: sessionID } : {}),
      error: message,
    }
  }

  try {
    const initialize = recordValue(
      await connection.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "grist", title: "Grist" },
      }),
    )
    if (!initialize) return fail(new Error("the agent answered initialize with no result"))

    const authMethods = (Array.isArray(initialize.authMethods) ? initialize.authMethods : [])
      .map((method) => recordValue(method))
      .flatMap((method) => (typeof method?.id === "string" ? [method.id] : []))
    const authenticate = async (): Promise<boolean> => {
      const preference = [...(input.eagerAuthMethod ? [input.eagerAuthMethod] : []), ...(input.authPreference ?? [])]
      const methodID = preference.find((candidate) => authMethods.includes(candidate)) ?? authMethods[0]
      if (!methodID) return false
      await connection.request("authenticate", { methodId: methodID })
      return true
    }
    if (input.eagerAuthMethod && authMethods.includes(input.eagerAuthMethod)) await authenticate()

    const meta =
      input.instructions && input.sessionMeta ? input.sessionMeta(initialize, input.instructions) : undefined
    const promptText =
      input.instructions && !meta ? `${input.instructions}\n\n${input.prompt}` : input.prompt

    const newSession = async () =>
      recordValue(
        await connection.request("session/new", {
          cwd: input.directory,
          mcpServers: [],
          ...(meta ? { _meta: meta } : {}),
        }),
      )
    let session: Record<string, unknown> | undefined
    try {
      session = await newSession()
    } catch (error) {
      const code = (error as { code?: number }).code
      if (code !== AUTH_REQUIRED_CODE || !(await authenticate())) throw error
      session = await newSession()
    }
    if (!session || typeof session.sessionId !== "string" || session.sessionId.length === 0) {
      return fail(new Error("the agent answered session/new with no session id"))
    }
    sessionID = session.sessionId

    const promptResult = recordValue(
      await connection.request("session/prompt", {
        sessionId: sessionID,
        prompt: [{ type: "text", text: promptText }],
      }),
    )
    if (aborted) {
      return { status: "interrupted", text: connection.text, externalSessionID: sessionID, error: "interrupted" }
    }
    const stopReason = typeof promptResult?.stopReason === "string" ? promptResult.stopReason : undefined
    const usage = recordValue(promptResult?.usage)
    const inputTokens = usage ? finiteNumber(usage.inputTokens) : undefined
    const outputTokens = usage ? finiteNumber(usage.outputTokens) : undefined
    const reported = {
      externalSessionID: sessionID,
      ...(connection.costUSD !== undefined ? { costUSD: connection.costUSD } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    }
    if (stopReason === "refusal") {
      return { status: "failed", text: connection.text, ...reported, error: "the agent refused the prompt (stop reason refusal)" }
    }
    if (stopReason === "cancelled") {
      return { status: "failed", text: connection.text, ...reported, error: "the agent cancelled the run (stop reason cancelled)" }
    }
    return { status: "succeeded", text: connection.text, ...reported }
  } catch (error) {
    if (aborted) {
      return {
        status: "interrupted",
        text: connection.text,
        ...(sessionID ? { externalSessionID: sessionID } : {}),
        error: "interrupted",
      }
    }
    if (connection.spawnError) {
      // A spawn failure surfaces through whichever request was in
      // flight when the process died; before initialize answers it
      // means the agent never started, which is "unavailable", the
      // CLI runners' grade for a command that cannot be started.
      return { status: "unavailable", text: "", error: `${input.label}: ${connection.spawnError.message}` }
    }
    return fail(error)
  } finally {
    input.signal?.removeEventListener("abort", onAbort)
    connection.kill()
  }
}

/**
 * Split a registration's command into argv on whitespace. There is
 * deliberately no quoting or shell: the command is an executable
 * plus plain arguments (`my-agent --acp`), never a shell line, the
 * same trust posture as every other runner's single command.
 */
export function commandArgv(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0)
}

export type AcpActorRun = ActorRun

/**
 * The generic ACP adapter spine (UNI spec §§5.1, 5.3): the
 * registration's command is the whole integration — any agent that
 * serves ACP over stdio runs, registered by name, command, and
 * capability tags alone. The handoff packet arrives through the
 * prompt prefix (ACP has no standard system-prompt parameter, so
 * the prefix is the honest channel, recorded as such by the
 * rendering ladder); should an instruction text ever be handed to
 * this runner directly, it is prefixed the same way rather than
 * dropped. A registration with no command has nothing to spawn and
 * grades "unavailable" naming the gap.
 */
export async function runAcpActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
  instructions?: string
  env?: Record<string, string>
}): Promise<AcpActorRun> {
  const command = input.adapter.command
  if (!command) {
    return {
      status: "unavailable",
      text: "",
      error: "driver acp needs adapter_command naming the agent's ACP command (for example: my-agent --acp)",
    }
  }
  return runAcpSession({
    argv: commandArgv(command),
    label: command,
    directory: input.directory,
    prompt: input.prompt,
    ...(input.instructions ? { instructions: input.instructions } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.env ? { env: input.env } : {}),
  })
}

export type AntigravityActorRun = ActorRun

/**
 * Antigravity's session/new `_meta` instruction channel, as T3
 * Code's adapter establishes it: when the initialize result's
 * agent capabilities advertise
 * `_meta.antigravity.systemPrompt.append`, the session/new request
 * carries the brief at `_meta.antigravity.systemPrompt.append`.
 * An agent that does not advertise it gets no `_meta`, and the
 * runner's prompt-prefix fallback delivers the packet instead.
 */
function antigravitySessionMeta(
  initializeResult: Record<string, unknown>,
  instructions: string,
): Record<string, unknown> | undefined {
  const capabilities = recordValue(initializeResult.agentCapabilities)
  const extension = recordValue(recordValue(capabilities?._meta)?.antigravity)
  const systemPrompt = recordValue(extension?.systemPrompt)
  if (systemPrompt?.append !== true) return undefined
  return { antigravity: { systemPrompt: { append: instructions } } }
}

/**
 * The antigravity adapter spine (UNI spec §5, ACP transport):
 * spawn `agy acp` and speak ACP through the shared session runner.
 * Authentication follows T3's posture: when the agent advertises
 * its personal Google method (`oauth-personal`), authenticate with
 * it before session/new — it resolves against the login the user
 * already has in the CLI, and no credential passes through Grist.
 * The handoff packet rides the `_meta` system-prompt channel the
 * agent advertises (above), with the prompt prefix as the fallback
 * for an agent that does not advertise it.
 *
 * The spawn carries `--dangerously-skip-permissions` (agy's own
 * flag, the posture of its interactive Auto mode). Without it the
 * run cannot work: this client answers every
 * `session/request_permission` with the protocol's cancelled
 * outcome, so an agent that asks before editing is refused every
 * write, ends its turn anyway, and reports success for work it
 * never landed (observed live 2026-12-01: run succeeded, zero
 * edits, Grist's recheck failed the grade). The flag is scoped to
 * this driver — the generic ACP runner's never-approve posture is
 * unchanged — and it matches the write access the other drivers
 * run with in a directory the user pointed Grist at (Codex's
 * workspace-write sandbox). The grading recheck remains the net:
 * an agent that edits badly still fails, it just gets to edit.
 */
export async function runAntigravityActor(input: {
  adapter: AgentAdapter
  prompt: string
  directory: string
  signal?: AbortSignal
  /** The rendered handoff packet (S-UNI2), delivered through the `_meta` system-prompt channel described above. */
  instructions?: string
  env?: Record<string, string>
}): Promise<AntigravityActorRun> {
  const command = input.adapter.command ?? "agy"
  return runAcpSession({
    argv: [command, "acp", "--dangerously-skip-permissions"],
    label: command,
    directory: input.directory,
    prompt: input.prompt,
    ...(input.instructions ? { instructions: input.instructions } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.env ? { env: input.env } : {}),
    eagerAuthMethod: "oauth-personal",
    authPreference: ["oauth-personal"],
    sessionMeta: antigravitySessionMeta,
  })
}
