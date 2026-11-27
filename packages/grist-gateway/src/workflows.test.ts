import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { createGateway } from "./http.js"
import { runWorkflowScheduleSweep } from "./policy.js"
import { openGatewayStore } from "./store.js"
import {
  parseWorkflowDefinition,
  renderWorkflowTemplate,
  workflowScheduleDue,
} from "./workflows.js"

type Store = ReturnType<typeof openGatewayStore>
type Gateway = ReturnType<typeof createGateway>
type Account = { uid: string; userId: string; code: string }

function makeAccount(store: Store, uid: string): Account {
  const invite = store.createInvite()
  const bound = store.bindAccount({ uid, email: `${uid}@example.com`, inviteCode: invite.code })
  if (!bound.ok) throw new Error(`bind failed for ${uid}`)
  const userId = bound.account.user_id
  if (!userId) throw new Error(`no user_id assigned for ${uid}`)
  return { uid, userId, code: invite.code }
}

function makeTeam(store: Store, owner: Account, members: Account[], name = "Core"): string {
  const created = store.createTeam({ ownerUid: owner.uid, name })
  if (!created.ok) throw new Error("team create failed")
  for (const member of members) {
    const added = store.addTeamMember({
      teamId: created.team.id,
      actorUid: owner.uid,
      targetUserId: member.userId,
    })
    if (!added.ok) throw new Error("member add failed")
  }
  return created.team.id
}

type CallResult = { status: number; json: Record<string, unknown> }

async function post(
  gw: Gateway,
  path: string,
  code: string | undefined,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<CallResult> {
  const response = await gw.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(code ? { "X-Grist-Invite": code } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

const CEILING = { max_runs_per_day: 20, max_spend_per_day_usd: 25, max_spend_per_run_usd: 5 }
const ENVELOPE = { max_runs_per_day: 5, max_spend_per_day_usd: 10, max_spend_per_run_usd: 2 }

function listenerDefinition(): Record<string, unknown> {
  return {
    version: 1,
    trigger: { source: "github", event: "ci_failure" },
    filter: { repo: "acme/widgets", workflow: "CI", branch: "main" },
    target: { environment: "sandbox", prompt_template: "Investigate the failing CI run." },
    envelope: { max_runs_per_day: 10, max_spend_per_day_usd: 10, max_spend_per_run_usd: 2 },
    enabled: true,
  }
}

function workflowDefinition(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    version: 1,
    trigger: { listener: "ci-failure" },
    steps: [
      { notify: { template: "CI failed in {{repo}} on {{branch}}." } },
      {
        run: {
          agent: "fixer",
          prompt_template: "Fix the failing CI in {{repo}}.",
          environment: "sandbox",
          envelope: ENVELOPE,
        },
      },
      { notify: { template: "Fix run {{outcome}} (spend ${{spend_usd}}).", when: "outcome" } },
    ],
    enabled: true,
    ...overrides,
  }
}

function object(
  kind: string,
  name: string,
  body: unknown,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: `${kind === "workflow" ? "wf" : "lis"}_${name}`,
    kind,
    container: "acme/widgets",
    name,
    body: typeof body === "string" ? body : JSON.stringify(body),
    metadata: {},
    ...overrides,
  }
}

async function pushObjects(
  gw: Gateway,
  code: string | undefined,
  objects: Record<string, unknown>[],
  headers?: Record<string, string>,
): Promise<CallResult> {
  return post(gw, "/v1/team-objects/push", code, { objects }, headers)
}

function pushResults(res: CallResult): { id: string | null; result: string; reason?: string }[] {
  return res.json.results as { id: string | null; result: string; reason?: string }[]
}

function sign(secret: string, raw: string): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`
}

function githubFailurePayload(): Record<string, unknown> {
  return {
    action: "completed",
    workflow_run: {
      name: "CI",
      head_branch: "main",
      conclusion: "failure",
      status: "completed",
      html_url: "https://github.com/acme/widgets/actions/runs/42",
      head_sha: "abc123",
    },
    repository: { full_name: "acme/widgets" },
  }
}

async function deliver(
  gw: Gateway,
  teamId: string,
  secret: string,
  deliveryId: string,
): Promise<CallResult> {
  const raw = JSON.stringify(githubFailurePayload())
  const response = await gw.fetch(
    new Request(`http://localhost/v1/webhooks/github/${teamId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Delivery": deliveryId,
        "X-GitHub-Event": "workflow_run",
        "X-Hub-Signature-256": sign(secret, raw),
      },
      body: raw,
    }),
  )
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

async function queue(gw: Gateway, code: string): Promise<Record<string, unknown>[]> {
  const res = await post(gw, "/v1/listeners/requests/list", code, {})
  expect(res.status).toBe(200)
  return res.json.requests as Record<string, unknown>[]
}

function workflowAudit(store: Store, teamId: string) {
  return store.teamMemoryAudit(teamId).filter((row) => row.kind === "workflow")
}

function notifications(store: Store, uid: string, type: string) {
  return store
    .listNotifications(uid, 100)
    .filter((note) => note.type === type)
    .map((note) => JSON.parse(note.payload) as Record<string, unknown>)
}

/** A team with ceiling + webhook intake, an enabled CI listener and
 * the triage workflow bound to it, both authored by the owner. */
async function firingSetup() {
  const store = openGatewayStore()
  const gw = createGateway({ store })
  const owner = makeAccount(store, "uid_owner")
  const member = makeAccount(store, "uid_member")
  const teamId = makeTeam(store, owner, [member])
  store.setListenerCeiling(teamId, CEILING)
  const secret = store.ensureTeamWebhookSecret(teamId).secret
  const pushed = await pushObjects(gw, owner.code, [
    object("listener", "ci-failure", listenerDefinition()),
    object("workflow", "ci-triage", workflowDefinition()),
  ])
  expect(pushResults(pushed)).toEqual([
    { id: "lis_ci-failure", result: "stored" },
    { id: "wf_ci-triage", result: "stored" },
  ])
  return { store, gw, owner, member, teamId, secret }
}

describe("workflow definition parsing", () => {
  test("parses the full shape; enabled defaults off", () => {
    const parsed = parseWorkflowDefinition(JSON.stringify(workflowDefinition()))
    expect(parsed?.trigger).toEqual({ listener: "ci-failure" })
    expect(parsed?.steps).toHaveLength(3)
    expect(parsed?.enabled).toBe(true)
    const disabled = parseWorkflowDefinition(
      JSON.stringify(workflowDefinition({ enabled: undefined })),
    )
    expect(disabled?.enabled).toBe(false)
  })

  test("schedule triggers reuse the automation shapes", () => {
    const interval = parseWorkflowDefinition(
      JSON.stringify(
        workflowDefinition({ trigger: { schedule: { kind: "interval", everyMinutes: 30 } } }),
      ),
    )
    expect(interval?.trigger).toEqual({ schedule: { kind: "interval", everyMinutes: 30 } })
    const weekly = parseWorkflowDefinition(
      JSON.stringify(
        workflowDefinition({
          trigger: { schedule: { kind: "weekly", weekday: 5, at: "09:30" } },
        }),
      ),
    )
    expect(weekly?.trigger).toEqual({ schedule: { kind: "weekly", weekday: 5, at: "09:30" } })
  })

  test("rejects control flow smuggled in as unknown keys, at every level", () => {
    const cases: Record<string, unknown>[] = [
      // A step that is not exactly one of the two kinds.
      workflowDefinition({ steps: [{ shell: { command: "ls" } }] }),
      workflowDefinition({ steps: [{ notify: { template: "x" }, run: { envelope: ENVELOPE } }] }),
      // Branching / looping keys, top level and inside steps.
      workflowDefinition({ parallel: [] }),
      workflowDefinition({ steps: [{ notify: { template: "x", loop: 3 } }] }),
      workflowDefinition({ steps: [{ run: { envelope: ENVELOPE, foreach: "files" } }] }),
      workflowDefinition({ steps: [{ if: "outcome == 'failed'", notify: { template: "x" } }] }),
      workflowDefinition({ trigger: { listener: "ci-failure", cron: "* * * * *" } }),
    ]
    for (const candidate of cases) {
      expect(parseWorkflowDefinition(JSON.stringify(candidate))).toBeUndefined()
    }
  })

  test("rejects bad schedules, missing envelopes and misplaced outcome steps", () => {
    const cases: Record<string, unknown>[] = [
      workflowDefinition({ trigger: { schedule: { kind: "daily", at: "9am" } } }),
      workflowDefinition({ trigger: { schedule: { kind: "weekly", weekday: 7, at: "09:00" } } }),
      workflowDefinition({ trigger: { schedule: { kind: "interval", everyMinutes: 0 } } }),
      workflowDefinition({ trigger: { listener: "ci-failure", schedule: { kind: "daily", at: "09:00" } } }),
      workflowDefinition({ steps: [{ run: { prompt_template: "x" } }] }),
      workflowDefinition({ steps: [{ notify: { template: "done {{outcome}}", when: "outcome" } }] }),
      workflowDefinition({ steps: [{ notify: { template: "x", when: "always" } }] }),
      workflowDefinition({ steps: [] }),
      workflowDefinition({ version: 2 }),
    ]
    for (const candidate of cases) {
      expect(parseWorkflowDefinition(JSON.stringify(candidate))).toBeUndefined()
    }
    expect(parseWorkflowDefinition("not json")).toBeUndefined()
  })

  test("templates render facts; unknown placeholders survive", () => {
    expect(
      renderWorkflowTemplate("CI in {{repo}} took {{n}}s ({{missing}})", {
        repo: "acme/widgets",
        n: 42,
      }),
    ).toBe("CI in acme/widgets took 42s ({{missing}})")
  })

  test("the due rule mirrors the automations module", () => {
    const t0 = new Date(2026, 10, 27, 10, 0, 0).getTime()
    // Never fired is due immediately, whatever the schedule.
    expect(workflowScheduleDue({ kind: "interval", everyMinutes: 60 }, undefined, t0)).toBe(true)
    expect(workflowScheduleDue({ kind: "daily", at: "09:00" }, undefined, t0)).toBe(true)
    // Interval: due once the interval has elapsed.
    expect(workflowScheduleDue({ kind: "interval", everyMinutes: 60 }, t0, t0 + 30 * 60_000)).toBe(false)
    expect(workflowScheduleDue({ kind: "interval", everyMinutes: 60 }, t0, t0 + 61 * 60_000)).toBe(true)
    // Daily 09:00 local: at 10:00 it is due unless it already fired today.
    expect(workflowScheduleDue({ kind: "daily", at: "09:00" }, t0 - 24 * 3_600_000, t0)).toBe(true)
    expect(workflowScheduleDue({ kind: "daily", at: "09:00" }, t0 - 30 * 60_000, t0)).toBe(false)
    // Daily 11:00 has not come round yet at 10:00.
    expect(workflowScheduleDue({ kind: "daily", at: "11:00" }, t0 - 24 * 3_600_000, t0)).toBe(false)
    // Weekly: 2026-11-27 is a Friday (weekday 5).
    expect(new Date(t0).getDay()).toBe(5)
    expect(
      workflowScheduleDue({ kind: "weekly", weekday: 5, at: "09:00" }, t0 - 7 * 24 * 3_600_000, t0),
    ).toBe(true)
    expect(
      workflowScheduleDue({ kind: "weekly", weekday: 5, at: "09:00" }, t0 - 30 * 60_000, t0),
    ).toBe(false)
    expect(
      workflowScheduleDue({ kind: "weekly", weekday: 4, at: "09:00" }, t0 - 30 * 60_000, t0),
    ).toBe(false)
  })
})

describe("workflow admission (push path)", () => {
  test("a valid workflow is stored and listed under its kind", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    const teamId = makeTeam(store, owner, [])
    store.setListenerCeiling(teamId, CEILING)
    const pushed = await pushObjects(gw, owner.code, [
      object("workflow", "ci-triage", workflowDefinition()),
    ])
    expect(pushResults(pushed)).toEqual([{ id: "wf_ci-triage", result: "stored" }])
    const list = await post(gw, "/v1/team-objects/list", owner.code, { kind: "workflow" })
    expect(list.status).toBe(200)
    const objects = list.json.objects as Record<string, unknown>[]
    expect(objects.map((row) => row.name)).toEqual(["ci-triage"])
    expect((list.json.counts as { byKind: Record<string, number> }).byKind.workflow).toBe(1)
  })

  test("schema failures and control-flow smuggling reject as invalid_schema", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    const teamId = makeTeam(store, owner, [])
    store.setListenerCeiling(teamId, CEILING)
    const bad = await pushObjects(gw, owner.code, [
      object("workflow", "bad-json", "{nope"),
      object("workflow", "bad-step", workflowDefinition({ steps: [{ shell: { command: "ls" } }] })),
      object(
        "workflow",
        "smuggled",
        workflowDefinition({ steps: [{ notify: { template: "x", if: "failed" } }] }),
      ),
      object("workflow", "no-envelope", workflowDefinition({ steps: [{ run: {} }] })),
    ])
    expect(pushResults(bad)).toEqual([
      { id: "wf_bad-json", result: "rejected", reason: "invalid_schema" },
      { id: "wf_bad-step", result: "rejected", reason: "invalid_schema" },
      { id: "wf_smuggled", result: "rejected", reason: "invalid_schema" },
      { id: "wf_no-envelope", result: "rejected", reason: "invalid_schema" },
    ])
  })

  test("a secret in a template rejects as secret_detected", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    makeTeam(store, owner, [])
    const secret = `sk-${"a1".repeat(20)}`
    const pushed = await pushObjects(gw, owner.code, [
      object(
        "workflow",
        "leaky",
        workflowDefinition({ steps: [{ notify: { template: `key is ${secret}` } }] }),
      ),
    ])
    expect(pushResults(pushed)).toEqual([
      { id: "wf_leaky", result: "rejected", reason: "secret_detected" },
    ])
  })

  test("envelope policy mirrors the listener's: ceiling fit, ceiling to enable spending, human to enable", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    const teamId = makeTeam(store, owner, [])
    store.setListenerCeiling(teamId, CEILING)

    // A run step whose envelope exceeds the team ceiling.
    const over = await pushObjects(gw, owner.code, [
      object(
        "workflow",
        "over",
        workflowDefinition({
          steps: [
            {
              run: {
                envelope: { max_runs_per_day: 5, max_spend_per_day_usd: 100, max_spend_per_run_usd: 99 },
              },
            },
          ],
        }),
      ),
    ])
    expect(pushResults(over)).toEqual([
      { id: "wf_over", result: "rejected", reason: "envelope_exceeds_ceiling" },
    ])

    // Enabling with a delegated API key is refused; the same push
    // with the account holder's invite stores.
    const minted = store.createApiKey({ inviteCode: owner.code, name: "agent" })
    if (!minted) throw new Error("api key mint failed")
    const viaKey = await pushObjects(gw, undefined, [object("workflow", "ci-triage", workflowDefinition())], {
      "X-Grist-Api-Key": minted.secret,
    })
    expect(pushResults(viaKey)).toEqual([
      { id: "wf_ci-triage", result: "rejected", reason: "enabling_requires_account_auth" },
    ])
    const viaInvite = await pushObjects(gw, owner.code, [
      object("workflow", "ci-triage", workflowDefinition()),
    ])
    expect(pushResults(viaInvite)).toEqual([{ id: "wf_ci-triage", result: "stored" }])
  })

  test("enabling a spending workflow requires a team ceiling; a notify-only one does not", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    makeTeam(store, owner, [])
    // No ceiling set on this team.
    const spending = await pushObjects(gw, owner.code, [
      object("workflow", "ci-triage", workflowDefinition()),
    ])
    expect(pushResults(spending)).toEqual([
      { id: "wf_ci-triage", result: "rejected", reason: "ceiling_required" },
    ])
    const notifyOnly = await pushObjects(gw, owner.code, [
      object(
        "workflow",
        "announce",
        workflowDefinition({ steps: [{ notify: { template: "CI broke." } }] }),
      ),
    ])
    expect(pushResults(notifyOnly)).toEqual([{ id: "wf_announce", result: "stored" }])
  })
})

describe("workflow firing (listener trigger)", () => {
  test("notify → run → outcome-notify executes across two members, audited on the exact version", async () => {
    const { store, gw, owner, member, teamId, secret } = await firingSetup()
    const delivered = await deliver(gw, teamId, secret, "d-wf-1")
    expect(delivered.status).toBe(200)
    expect(delivered.json.queued).toBe(1)
    expect(delivered.json.workflows_fired).toBe(1)

    // The first notify step already executed, rendered with the
    // event's facts, addressed to the workflow's creator.
    const notes = notifications(store, owner.uid, "workflow_notify")
    expect(notes).toHaveLength(1)
    expect(notes[0]?.message).toBe("CI failed in acme/widgets on main.")

    // The execution pins the exact workflow version that fired and
    // waits on its run step's request.
    const executions = store.listWorkflowExecutions(teamId)
    expect(executions).toHaveLength(1)
    const execution = executions[0]
    if (!execution) throw new Error("execution missing")
    expect(execution.workflow_id).toBe("wf_ci-triage")
    expect(execution.state).toBe("running")
    expect(execution.trigger_kind).toBe("listener")

    // The run step reached the runner queue as a workflow request
    // the stock runner can claim (repo fact present for scoping).
    const requests = await queue(gw, member.code)
    const workflowRequest = requests.find((row) => row.source === "workflow")
    if (!workflowRequest) throw new Error("workflow request missing")
    expect(workflowRequest.workflow_id).toBe("wf_ci-triage")
    expect(workflowRequest.workflow_execution_id).toBe(execution.id)
    expect((workflowRequest.event as Record<string, unknown>).repo).toBe("acme/widgets")
    expect((workflowRequest.target as Record<string, unknown>).agent).toBe("fixer")
    expect(execution.request_id).toBe(String(workflowRequest.id))

    // Member B's runner claims and completes it — the workflow
    // executes on a different member's runner than its author.
    const claimed = await post(gw, "/v1/listeners/requests/claim", member.code, {
      request_id: workflowRequest.id,
    })
    expect(claimed.json.claimed).toBe(true)
    const completed = await post(gw, "/v1/listeners/requests/complete", member.code, {
      request_id: workflowRequest.id,
      spend_usd: 0.25,
      outcome: "succeeded",
      session_id: "ses_fix_1",
    })
    expect(completed.json.completed).toBe(true)

    // The outcome notify rendered with the run's facts, and the
    // execution completed.
    const after = notifications(store, owner.uid, "workflow_notify")
    expect(after).toHaveLength(2)
    expect(after.map((note) => note.message)).toContain("Fix run succeeded (spend $0.25).")
    const finished = store.getWorkflowExecution(teamId, execution.id)
    expect(finished?.state).toBe("completed")

    // The audit trail records the exact workflow version that fired
    // and the execution's lifecycle, under the workflow kind.
    const audit = workflowAudit(store, teamId)
    expect(audit.find((row) => row.action === "fired")?.entry_id).toBe("wf_ci-triage")
    expect(audit.filter((row) => row.action === "notified")).toHaveLength(2)
    expect(audit.find((row) => row.action === "queued")?.entry_id).toBe(String(workflowRequest.id))
    expect(audit.find((row) => row.action === "claimed")?.entry_id).toBe(String(workflowRequest.id))
    expect(
      audit.find((row) => row.action === "completed" && row.entry_id === String(workflowRequest.id)),
    ).toBeDefined()
    expect(audit.find((row) => row.action === "completed" && row.entry_id === execution.id)).toBeDefined()
  })

  test("a notify-only workflow completes in place, queueing nothing of its own", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    const teamId = makeTeam(store, owner, [])
    store.setListenerCeiling(teamId, CEILING)
    const secret = store.ensureTeamWebhookSecret(teamId).secret
    await pushObjects(gw, owner.code, [
      object("listener", "ci-failure", listenerDefinition()),
      object(
        "workflow",
        "announce",
        workflowDefinition({ steps: [{ notify: { template: "CI broke in {{repo}}." } }] }),
      ),
    ])
    const delivered = await deliver(gw, teamId, secret, "d-wf-notify")
    expect(delivered.json.workflows_fired).toBe(1)
    const executions = store.listWorkflowExecutions(teamId)
    expect(executions).toHaveLength(1)
    expect(executions[0]?.state).toBe("completed")
    expect(notifications(store, owner.uid, "workflow_notify")[0]?.message).toBe(
      "CI broke in acme/widgets.",
    )
    const requests = await queue(gw, owner.code)
    expect(requests.filter((row) => row.source === "workflow")).toHaveLength(0)
  })

  test("the kill switch lands at claim time: a disabling version refuses the queued step", async () => {
    const { store, gw, owner, member, teamId, secret } = await firingSetup()
    await deliver(gw, teamId, secret, "d-wf-kill")
    const requests = await queue(gw, member.code)
    const workflowRequest = requests.find((row) => row.source === "workflow")
    if (!workflowRequest) throw new Error("workflow request missing")

    const disabled = await pushObjects(gw, owner.code, [
      object("workflow", "ci-triage-v2", workflowDefinition({ enabled: false }), {
        id: "wf_ci-triage_2",
        name: "ci-triage",
        supersedes: "wf_ci-triage",
      }),
    ])
    expect(pushResults(disabled)).toEqual([{ id: "wf_ci-triage_2", result: "stored" }])

    const claimed = await post(gw, "/v1/listeners/requests/claim", member.code, {
      request_id: workflowRequest.id,
    })
    expect(claimed.json.claimed).toBe(false)
    expect(claimed.json.refused).toBe(true)
    expect(claimed.json.reason).toBe("listener_disabled")
    const executions = store.listWorkflowExecutions(teamId)
    expect(executions[0]?.state).toBe("failed")
  })

  test("a workflow whose author left the team refuses at claim time", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    const member = makeAccount(store, "uid_member")
    const teamId = makeTeam(store, owner, [member])
    store.setListenerCeiling(teamId, CEILING)
    const secret = store.ensureTeamWebhookSecret(teamId).secret
    await pushObjects(gw, owner.code, [object("listener", "ci-failure", listenerDefinition())])
    // The workflow is the member's own publish (account-auth invite).
    const pushed = await pushObjects(gw, member.code, [
      object("workflow", "ci-triage", workflowDefinition()),
    ])
    expect(pushResults(pushed)).toEqual([{ id: "wf_ci-triage", result: "stored" }])
    await deliver(gw, teamId, secret, "d-wf-left")
    const requests = await queue(gw, owner.code)
    const workflowRequest = requests.find((row) => row.source === "workflow")
    if (!workflowRequest) throw new Error("workflow request missing")

    const removed = store.removeTeamMember({ teamId, actorUid: owner.uid, targetUid: member.uid })
    expect(removed.ok).toBe(true)
    const claimed = await post(gw, "/v1/listeners/requests/claim", owner.code, {
      request_id: workflowRequest.id,
    })
    expect(claimed.json.refused).toBe(true)
    expect(claimed.json.reason).toBe("creator_not_member")
    expect(store.listWorkflowExecutions(teamId)[0]?.state).toBe("failed")
  })

  test("an envelope breach parks the step; a human denial fails the execution", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    const member = makeAccount(store, "uid_member")
    const teamId = makeTeam(store, owner, [member])
    store.setListenerCeiling(teamId, CEILING)
    const secret = store.ensureTeamWebhookSecret(teamId).secret
    const tight = workflowDefinition({
      steps: [
        {
          run: {
            prompt_template: "Fix it.",
            envelope: { max_runs_per_day: 1, max_spend_per_day_usd: 10, max_spend_per_run_usd: 2 },
          },
        },
      ],
    })
    await pushObjects(gw, owner.code, [
      object("listener", "ci-failure", listenerDefinition()),
      object("workflow", "ci-triage", tight),
    ])
    await deliver(gw, teamId, secret, "d-wf-park-1")
    await deliver(gw, teamId, secret, "d-wf-park-2")
    const requests = await queue(gw, member.code)
    const workflowRequests = requests.filter((row) => row.source === "workflow")
    expect(workflowRequests).toHaveLength(2)
    const [firstId, secondId] = workflowRequests.map((row) => row.id)
    if (!firstId || !secondId) throw new Error("workflow requests missing")

    const claimed = await post(gw, "/v1/listeners/requests/claim", member.code, {
      request_id: firstId,
    })
    expect(claimed.json.claimed).toBe(true)
    // The second claim would breach max_runs_per_day=1 — it parks
    // for a human instead of refusing outright (D6 Option 2).
    const parkedClaim = await post(gw, "/v1/listeners/requests/claim", member.code, {
      request_id: secondId,
    })
    expect(parkedClaim.json.parked).toBe(true)
    expect(parkedClaim.json.reason).toBe("max_runs_per_day")
    const items = store.listInboxItems(teamId, { state: "pending" })
    expect(items).toHaveLength(1)
    const item = items[0]
    if (!item) throw new Error("inbox item missing")
    expect(JSON.parse(item.detail ?? "{}")).toMatchObject({ workflow_id: "wf_ci-triage" })

    const executionsBefore = store.listWorkflowExecutions(teamId)
    const parkedExecution = executionsBefore.find((row) => row.request_id === secondId)
    if (!parkedExecution) throw new Error("parked execution missing")
    expect(parkedExecution.state).toBe("running")

    const decided = await post(gw, "/v1/inbox/decide", owner.code, {
      item_id: item.id,
      decision: "deny",
    })
    expect(decided.json.decided).toBe(true)
    expect(store.getListenerRunRequest(teamId, String(secondId))?.state).toBe("refused")
    expect(store.getWorkflowExecution(teamId, parkedExecution.id)?.state).toBe("failed")
  })
})

describe("workflow firing (schedule trigger)", () => {
  test("an interval workflow fires on the sweep, once per interval", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    const teamId = makeTeam(store, owner, [])
    const pushed = await pushObjects(gw, owner.code, [
      object(
        "workflow",
        "digest",
        workflowDefinition({
          trigger: { schedule: { kind: "interval", everyMinutes: 60 } },
          steps: [{ notify: { template: "Hourly digest for {{workflow}}." } }],
        }),
        { id: "wf_digest", container: "acme/widgets" },
      ),
    ])
    expect(pushResults(pushed)).toEqual([{ id: "wf_digest", result: "stored" }])

    const t0 = new Date(2026, 10, 27, 10, 0, 0).getTime()
    expect(runWorkflowScheduleSweep(store, { now: t0 }).fired).toBe(1)
    expect(notifications(store, owner.uid, "workflow_notify")[0]?.message).toBe(
      "Hourly digest for digest.",
    )
    // Same instant and mid-interval: not due again.
    expect(runWorkflowScheduleSweep(store, { now: t0 }).fired).toBe(0)
    expect(runWorkflowScheduleSweep(store, { now: t0 + 30 * 60_000 }).fired).toBe(0)
    // Past the interval: due again.
    expect(runWorkflowScheduleSweep(store, { now: t0 + 61 * 60_000 }).fired).toBe(1)
    expect(store.listWorkflowExecutions(teamId)).toHaveLength(2)
    expect(
      store.listWorkflowExecutions(teamId).every((row) => row.trigger_kind === "schedule"),
    ).toBe(true)
  })

  test("a disabled schedule workflow never fires", async () => {
    const store = openGatewayStore()
    const gw = createGateway({ store })
    const owner = makeAccount(store, "uid_owner")
    makeTeam(store, owner, [])
    await pushObjects(gw, owner.code, [
      object(
        "workflow",
        "digest",
        workflowDefinition({
          trigger: { schedule: { kind: "interval", everyMinutes: 60 } },
          steps: [{ notify: { template: "digest" } }],
          enabled: false,
        }),
        { id: "wf_digest" },
      ),
    ])
    expect(runWorkflowScheduleSweep(store, { now: Date.now() }).fired).toBe(0)
  })
})
