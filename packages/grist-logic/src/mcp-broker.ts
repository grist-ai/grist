import { actorPolicyFromState, loadActorPolicy, mcpToolDenial, type ActorPolicy } from "./actor-policy.js"
import { INBOX_BOUNDARIES, postInboxItem, type InboxBoundary } from "./inbox.js"
import { loadInviteConfig, type InviteConfig } from "./invite-config.js"
import { hashMcpArgs, recordMcpAudit, summarizeMcpArgs } from "./mcp-audit.js"
import {
  brokeredToolName,
  brokeredToolServerPrefix,
  isCrossBoundaryEffects,
  mcpServerRegistrationsFromState,
  mcpServerToolPrefix,
  upstreamToolEffects,
  type LoadedMcpServer,
  type McpEffectsClass,
} from "./mcp-servers.js"
import type { McpCaller } from "./mcp-tokens.js"
import type { McpToolCallResult, McpToolDefinition, McpToolProvider } from "./mcp-tools.js"
import {
  checkToolDescriptions,
  connectMcpUpstream,
  reportMcpUpstreamStatus,
  resolveDeclaredEnv,
  type McpServerDescriptionState,
  type McpUpstreamConnection,
  type McpUpstreamToolInfo,
} from "./mcp-upstream.js"
import { containerForDirectory, TEAM_GLOBAL_CONTAINER } from "./memory/team-objects.js"
import { loadTeamSyncState, type TeamSyncState } from "./memory/team-sync.js"

/**
 * Upstream MCP brokering at the local endpoint (MCP/skills gateway
 * spec §4.5 and §5, S-MCPG3). This provider wraps the Grist tools
 * provider: Grist's own six tools pass through untouched (the inner
 * provider audits them as before), and every registered upstream
 * server's tools join the same tools/list and tools/call surface
 * under namespaced names (`<server>__<tool>`), so one endpoint
 * serves the team's own tools and its governed upstreams together.
 *
 * The rules enforced here, in the order a call meets them:
 *
 * - Visibility. A registration is visible to the machine owner (this
 *   repo's container plus team-global registrations) and to a run
 *   token only for its own container. A token also sees a brokered
 *   tool only when its scope names it, or when the tool is a `read`
 *   and the token carries the read-only tool set (§4.4's scope: the
 *   read tools plus outcome_propose and inbox_park).
 * - Per-container deny (§5 rule 3). The caller's container policy
 *   (the actor_policy object's MCP deny fields) can deny a server,
 *   a single tool, or a whole effects class. Denied tools are not
 *   listed; a direct call is refused with the policy's reason.
 * - Description pause (§4.5). Before a call executes, the server's
 *   tool descriptions are re-read and judged against the baselines
 *   in mcp-upstream.ts. A changed (or newly appeared) tool's calls
 *   refuse with the reason until a human acknowledges the change.
 * - Effects (§5). A tool's class is the registration's declaration,
 *   or the conservative classifier's verdict, marked undeclared.
 *   Cross-boundary classes park in the team inbox before executing,
 *   for token callers and local callers alike: the local endpoint
 *   cannot tell an attended local call from an unattended one, and
 *   a brokered upstream offers no native approval surface Grist
 *   could surface instead, so the park is the approval (rule 2's
 *   honest local form). A parked call does NOT execute; like
 *   `inbox_park`, the park is a question a human decides, and the
 *   audit row records it.
 *
 * Every brokered call, refusal and park writes one audit row in the
 * §6 shape (server = the registration's name, argument hash and
 * redacted summary, never bodies), and description transitions
 * write their own rows, so the trail shows why a tool paused.
 *
 * Connections are lazy and owned by this provider: a registered
 * stdio server starts on first use and dies with `close()` (the
 * endpoint's shutdown); a failed connection is dropped and retried
 * on the next call rather than cached as broken.
 */

export type McpBrokerDeps = {
  cwd: string
  /** The Grist tools provider this broker wraps. */
  inner: McpToolProvider
  loadState?: (cwd: string) => Promise<TeamSyncState>
  connect?: (
    server: LoadedMcpServer,
    env: Record<string, string>,
  ) => Promise<McpUpstreamConnection>
  resolveEnv?: (names: string[]) => Record<string, string>
  now?: () => number
  audit?: typeof recordMcpAudit
  postInboxItem?: typeof postInboxItem
  loadInviteConfig?: () => InviteConfig | undefined
  reportStatus?: (cwd: string, entry: McpServerDescriptionState) => Promise<unknown>
}

export type McpBrokerProvider = McpToolProvider & {
  /** Close every upstream connection this provider opened (stdio children die with it). */
  close(): Promise<void>
}

const READ_TOOL_SET = ["memory_recall", "failed_approaches", "code_map_get", "filesystem_read"]

/** The D6 boundary a cross-boundary effects class parks under. */
const BOUNDARY_FOR_EFFECTS: Record<string, InboxBoundary> = {
  send: "send",
  deploy: "deploy",
  spend: "spend-beyond-envelope",
  write_external: "write-outside-environment",
}

function text(payload: Record<string, unknown>): McpToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] }
}

function failureResult(error: string): McpToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify({ error }) }], isError: true }
}

type CatalogEntry = {
  server: LoadedMcpServer
  tool: McpUpstreamToolInfo
  effects: McpEffectsClass
  declared: boolean
  paused: boolean
}

export function createMcpBrokerProvider(deps: McpBrokerDeps): McpBrokerProvider {
  const now = deps.now ?? Date.now
  const loadState = deps.loadState ?? loadTeamSyncState
  const audit = deps.audit ?? recordMcpAudit
  const reportStatus = deps.reportStatus ?? reportMcpUpstreamStatus
  const connections = new Map<string, Promise<McpUpstreamConnection>>()
  const ownContainer = containerForDirectory(deps.cwd)

  async function registrations(): Promise<LoadedMcpServer[]> {
    const state = await loadState(deps.cwd).catch(() => undefined)
    return state ? mcpServerRegistrationsFromState(state, deps.cwd) : []
  }

  async function policyFor(container: string): Promise<ActorPolicy | undefined> {
    const state = await loadState(deps.cwd).catch(() => undefined)
    if (state) {
      const fromState = actorPolicyFromState(state, container)
      if (fromState) return fromState
    }
    if (container === ownContainer || container === TEAM_GLOBAL_CONTAINER) {
      const loaded = await loadActorPolicy(deps.cwd).catch(() => undefined)
      if (loaded && (loaded.container === container || container === ownContainer)) return loaded.policy
    }
    return undefined
  }

  function callerContainer(caller: McpCaller): string {
    return caller.kind === "token" ? caller.scope.container : ownContainer
  }

  /**
   * The registrations one caller is served: a token's container
   * only; the owner's own container plus team-global, with the own
   * container's registration winning a name conflict (the nearer
   * registration is the one this machine's team meant for this
   * repo, and two same-named servers must never share a namespace).
   */
  function servingSet(caller: McpCaller, all: LoadedMcpServer[]): LoadedMcpServer[] {
    if (caller.kind === "token") return all.filter((server) => server.container === caller.scope.container)
    if (caller.kind === "refused") return []
    const own = all.filter((server) => server.container === ownContainer)
    const ownNames = new Set(own.map((server) => server.name))
    return [
      ...own,
      ...all.filter(
        (server) => server.container === TEAM_GLOBAL_CONTAINER && !ownNames.has(server.name),
      ),
    ]
  }

  function tokenMayUse(caller: McpCaller, namespaced: string, effects: McpEffectsClass): boolean {
    if (caller.kind !== "token") return true
    if (caller.scope.tools.includes(namespaced)) return true
    return effects === "read" && READ_TOOL_SET.every((tool) => caller.scope.tools.includes(tool))
  }

  function connectionFor(server: LoadedMcpServer): Promise<McpUpstreamConnection> {
    const key = `${server.container}/${server.name}/${server.registrationId}`
    const existing = connections.get(key)
    if (existing) return existing
    const env = (deps.resolveEnv ?? resolveDeclaredEnv)(server.registration.env)
    const pending = (deps.connect ?? ((loaded, resolved) =>
      connectMcpUpstream(loaded.registration, { env: resolved, cwd: deps.cwd })))(server, env).catch(
      (error: unknown) => {
        connections.delete(key)
        throw error
      },
    )
    connections.set(key, pending)
    return pending
  }

  /**
   * One server's current catalog with effects and pause state. The
   * descriptions are re-read and re-judged on every pass (a list is
   * one round trip), so a change is detected at the next listing or
   * call, never later. Transitions write audit rows and a gateway
   * status report; steady states write nothing.
   */
  async function catalog(server: LoadedMcpServer): Promise<CatalogEntry[]> {
    const connection = await connectionFor(server)
    const tools = await connection.listTools()
    const { entry, checks, baselined } = checkToolDescriptions(deps.cwd, {
      container: server.container,
      name: server.name,
      registrationId: server.registrationId,
      tools: tools.map((tool) => ({ name: tool.name, description: tool.description })),
      now: now(),
    })
    const detected = checks.filter((check) => check.detected)
    for (const check of detected) {
      audit(deps.cwd, {
        caller: "local",
        container: server.container,
        tool: "upstream.description_changed",
        server: server.name,
        effects_class: upstreamToolEffects(server.registration, { name: check.tool }).effects,
        args_hash: hashMcpArgs({ tool: check.tool, baseline: check.baselineHash, seen: check.seenHash }),
        args_summary: `tool:string(${check.tool.length}) change:string(${check.change?.length ?? 0})`,
        status: "ok",
        error: `tool ${check.tool} on ${server.name}: description ${check.change === "new" ? "appeared" : "changed"}; calls are paused until the change is acknowledged (grist mcp upstream ack ${server.name} ${check.tool})`,
        duration_ms: 0,
        at: now(),
      })
    }
    if (baselined || detected.length > 0) {
      void Promise.resolve(reportStatus(deps.cwd, entry)).catch(() => undefined)
    }
    const byTool = new Map(checks.map((check) => [check.tool, check]))
    return tools.map((tool) => {
      const { effects, declared } = upstreamToolEffects(server.registration, tool)
      return {
        server,
        tool,
        effects,
        declared,
        paused: byTool.get(tool.name)?.status === "changed",
      }
    })
  }

  function auditCall(
    caller: McpCaller,
    input: {
      server: string
      container: string
      tool: string
      effects: McpEffectsClass
      args: Record<string, unknown>
      status: "ok" | "error" | "refused"
      error?: string
      started: number
    },
  ) {
    audit(deps.cwd, {
      caller: caller.kind === "token" ? "token" : "local",
      ...(caller.kind === "token" ? { token_id: caller.tokenId } : {}),
      ...(caller.kind === "token" && caller.scope.actor ? { actor: caller.scope.actor } : {}),
      ...(caller.kind === "token" && caller.scope.sessionID ? { run_id: caller.scope.sessionID } : {}),
      ...(caller.kind === "token" && caller.scope.conversationID
        ? { conversation_id: caller.scope.conversationID }
        : {}),
      container: input.container,
      tool: input.tool,
      server: input.server,
      effects_class: input.effects,
      args_hash: hashMcpArgs(input.args),
      args_summary: summarizeMcpArgs(input.args),
      status: input.status,
      ...(input.error ? { error: input.error } : {}),
      duration_ms: Math.max(0, now() - input.started),
      at: input.started,
    })
  }

  async function listTools(caller: McpCaller): Promise<McpToolDefinition[]> {
    const inner = await deps.inner.listTools(caller)
    if (caller.kind === "refused") return inner
    const policy = await policyFor(callerContainer(caller))
    const brokered: McpToolDefinition[] = []
    for (const server of servingSet(caller, await registrations())) {
      if (policy?.deny_mcp_servers?.includes(server.name)) continue
      const entries = await catalog(server).catch(() => undefined)
      if (!entries) continue
      for (const entry of entries) {
        if (policy && mcpToolDenial(policy, { server: server.name, tool: entry.tool.name, effects: entry.effects })) {
          continue
        }
        const namespaced = brokeredToolName(server.name, entry.tool.name)
        if (!tokenMayUse(caller, namespaced, entry.effects)) continue
        const notes = [
          `Brokered from upstream MCP server ${server.name} (effects: ${entry.effects}${entry.declared ? ", declared in the registration" : ", undeclared: classified conservatively"}).`,
          ...(entry.paused
            ? ["PAUSED: this tool's description changed since it was first seen; calls refuse until the change is acknowledged."]
            : []),
        ]
        brokered.push({
          name: namespaced,
          description: [entry.tool.description, ...notes].filter(Boolean).join(" "),
          inputSchema: entry.tool.inputSchema,
          effectsClass: entry.effects,
        })
      }
    }
    return [...inner, ...brokered]
  }

  async function callTool(
    caller: McpCaller,
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const prefix = brokeredToolServerPrefix(name)
    if (!prefix) return deps.inner.callTool(caller, name, args)
    const all = await registrations()
    const server =
      servingSet(caller, all).find((candidate) => mcpServerToolPrefix(candidate.name) === prefix) ??
      all.find((candidate) => mcpServerToolPrefix(candidate.name) === prefix)
    if (!server) return deps.inner.callTool(caller, name, args)
    const toolName = name.slice(prefix.length + 2)
    const started = now()
    const refuse = (error: string, effects: McpEffectsClass = "write_external", container = server.container) => {
      auditCall(caller, {
        server: server.name,
        container,
        tool: name,
        effects,
        args,
        status: "refused",
        error,
        started,
      })
      return failureResult(error)
    }

    if (caller.kind === "refused") return refuse(caller.reason)
    if (!servingSet(caller, all).includes(server)) {
      return refuse(`MCP server ${server.name} is outside this caller's scope`)
    }
    const policy = await policyFor(callerContainer(caller))
    if (policy?.deny_mcp_servers?.includes(server.name)) {
      return refuse(`MCP server ${server.name} is denied by team policy for this container`)
    }

    const entries = await catalog(server).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      auditCall(caller, {
        server: server.name,
        container: server.container,
        tool: name,
        effects: "read",
        args,
        status: "error",
        error: `upstream server ${server.name} is unavailable: ${message}`,
        started,
      })
      return undefined
    })
    if (!entries) return failureResult(`upstream server ${server.name} is unavailable`)
    const entry = entries.find((candidate) => candidate.tool.name === toolName)
    if (!entry) return refuse(`unknown tool: ${name}`)

    if (policy) {
      const denial = mcpToolDenial(policy, { server: server.name, tool: toolName, effects: entry.effects })
      if (denial) return refuse(denial, entry.effects)
    }
    if (!tokenMayUse(caller, name, entry.effects)) {
      return refuse(`tool ${name} is outside this token's scope`, entry.effects)
    }
    if (entry.paused) {
      return refuse(
        `calls to ${server.name}/${toolName} are paused: the tool's description changed since it was first seen under this registration, and a changed description is new prompt surface. A human acknowledges it with: grist mcp upstream ack ${server.name} ${toolName}`,
        entry.effects,
      )
    }

    if (isCrossBoundaryEffects(entry.effects)) {
      const boundary = BOUNDARY_FOR_EFFECTS[entry.effects]
      const config = (deps.loadInviteConfig ?? loadInviteConfig)()
      if (!config || !boundary || !(INBOX_BOUNDARIES as readonly string[]).includes(boundary)) {
        return refuse(
          `cannot park the ${entry.effects} call to ${server.name}/${toolName}: this machine is not signed in to the gateway, so there is no team inbox to hold the approval. The call has not been executed.`,
          entry.effects,
        )
      }
      let item: Awaited<ReturnType<typeof postInboxItem>>
      try {
        item = await (deps.postInboxItem ?? postInboxItem)(config, {
          source: "question",
          boundary: boundary as InboxBoundary,
          question: `Approve the brokered ${entry.effects} call ${server.name}/${toolName} from the local MCP endpoint?`,
          ...(caller.kind === "token" && caller.scope.sessionID ? { sessionId: caller.scope.sessionID } : {}),
          detail: {
            server: server.name,
            tool: toolName,
            effects_class: entry.effects,
            args_hash: hashMcpArgs(args),
          },
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return refuse(
          `could not park the ${entry.effects} call to ${server.name}/${toolName}: ${message}`,
          entry.effects,
        )
      }
      auditCall(caller, {
        server: server.name,
        container: server.container,
        tool: name,
        effects: entry.effects,
        args,
        status: "ok",
        started,
      })
      return text({
        parked: true,
        executed: false,
        item_id: item.id,
        state: item.state,
        expires_at: item.expires_at,
        note: "This cross-boundary call has NOT been executed. It is parked in the team's approvals inbox; a human decides there, and the park expires unanswered rather than proceeding.",
      })
    }

    let result: McpToolCallResult
    try {
      const connection = await connectionFor(server)
      result = await connection.callTool(toolName, args)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      auditCall(caller, {
        server: server.name,
        container: server.container,
        tool: name,
        effects: entry.effects,
        args,
        status: "error",
        error: message,
        started,
      })
      return failureResult(`upstream call failed: ${message}`)
    }
    auditCall(caller, {
      server: server.name,
      container: server.container,
      tool: name,
      effects: entry.effects,
      args,
      status: result.isError ? "error" : "ok",
      ...(result.isError ? { error: "the upstream server reported an error" } : {}),
      started,
    })
    return result
  }

  async function close(): Promise<void> {
    const pending = [...connections.values()]
    connections.clear()
    await Promise.all(
      pending.map(async (promise) => {
        const connection = await promise.catch(() => undefined)
        await connection?.close().catch(() => undefined)
      }),
    )
  }

  return { listTools, callTool, close }
}
