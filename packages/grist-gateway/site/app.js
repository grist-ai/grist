import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js"
import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js"

const KEY = "grist_invite"
const state = {
  auth: undefined,
  ready: false,
  admin: false,
  uid: "",
  userId: "",
  sessionKnown: false,
}
let sessionTicket = 0
let renderChain = Promise.resolve()
let authGen = 0
// First/last name from the sign-up form, consumed once by afterFirebase().
let pendingSignupNames = null

const views = {
  "/": "view-home",
  "/login": "view-login",
  "/dashboard": "view-dashboard",
  "/dashboard/usage": "view-dashboard",
  "/dashboard/api": "view-dashboard",
  "/dashboard/models": "view-dashboard",
  "/dashboard/provider": "view-dashboard",
  "/dashboard/team": "view-dashboard",
  "/dashboard/inbox": "view-dashboard",
  "/admin": "view-admin",
  "/docs": "view-docs",
  "/docs/quickstart": "view-docs-quickstart",
  "/docs/skills": "view-docs-skills",
  "/docs/release-notes": "view-docs-release-notes",
  "/privacy": "view-privacy",
  "/terms": "view-terms",
  "/acceptable-use": "view-acceptable-use",
  "/cookies": "view-cookies",
}

const titles = {
  "/": "Grist — a complete coding-agent harness",
  "/login": "Sign in — Grist",
  "/dashboard": "Home — Grist",
  "/dashboard/usage": "Usage — Grist",
  "/dashboard/api": "API keys — Grist",
  "/dashboard/models": "Models — Grist",
  "/dashboard/provider": "Provider — Grist",
  "/dashboard/team": "Team — Grist",
  "/dashboard/inbox": "Inbox — Grist",
  "/admin": "Admin — Grist",
  "/docs": "Docs — Grist",
  "/docs/quickstart": "Quickstart — Grist",
  "/docs/skills": "Agent skills — Grist",
  "/docs/release-notes": "Release notes — Grist",
  "/privacy": "Privacy Policy — Grist",
  "/terms": "Terms of Use — Grist",
  "/acceptable-use": "Acceptable Use — Grist",
  "/cookies": "Cookie Policy — Grist",
}

const descriptions = {
  "/": "Grist is an open-source coding-agent harness: it drives the coding agents you already pay for and adds verified memory, graded outcomes, fan-out, and a native code map. Open to everyone.",
  "/login":
    "Sign in to Grist or create an account: your dashboard is ready on the spot, and Rune runs the coding agents you already pay for.",
  "/dashboard":
    "Grist dashboard: your account, the Rune desktop app, your team, and your inbox at a glance. Rune runs the coding agents you already pay for and adds verified memory and graded outcomes.",
  "/dashboard/usage":
    "Grist gateway usage: spend on fallback and enterprise gateway runs, broken down by rung, with your spend cap. Runs Rune makes with your own agents never appear here.",
  "/dashboard/api":
    "Mint Grist API keys so an agent or a script can act for your account on the gateway: fallback runs, usage reads, and the team endpoint.",
  "/dashboard/inbox":
    "Grist inbox: cross-boundary decisions from unattended runs, envelope-breach parks, escalations, and posted questions, waiting on a human.",
  "/dashboard/models":
    "Override any Grist ladder rung for gateway runs with a model id your provider serves. Clearing a field restores the default.",
  "/admin": "Grist admin: mint account codes with preset spend caps for testers and special cases.",
  "/docs":
    "Grist docs: install the CLI, sign in, start in a repo, and understand the gate, specialists, SoL-Pi, and spend.",
  "/docs/quickstart":
    "Grist quickstart: download Rune or install the CLI, sign in, and run your first graded task with the agents you already have.",
  "/docs/skills":
    "Give an AI agent the Grist skill so it can install the CLI on its own VM and bill your account.",
  "/docs/release-notes":
    "Grist release notes: specialist subagents, the effort dial, warm subagent resume, and what changed in plain language.",
  "/privacy": "Grist privacy policy: what we collect, what leaves your machine, and what we refuse to do.",
  "/terms": "Terms of use for Grist: the rules for the coding-agent harness, the gateway, and the open beta.",
  "/acceptable-use":
    "Acceptable use policy for Grist: what you may and may not do with the harness and the gateway.",
  "/cookies": "Cookie policy for Grist: what little we store in your browser and why.",
}

function pathOf() {
  return window.location.pathname.replace(/\/+$/, "") || "/"
}

function device() {
  return new URLSearchParams(window.location.search).get("device") || ""
}

function invite() {
  return localStorage.getItem(KEY) || ""
}

function signedIn() {
  return Boolean(invite()) || state.admin
}

function setLoginCopy(input) {
  document.getElementById("login-kicker").textContent = input.kicker
  document.getElementById("login-title").textContent = input.title
  document.getElementById("login-lede").textContent = input.lede
}

function showAuthStep() {
  document.getElementById("login-methods").hidden = false
  document.getElementById("invite-form").hidden = true
  document.getElementById("firebase-missing").hidden = true
  setLoginCopy({
    kicker: "[ account ]",
    title: "Welcome to Grist",
    lede: "Create an account or sign in to get your API key and start running agents.",
  })
  selectAuthTab("signin")
}

function selectAuthTab(which) {
  const signin = which !== "signup"
  for (const id of ["tab-signin", "tab-signup"]) {
    const tab = document.getElementById(id)
    if (!tab) continue
    const active = (id === "tab-signup") !== signin
    tab.classList.toggle("is-active", active)
    tab.setAttribute("aria-selected", active ? "true" : "false")
  }
  const panelSignin = document.getElementById("panel-signin")
  const panelSignup = document.getElementById("panel-signup")
  if (panelSignin) panelSignin.hidden = !signin
  if (panelSignup) panelSignup.hidden = signin
  const error = document.getElementById("login-error")
  if (error) error.hidden = true
}

/** Split a display name ("Ada Lovelace") into { firstName, lastName }. */
function splitName(displayName) {
  const parts = String(displayName || "").trim().split(/\s+/)
  if (!parts.length || !parts[0]) return { firstName: "", lastName: "" }
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") }
}

document.getElementById("tab-signin")?.addEventListener("click", () => selectAuthTab("signin"))
document.getElementById("tab-signup")?.addEventListener("click", () => selectAuthTab("signup"))

function showInviteOnly() {
  document.getElementById("login-methods").hidden = true
  document.getElementById("invite-form").hidden = false
  document.getElementById("firebase-missing").hidden = false
  setLoginCopy({
    kicker: "[ account code ]",
    title: "Enter your account code",
    lede: "Google sign-in is not configured on this gateway yet. Enter the account code your operator gave you.",
  })
}

async function bootFirebase() {
  try {
    const response = await fetch("/v1/auth/config")
    const config = await response.json()
    if (!config.enabled) {
      showInviteOnly()
      return
    }
    const app = initializeApp({
      apiKey: config.apiKey,
      authDomain: config.authDomain,
      projectId: config.projectId,
      appId: config.appId,
    })
    state.auth = getAuth(app)
    await state.auth.authStateReady()
    state.uid = state.auth.currentUser?.uid ?? ""
    onAuthStateChanged(state.auth, (user) => {
      const uid = user?.uid ?? ""
      const gen = ++authGen
      if (uid === state.uid) return
      if (!uid) {
        void confirmSignedOut(gen)
        return
      }
      state.uid = uid
      state.sessionKnown = false
      if (!state.ready) return
      void render()
    })
  } catch {
    showInviteOnly()
  }
}

async function confirmSignedOut(gen) {
  // Firebase can emit a signed-out tick between the persisted user and the
  // restored one. Leaving /admin on that tick is the flash back to sign-in.
  await new Promise((resolve) => setTimeout(resolve, 400))
  if (gen !== authGen) return
  const uid = state.auth?.currentUser?.uid ?? ""
  if (uid) {
    if (uid === state.uid) return
    state.uid = uid
    state.sessionKnown = false
    if (state.ready) void render()
    return
  }
  state.uid = ""
  state.admin = false
  state.sessionKnown = false
  showAuthStep()
  if (state.ready) void render()
}

async function afterFirebase() {
  const ticket = ++sessionTicket
  const user = state.auth?.currentUser
  if (!user) {
    if (ticket !== sessionTicket) return
    state.admin = false
    state.sessionKnown = true
    showAuthStep()
    return false
  }
  // Names captured by the sign-up form, sent once with the session request so
  // the account is created with them. Cleared after use.
  const names = pendingSignupNames
  pendingSignupNames = null
  const nameBody =
    names && (names.firstName || names.lastName)
      ? { first_name: names.firstName, last_name: names.lastName }
      : {}
  let data
  try {
    const response = await fetch("/v1/auth/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id_token: await user.getIdToken(), ...nameBody }),
    })
    data = await response.json()
  } catch {
    if (ticket !== sessionTicket) return
    return false
  }
  // A newer sign-in already owns the session. Painting from this response
  // is what bounced the admin view off and back on.
  if (ticket !== sessionTicket) return
  if (!data || !data.ok) return false
  state.admin = Boolean(data.admin)
  state.userId = data.user_id ?? ""
  state.sessionKnown = true
  if (data.code) localStorage.setItem(KEY, data.code)
  return true
}

function setAuthNav() {
  const in_ = signedIn()
  for (const node of document.querySelectorAll("[data-auth=in]")) node.hidden = !in_
  for (const node of document.querySelectorAll("[data-auth=out]")) node.hidden = in_
  for (const node of document.querySelectorAll("[data-auth=admin]")) node.hidden = !state.admin
}

function show(id) {
  for (const main of document.querySelectorAll("main")) main.hidden = main.id !== id
  const path = pathOf()
  document.title = titles[path] ?? titles["/"]
  const meta = document.querySelector('meta[name="description"]')
  if (meta) meta.setAttribute("content", descriptions[path] ?? descriptions["/"])
  const canonical = document.querySelector('link[rel="canonical"]')
  if (canonical) canonical.setAttribute("href", `https://grist.lol${path === "/" ? "/" : path}`)
}

function fail(node, message) {
  node.hidden = false
  node.textContent = message
}

async function headers() {
  const out = {}
  const user = state.auth?.currentUser
  if (user) out.Authorization = `Bearer ${await user.getIdToken()}`
  else if (invite()) out["X-Grist-Invite"] = invite()
  // Admin endpoints require the admin token on every call (B4): the
  // dashboard keeps it in session storage, entered once per tab session.
  const adminToken = sessionStorage.getItem("grist-admin-token")
  if (adminToken) out["X-Grist-Admin"] = adminToken
  return out
}

function wireAdminToken() {
  const input = document.getElementById("admin-token")
  if (!input || input.dataset.wired) return
  input.dataset.wired = "1"
  input.value = sessionStorage.getItem("grist-admin-token") ?? ""
  input.addEventListener("input", () => {
    const token = input.value.trim()
    if (token) sessionStorage.setItem("grist-admin-token", token)
    else sessionStorage.removeItem("grist-admin-token")
  })
}

async function finishCliLogin(code) {
  const error = document.getElementById("login-error")
  error.hidden = true
  const response = await fetch("/v1/auth/device/approve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_code: device(), code }),
  })
  const data = await response.json()
  if (!data.ok) {
    show("view-login")
    fail(error, "Couldn’t approve this terminal. Run grist auth login again.")
    return
  }
  localStorage.setItem(KEY, code)
  show("view-cli")
  setAuthNav()
}

function goAuthed() {
  if (device()) {
    void finishCliLogin(invite())
    return
  }
  const next = state.admin ? "/admin" : "/dashboard"
  if (pathOf() !== next) history.replaceState(null, "", next)
  return render()
}

function render() {
  const run = renderChain.then(route)
  renderChain = run.then(
    () => {},
    () => {},
  )
  return run
}

async function route() {
  if (!state.ready) return
  if (state.auth?.currentUser && !state.sessionKnown) {
    const admitted = await afterFirebase()
    if (admitted === undefined) return
  }
  const path = pathOf()
  if (path === "/login" && state.auth?.currentUser && !device() && state.sessionKnown) {
    history.replaceState(null, "", state.admin ? "/admin" : "/dashboard")
    show(state.admin ? "view-admin" : "view-dashboard")
    setAuthNav()
    if (state.admin) {
      wireAdminToken()
      void loadAdmin()
      return
    }
    setDashTab("home")
    void loadDashboard()
    void loadHome()
    return
  }
  if (path === "/admin") {
    if (!state.admin) {
      history.replaceState(null, "", "/login")
      show("view-login")
      setAuthNav()
      return
    }
    show("view-admin")
    setAuthNav()
    wireAdminToken()
    void loadAdmin()
    return
  }
  if (path === "/dashboard" || path === "/dashboard/usage" || path === "/dashboard/api" || path === "/dashboard/models" || path === "/dashboard/provider" || path === "/dashboard/team" || path === "/dashboard/inbox") {
    if (!signedIn()) {
      history.replaceState(null, "", "/login")
      show("view-login")
      setAuthNav()
      return
    }
    show("view-dashboard")
    setDashTab(path === "/dashboard/usage" ? "usage" : path === "/dashboard/api" ? "api" : path === "/dashboard/models" ? "models" : path === "/dashboard/provider" ? "provider" : path === "/dashboard/team" ? "team" : path === "/dashboard/inbox" ? "inbox" : "home")
    setAuthNav()
    void loadDashboard()
    void refreshInboxBadge()
    if (path === "/dashboard") void loadHome()
    if (path === "/dashboard/api") void loadApiKeys()
    if (path === "/dashboard/models") void loadModels()
    if (path === "/dashboard/provider") void loadProvider()
    if (path === "/dashboard/team") void loadTeam()
    if (path === "/dashboard/inbox") void loadInbox()
    return
  }
  if (path === "/login" && device() && invite()) {
    setAuthNav()
    void finishCliLogin(invite())
    return
  }
  show(views[path] ?? "view-home")
  setAuthNav()
  scrollHash()
}

function scrollHash() {
  const path = pathOf()
  const id = window.location.hash.replace(/^#/, "")
  if ((path === "/" || path === "/docs" || path === "/docs/quickstart" || path === "/docs/skills" || path === "/docs/release-notes") && id) {
    const node = document.getElementById(id)
    if (node) {
      node.scrollIntoView({ behavior: "smooth", block: "start" })
      return
    }
  }
  window.scrollTo(0, 0)
}

async function loadDashboard() {
  const error = document.getElementById("dash-error")
  error.hidden = true
  const response = await fetch("/v1/usage", { headers: await headers() })
  if (response.status === 401 || response.status === 402) {
    if (response.status === 401) localStorage.removeItem(KEY)
    fail(
      error,
      response.status === 402
        ? "Spend cap reached for gateway runs. Raise it under Usage to keep them running."
        : "Sign in again.",
    )
    if (response.status === 401) render()
    return
  }
  const data = await response.json()
  const remaining = Math.max(0, data.remaining_usd ?? (data.cap_usd - data.spent_usd))
  document.getElementById("remain").textContent = `$${remaining.toFixed(2)} left`
  const until = data.expires_at ? ` · until ${new Date(data.expires_at).toLocaleDateString()}` : ""
  document.getElementById("cap-line").textContent =
    `$${Number(data.spent_usd).toFixed(2)} of $${Number(data.cap_usd).toFixed(2)} used · ${data.plan ?? "beta"}${until}`
  const pct = data.cap_usd ? Math.min(100, (data.spent_usd / data.cap_usd) * 100) : 0
  document.getElementById("spent-bar").style.width = `${pct}%`
  document.getElementById("cap-input").value = Number(data.cap_usd).toFixed(2)
  document.getElementById("cap-msg").textContent = ""
  document.getElementById("cap-form").hidden = false
  const rungs = data.by_rung ?? {}
  document.getElementById("rungs").innerHTML = ["cheapest", "medium", "frontier", "premium"]
    .map((name) => `<div><strong>${name}</strong>$${(rungs[name] ?? 0).toFixed(2)}</div>`)
    .join("")
  document.getElementById("cli").textContent =
    `grist auth login --provider grist --gateway ${window.location.origin}`
}

let homeLoad = 0

/** The Home panel, composed only of reads the dashboard already makes:
 * identity from the Firebase session, team state from the same
 * /v1/teams/mine read the Team tab uses, and the waiting count from
 * the same inbox read behind the nav badge. Advisory only: a failed
 * read leaves the card's default text in place. */
async function loadHome() {
  const gen = ++homeLoad
  const user = state.auth?.currentUser
  document.getElementById("home-email").textContent = user?.email || user?.displayName || "your account"
  document.getElementById("home-user-id").textContent = state.userId || "—"
  try {
    const mine = await teamCall("/v1/teams/mine")
    if (gen !== homeLoad) return
    if (mine.status === 200) {
      if (mine.data.user_id) document.getElementById("home-user-id").textContent = mine.data.user_id
      const team = mine.data.team
      const members = team?.members?.length ?? 0
      document.getElementById("home-team-line").textContent = team
        ? `You are the ${team.role} of ${team.name} (${members} ${members === 1 ? "member" : "members"}). Shared verified memory, skills, and policy live on the Team tab.`
        : "You are not in a team yet. Create one, or share your user ID with a team owner to be added to theirs."
    }
  } catch {
    // Home cards are advisory; the Team tab is the source of truth.
  }
  try {
    const res = await teamCall("/v1/inbox/list", { state: "pending", limit: 200 })
    if (gen !== homeLoad) return
    if (res.status === 200) {
      const count = (res.data.items ?? []).length
      setInboxBadge(count)
      document.getElementById("home-inbox-line").textContent = count
        ? `${count} ${count === 1 ? "decision is" : "decisions are"} waiting on you from unattended runs.`
        : "Nothing is waiting on you. Decisions from unattended runs will appear here."
    }
  } catch {
    // Home cards are advisory; the Inbox tab is the source of truth.
  }
}

function setDashTab(tab) {
  const titles = { home: "Home", usage: "Usage", api: "API keys", models: "Models", provider: "Provider", team: "Team", inbox: "Inbox" }
  document.getElementById("dash-title").textContent = titles[tab] ?? "Home"
  document.getElementById("dash-panel-home").hidden = tab !== "home"
  document.getElementById("dash-panel-usage").hidden = tab !== "usage"
  document.getElementById("dash-panel-api").hidden = tab !== "api"
  document.getElementById("dash-panel-models").hidden = tab !== "models"
  document.getElementById("dash-panel-provider").hidden = tab !== "provider"
  document.getElementById("dash-panel-team").hidden = tab !== "team"
  document.getElementById("dash-panel-inbox").hidden = tab !== "inbox"
  for (const node of document.querySelectorAll("[data-dash]")) {
    node.classList.toggle("is-on", node.getAttribute("data-dash") === tab)
  }
}

let apiKeysLoad = 0

async function loadApiKeys() {
  const gen = ++apiKeysLoad
  const error = document.getElementById("dash-error")
  const response = await fetch("/v1/api-keys", { headers: await headers() })
  if (gen !== apiKeysLoad) return
  if (response.status !== 200) {
    fail(error, "Couldn’t load API keys. Sign in again.")
    return
  }
  const data = await response.json()
  const keys = data.keys ?? []
  if (!keys.length) {
    document.getElementById("key-list").innerHTML = `<p class="muted">No keys yet.</p>`
    return
  }
  document.getElementById("key-list").innerHTML = keys
    .map((row) => {
      const used = row.last_used_at
        ? `used ${new Date(row.last_used_at).toLocaleDateString()}`
        : "never used"
      const kind = row.kind === "connector" ? `<span class="muted">connector</span>` : ""
      const revoke = row.revoked
        ? ""
        : `<button class="text-btn" type="button" data-revoke-key="${row.id}">Revoke</button>`
      return `<article class="admin-row${row.revoked ? " is-revoked" : ""}">
        <code>${row.prefix}</code>
        <span>${escapeHtml(row.name)}</span>
        ${kind}
        <span>${row.revoked ? "revoked" : used}</span>
        ${revoke}
      </article>`
    })
    .join("")
}

async function loadAdmin() {
  const error = document.getElementById("admin-error")
  error.hidden = true
  const response = await fetch("/v1/admin/invites", { headers: await headers() })
  if (response.status !== 200) {
    fail(error, "Admin API needs the admin token: paste it above, then reload.")
    return
  }
  const data = await response.json()
  document.getElementById("admin-spent").textContent = `$${Number(data.spent_usd).toFixed(2)} spent`
  document.getElementById("admin-cap-line").textContent =
    `${data.codes} codes · $${Number(data.global_budget_usd).toFixed(0)} global budget · ${Math.round((data.cap_hit_rate ?? 0) * 100)}% at cap`
  document.getElementById("admin-invites").innerHTML = (data.invites ?? [])
    .map((row) => {
      const status = row.revoked ? "revoked" : `$${Number(row.spent_usd).toFixed(2)} / $${Number(row.cap_usd).toFixed(2)}`
      const who = row.email || row.note || "unclaimed"
      const revoke = row.revoked
        ? ""
        : `<button class="text-btn" type="button" data-revoke="${row.code}">Revoke</button>`
      return `<article class="admin-row${row.revoked ? " is-revoked" : ""}">
        <code>${row.code}</code>
        <span>${who}</span>
        <span>${status}</span>
        ${revoke}
      </article>`
    })
    .join("")
}

async function signInWithGoogle() {
  const error = document.getElementById("login-error")
  error.hidden = true
  if (!state.auth) {
    fail(error, "Firebase is not configured.")
    return false
  }
  try {
    await signInWithPopup(state.auth, new GoogleAuthProvider())
  } catch (err) {
    const code = typeof err?.code === "string" ? err.code : ""
    if (code === "auth/unauthorized-domain") {
      fail(error, "This site isn’t on the Firebase authorized domains list.")
      return false
    }
    if (code === "auth/popup-blocked" || code === "auth/popup-closed-by-user") {
      fail(error, "Google popup was blocked or closed. Allow popups and try again.")
      return false
    }
    if (code === "auth/operation-not-allowed") {
      fail(error, "Google sign-in isn’t enabled yet. Use email.")
      return false
    }
    fail(error, "Google sign-in failed. Use email, or try again.")
    return false
  }
  // Google accounts carry a display name: record it on the new account.
  const displayName = state.auth.currentUser?.displayName || ""
  if (displayName) pendingSignupNames = splitName(displayName)
  return true
}

document.getElementById("google-btn")?.addEventListener("click", async () => {
  if (await signInWithGoogle()) {
    if (await afterFirebase()) goAuthed()
  }
})

document.getElementById("google-signup-btn")?.addEventListener("click", async () => {
  if (await signInWithGoogle()) {
    if (await afterFirebase()) goAuthed()
  }
})

document.getElementById("email-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const error = document.getElementById("login-error")
  error.hidden = true
  if (!state.auth) {
    fail(error, "Firebase is not configured.")
    return
  }
  const email = document.getElementById("email").value.trim()
  const password = document.getElementById("password").value
  try {
    await signInWithEmailAndPassword(state.auth, email, password)
  } catch (err) {
    const code = typeof err?.code === "string" ? err.code : ""
    if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found") {
      fail(error, "No account matches that email and password. Check them, or create an account instead.")
      return
    }
    if (code === "auth/too-many-requests") {
      fail(error, "Too many attempts. Try again in a few minutes.")
      return
    }
    fail(error, "Sign-in failed. Check your email and password, or try again.")
    return
  }
  if (await afterFirebase()) goAuthed()
})

document.getElementById("signup-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const error = document.getElementById("login-error")
  error.hidden = true
  if (!state.auth) {
    fail(error, "Firebase is not configured.")
    return
  }
  const firstName = document.getElementById("first-name").value.trim()
  const lastName = document.getElementById("last-name").value.trim()
  const email = document.getElementById("signup-email").value.trim()
  const password = document.getElementById("signup-password").value
  if (password !== document.getElementById("signup-password-confirm").value) {
    fail(error, "Passwords don’t match.")
    return
  }
  if (!firstName || !lastName) {
    fail(error, "Enter your first and last name.")
    return
  }
  let credential
  try {
    credential = await createUserWithEmailAndPassword(state.auth, email, password)
  } catch (err) {
    const code = typeof err?.code === "string" ? err.code : ""
    if (code === "auth/email-already-in-use") {
      fail(error, "That email already has an account. Sign in instead.")
      selectAuthTab("signin")
      return
    }
    if (code === "auth/weak-password") {
      fail(error, "Use a password of at least 8 characters.")
      return
    }
    if (code === "auth/invalid-email") {
      fail(error, "That email address doesn’t look right.")
      return
    }
    fail(error, "Couldn’t create the account. Try again.")
    return
  }
  try {
    await updateProfile(credential.user, { displayName: `${firstName} ${lastName}`.trim() })
  } catch {
    // Non-fatal: the account exists; the name still reaches the gateway below.
  }
  pendingSignupNames = { firstName, lastName }
  if (await afterFirebase()) goAuthed()
})

document.getElementById("invite-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const error = document.getElementById("login-error")
  error.hidden = true
  // No-Firebase gateways only: validate the operator-issued account code.
  // With Firebase, the session mints the account automatically.
  const value = document.getElementById("code").value.trim()
  const response = await fetch("/v1/invite/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: value }),
  })
  const data = await response.json()
  if (!data.valid) {
    fail(error, "That code doesn’t work.")
    return
  }
  localStorage.setItem(KEY, value)
  goAuthed()
})

document.getElementById("mint-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const error = document.getElementById("admin-error")
  error.hidden = true
  const count = Number(document.getElementById("mint-count").value)
  const cap_usd = Number(document.getElementById("mint-cap").value)
  const days = Number(document.getElementById("mint-days").value)
  const note = document.getElementById("mint-note").value.trim()
  const response = await fetch("/v1/admin/invites", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await headers()) },
    body: JSON.stringify({ count, cap_usd, days, note }),
  })
  const data = await response.json()
  if (response.status !== 200 || !data.codes?.length) {
    fail(error, "Couldn’t mint codes.")
    return
  }
  const minted = document.getElementById("minted")
  minted.hidden = false
  const email = looksLikeEmail(note) ? note : ""
  const name = email ? "" : note
  document.getElementById("minted-codes").textContent = data.codes
    .map((code) => inviteMail({ email, name, code, capUsd: cap_usd, days }))
    .join("\n\n")
  document.getElementById("mint-note").value = ""
  void loadAdmin()
})

document.getElementById("copy-mint-mail")?.addEventListener("click", async (event) => {
  const ok = await copyText(document.getElementById("minted-codes").textContent)
  if (ok) flashCopied(event.currentTarget)
})

function looksLikeEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

function inviteMail(input) {
  const name = String(input.name || "").trim()
  const greeting = name ? `Hi ${name},` : "Hi,"
  const cap = Number(input.capUsd)
  const dollars = Number.isFinite(cap) ? (Number.isInteger(cap) ? String(cap) : cap.toFixed(2)) : "5"
  const days = Number(input.days) || 30
  const to = input.email ? `To: ${input.email}\n` : ""
  return `${to}Subject: Your Grist account

${greeting}

Your Grist account code is:

${input.code}

It includes $${dollars} of inference and lasts ${days} days.

Sign in at https://grist.lol/login with Google, then enter this code. You only do that once.

Install:
npm install -g grist-ai
grist

Pick Grist when it asks you to sign in. Your code stays on your machine.

— Grist
`
}

document.getElementById("admin-invites")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-revoke]")
  if (!button) return
  const code = button.getAttribute("data-revoke")
  await fetch(`/v1/admin/invites/${encodeURIComponent(code)}`, {
    method: "DELETE",
    headers: await headers(),
  })
  void loadAdmin()
})

document.getElementById("cap-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const msg = document.getElementById("cap-msg")
  const value = Number(document.getElementById("cap-input").value)
  msg.textContent = "Saving…"
  try {
    const response = await fetch("/v1/account/cap", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await headers()) },
      body: JSON.stringify({ cap_usd: value }),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      msg.textContent = typeof data.error === "string" ? data.error : `Couldn’t update the cap (HTTP ${response.status}).`
      return
    }
    msg.textContent = `Cap updated to $${Number(data.cap_usd).toFixed(2)}.`
    await loadDashboard()
  } catch {
    msg.textContent = "Couldn’t reach the gateway."
  }
})

document.getElementById("key-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const error = document.getElementById("dash-error")
  error.hidden = true
  const name = document.getElementById("key-name").value.trim()
  const response = await fetch("/v1/api-keys", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await headers()) },
    body: JSON.stringify({ name }),
  })
  const data = await response.json()
  if (response.status !== 200 || !data.key) {
    fail(error, data.error === "key limit reached" ? "Twenty keys is the limit. Revoke one first." : "Couldn’t create a key.")
    return
  }
  document.getElementById("key-name").value = ""
  const panel = document.getElementById("key-secret")
  panel.hidden = false
  document.getElementById("key-secret-value").textContent = data.key
  void loadApiKeys()
})

document.getElementById("key-list")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-revoke-key]")
  if (!button) return
  const id = button.getAttribute("data-revoke-key")
  await fetch(`/v1/api-keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: await headers(),
  })
  document.getElementById("key-secret").hidden = true
  document.getElementById("mcn-secret").hidden = true
  void loadApiKeys()
})

document.getElementById("copy-key")?.addEventListener("click", async (event) => {
  const node = event.currentTarget
  const ok = await copyText(document.getElementById("key-secret-value").textContent)
  if (!ok) return
  flashCopied(node)
})

document.getElementById("copy-user-id")?.addEventListener("click", async (event) => {
  const node = event.currentTarget
  const ok = await copyText(document.getElementById("team-user-id").textContent)
  if (!ok) return
  flashCopied(node)
})

document.getElementById("team-create-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const input = document.getElementById("team-name")
  const result = await teamCall("/v1/teams", { name: input.value })
  const msg = document.getElementById("team-create-msg")
  if (result.status === 201) {
    msg.textContent = ""
    void loadTeam()
    return
  }
  msg.textContent = result.data.error ?? "Couldn’t create the team."
})

document.getElementById("team-add-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const input = document.getElementById("team-add-id")
  const result = await teamCall("/v1/teams/members", { user_id: input.value.trim() })
  const msg = document.getElementById("team-add-msg")
  if (result.status === 200) {
    input.value = ""
    msg.textContent = "Added."
    void loadTeam()
    return
  }
  msg.textContent = result.data.error ?? "Couldn’t add that user."
})

document.getElementById("team-leave")?.addEventListener("click", async () => {
  const result = await teamCall("/v1/teams/leave")
  const msg = document.getElementById("team-msg")
  if (result.status === 200) {
    void loadTeam()
    return
  }
  msg.textContent = result.data.error ?? "Couldn’t leave the team."
})

document.getElementById("team-members")?.addEventListener("click", async (event) => {
  const remove = event.target.closest("[data-remove-member]")
  if (remove) {
    await teamCall("/v1/teams/members/remove", {
      target_user_id: remove.getAttribute("data-remove-member"),
    })
    void loadTeam()
    return
  }
  const role = event.target.closest("[data-role-member]")
  if (role) {
    await teamCall("/v1/teams/members/role", {
      target_user_id: role.getAttribute("data-role-member"),
      role: role.getAttribute("data-role-next"),
    })
    void loadTeam()
    return
  }
  const transfer = event.target.closest("[data-transfer-member]")
  if (transfer) {
    await teamCall("/v1/teams/transfer", {
      target_user_id: transfer.getAttribute("data-transfer-member"),
    })
    void loadTeam()
  }
})

document.getElementById("team-notifications")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-read-note]")
  if (!button) return
  await teamCall("/v1/notifications/read", { id: button.getAttribute("data-read-note") })
  void loadTeam()
})

const INBOX_SOURCE_LABELS = {
  envelope_breach: "Envelope breach",
  ask_human: "Escalation",
  question: "Question from a run",
}

function inboxContext(item) {
  const parts = []
  const detail = item.detail ?? {}
  if (detail.listener_name) parts.push(`listener ${detail.listener_name}`)
  if (detail.reason) parts.push(String(detail.reason).replaceAll("_", " "))
  if (item.request_id) parts.push(`request ${item.request_id}`)
  if (item.session_id) parts.push(`session ${item.session_id}`)
  if (item.creator_user_id) parts.push(`run by ${item.creator_user_id}`)
  return parts.join(" · ")
}

function inboxRow(item, decidable) {
  const when = new Date(item.created_at).toLocaleString()
  const expires = item.state === "pending" ? ` · expires ${new Date(item.expires_at).toLocaleString()}` : ""
  const answer =
    item.state === "pending" && item.source !== "envelope_breach"
      ? `<textarea id="inbox-answer-${item.id}" placeholder="Your answer — it resumes the run's session as its next prompt" maxlength="4000"></textarea>`
      : item.answer
        ? `<p><strong>Answer:</strong> ${escapeHtml(item.answer)}</p>`
        : ""
  const actions = decidable
    ? `<div class="inbox-actions">
        <button class="btn" type="button" data-inbox-decide="approve" data-inbox-item="${item.id}">${item.source === "envelope_breach" ? "Approve" : "Answer & resume"}</button>
        <button class="text-btn" type="button" data-inbox-decide="deny" data-inbox-item="${item.id}">${item.source === "envelope_breach" ? "Deny" : "Decline"}</button>
      </div>`
    : `<span class="muted">${item.state}${item.decided_at ? ` · ${new Date(item.decided_at).toLocaleString()}` : ""}</span>`
  return `<article class="inbox-row">
    <div><strong>${INBOX_SOURCE_LABELS[item.source] ?? item.source}</strong> <span class="muted">${escapeHtml(item.boundary)} · ${when}${expires}</span></div>
    <p>${escapeHtml(item.question)}</p>
    ${inboxContext(item) ? `<p class="muted">${escapeHtml(inboxContext(item))}</p>` : ""}
    ${answer}
    ${actions}
  </article>`
}

let inboxLoad = 0

async function loadInbox() {
  const gen = ++inboxLoad
  const res = await teamCall("/v1/inbox/list", { limit: 200 })
  if (gen !== inboxLoad) return
  const items = res.data.items ?? []
  const pending = items.filter((item) => item.state === "pending")
  const resolved = items.filter((item) => item.state !== "pending")
  document.getElementById("inbox-pending").innerHTML = pending.length
    ? pending.map((item) => inboxRow(item, true)).join("")
    : `<p class="muted">Nothing is waiting on you.</p>`
  document.getElementById("inbox-history").innerHTML = resolved.length
    ? resolved.map((item) => inboxRow(item, false)).join("")
    : `<p class="muted">No decisions yet.</p>`
  setInboxBadge(pending.length)
}

function setInboxBadge(count) {
  const badge = document.getElementById("inbox-badge")
  if (!badge) return
  badge.hidden = count === 0
  badge.textContent = count > 0 ? String(count) : ""
}

/** The nav badge: pending inbox count, refreshed on dashboard loads.
 * Fails silently — the Inbox tab itself is the source of truth. */
async function refreshInboxBadge() {
  try {
    const res = await teamCall("/v1/inbox/list", { state: "pending", limit: 200 })
    if (res.status !== 200) return
    setInboxBadge((res.data.items ?? []).length)
  } catch {
    // Badge is advisory only.
  }
}

document.getElementById("dash-panel-inbox")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-inbox-decide]")
  if (!button) return
  const itemId = button.getAttribute("data-inbox-item")
  const decision = button.getAttribute("data-inbox-decide")
  const msg = document.getElementById("inbox-msg")
  const body = { item_id: itemId, decision }
  if (decision === "approve") {
    const answerNode = document.getElementById(`inbox-answer-${itemId}`)
    if (answerNode) body.answer = answerNode.value
  }
  const res = await teamCall("/v1/inbox/decide", body)
  if (res.status !== 200) {
    msg.textContent = res.data.error ?? "That decision did not land."
    return
  }
  msg.textContent = decision === "approve" ? "Approved." : "Denied."
  void loadInbox()
})

document.getElementById("mcn-mint")?.addEventListener("click", async () => {
  const error = document.getElementById("dash-error")
  error.hidden = true
  const response = await fetch("/v1/connectors/muse/token", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await headers()) },
    body: JSON.stringify({}),
  })
  const data = await response.json().catch(() => ({}))
  if (response.status !== 200 || !data.token) {
    fail(error, typeof data.error === "string" ? data.error : "Couldn’t mint a connector token.")
    return
  }
  document.getElementById("mcn-secret").hidden = false
  document.getElementById("mcn-secret-value").textContent = data.token
  void loadApiKeys()
})

document.getElementById("copy-mcn")?.addEventListener("click", async (event) => {
  const node = event.currentTarget
  const ok = await copyText(document.getElementById("mcn-secret-value").textContent)
  if (!ok) return
  flashCopied(node)
})

let modelsLoad = 0

async function teamCall(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await headers()) },
    body: JSON.stringify(body ?? {}),
  })
  return { status: response.status, data: await response.json() }
}

function notificationText(note) {
  const p = note.payload ?? {}
  switch (note.type) {
    case "team_added":
      return `You were added to team ${p.teamName ?? ""}.`
    case "team_add_blocked":
      return `${p.teamName ?? "A team"} tried to add you, but you are in ${p.currentTeamName ?? "another team"}. Leave that team first to switch.`
    case "team_removed":
      return `You were removed from team ${p.teamName ?? ""}.`
    case "team_member_left":
      return `${p.email ?? p.userId ?? "A member"} left team ${p.teamName ?? ""}.`
    case "team_ownership":
      return `You are now the owner of team ${p.teamName ?? ""}.`
    case "inbox_item_parked":
      return `An unattended run is parked in your inbox (${p.source ?? "decision"} · ${p.boundary ?? "cross-boundary"}) and waits for a human decision.`
    case "inbox_item_resolved":
      return `An inbox item from an unattended run was ${p.state ?? "resolved"} (${p.source ?? "decision"} · ${p.boundary ?? "cross-boundary"}).`
    case "workflow_notify":
      // A workflow's notify step: the message IS the notification —
      // the workflow author's own template, rendered with the
      // execution's facts.
      return p.message ?? `Workflow ${p.workflow_name ?? ""} sent a notification.`
    case "workflow_run_completed":
      return `A run from workflow ${p.workflow_name ?? ""} ${p.outcome ?? "completed"} (spend $${p.spend_usd ?? 0}).`
    case "workflow_run_refused":
      return `A run from workflow ${p.workflow_name ?? ""} was refused (${p.reason ?? "envelope"}).`
    case "workflow_run_expired":
      return `A queued run from workflow ${p.workflow_name ?? ""} expired before a runner claimed it.`
    default:
      return note.type
  }
}

let teamLoad = 0

async function loadTeam() {
  const gen = ++teamLoad
  document.getElementById("team-user-id").textContent = state.userId || "—"
  const mine = await teamCall("/v1/teams/mine")
  if (gen !== teamLoad) return
  const myId = mine.data.user_id || state.userId
  document.getElementById("team-user-id").textContent = myId || "—"
  const notes = await teamCall("/v1/notifications")
  if (gen !== teamLoad) return
  const team = mine.data.team
  document.getElementById("team-none").hidden = Boolean(team)
  document.getElementById("team-main").hidden = !team
  if (team) {
    document.getElementById("team-name-line").textContent = team.name
    document.getElementById("team-role-line").textContent = `You are the ${team.role}.`
    const canManage = team.role === "owner" || team.role === "admin"
    document.getElementById("team-add-form").hidden = !canManage
    document.getElementById("team-members").innerHTML = team.members
      .map((member) => {
        const name =
          [member.first_name, member.last_name].filter(Boolean).join(" ") ||
          member.email ||
          member.user_id
        const actions = []
        if (canManage && member.user_id !== myId && member.role !== "owner") {
          actions.push(
            `<button class="text-btn" type="button" data-remove-member="${member.user_id}">Remove</button>`,
          )
        }
        if (team.role === "owner" && member.user_id !== myId && member.role !== "owner") {
          const next = member.role === "admin" ? "member" : "admin"
          actions.push(
            `<button class="text-btn" type="button" data-role-member="${member.user_id}" data-role-next="${next}">Make ${next}</button>`,
          )
          actions.push(
            `<button class="text-btn" type="button" data-transfer-member="${member.user_id}">Make owner</button>`,
          )
        }
        return `<article class="admin-row">
          <code>${member.user_id ?? ""}</code>
          <span>${escapeHtml(name)}</span>
          <span>${member.role}</span>
          ${actions.join("")}
        </article>`
      })
      .join("")
  }
  if (team) {
    teamAclTeamRole = team.role
    const usage = await teamCall("/v1/teams/usage")
    if (gen !== teamLoad) return
    void loadTeamMemory()
    void loadTeamObjects()
    void loadTeamAcl()
    void loadTeamActorRuns()
    void loadTeamMcp()
    document.getElementById("team-usage-total").textContent =
      `$${Number(usage.data.total_spent_usd ?? 0).toFixed(2)} spent by the team in total.`
    document.getElementById("team-usage").innerHTML = (usage.data.members ?? [])
      .map((row) => {
        const name =
          [row.first_name, row.last_name].filter(Boolean).join(" ") || row.email || row.user_id
        return `<article class="admin-row">
          <span>${escapeHtml(name)}</span>
          <span>${row.role}</span>
          <span>$${Number(row.spent_usd).toFixed(2)}</span>
        </article>`
      })
      .join("")
  }
  const list = notes.data.notifications ?? []
  document.getElementById("team-notifications").innerHTML = list.length
    ? list
        .map(
          (note) => `<article class="admin-row">
          <span>${escapeHtml(notificationText(note))}</span>
          <span>${new Date(note.created_at).toLocaleDateString()}</span>
          ${note.read ? "" : `<button class="text-btn" type="button" data-read-note="${note.id}">Mark read</button>`}
        </article>`,
        )
        .join("")
    : `<p class="muted">Nothing yet.</p>`
}

/**
 * Team filesystem counts header (filesystem spec v1 §9): one line over
 * every kind, fed by whichever list responses have landed — memory's
 * counts ride its list call, object kinds ride the objects list call.
 */
const fsCounts = { memory: 0, skill: 0, agent_definition: 0, artifact: 0, workflow: 0, listener: 0, code_map: 0, bot: 0 }

function renderFsSummary() {
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`
  document.getElementById("team-fs-summary").textContent =
    `${plural(fsCounts.memory, "memory entry", "memory entries")} · ` +
    `${plural(fsCounts.skill, "skill", "skills")} · ` +
    `${plural(fsCounts.agent_definition, "agent definition", "agent definitions")} · ` +
    `${plural(fsCounts.artifact, "artifact", "artifacts")} · ` +
    `${plural(fsCounts.workflow, "workflow", "workflows")} · ` +
    `${plural(fsCounts.listener, "listener", "listeners")} · ` +
    `${plural(fsCounts.code_map, "code map", "code maps")} · ` +
    `${plural(fsCounts.bot, "bot", "bots")}.`
}

let teamMemoryLoad = 0

async function loadTeamMemory() {
  const gen = ++teamMemoryLoad
  const body = {}
  const container = document.getElementById("team-memory-container").value.trim()
  if (container) body.container = container
  const outcome = document.getElementById("team-memory-outcome").value
  if (outcome) body.outcome = outcome
  const author = document.getElementById("team-memory-author").value.trim()
  if (author) body.author_user_id = author
  const result = await teamCall("/v1/team-memory/list", body)
  if (gen !== teamMemoryLoad) return
  const msg = document.getElementById("team-memory-msg")
  if (result.status !== 200) {
    msg.textContent = result.data.error ?? "Couldn’t load team memory."
    return
  }
  msg.textContent = ""
  const counts = result.data.counts ?? { total: 0, byOutcome: {} }
  fsCounts.memory = counts.total ?? 0
  renderFsSummary()
  const outcomeText = Object.entries(counts.byOutcome ?? {})
    .map(([kind, n]) => `${n} ${kind.replaceAll("_", " ")}`)
    .join(" · ")
  document.getElementById("team-memory-summary").textContent = counts.total
    ? `${counts.total} ${counts.total === 1 ? "entry" : "entries"}${outcomeText ? ` — ${outcomeText}` : ""}.`
    : ""
  const dreaming = result.data.dreaming
  document.getElementById("team-memory-dreaming").textContent = dreaming
    ? `Last curation run ${new Date(dreaming.at).toLocaleString()}: merged ${dreaming.merged}, flagged ${dreaming.flagged}, decayed ${dreaming.decayed}, archived ${dreaming.archived}.`
    : "No curation run yet."
  const entries = result.data.entries ?? []
  document.getElementById("team-memory-list").innerHTML = entries.length
    ? entries
        .map((entry) => {
          const day = (ts) => new Date(ts).toLocaleDateString()
          return `<article class="memory-row${entry.status === "archived" ? " is-archived" : ""}">
          <div class="memory-meta">
            <span class="pill">${escapeHtml(String(entry.outcome).replaceAll("_", " "))}</span>
            <span class="pill pill-dim">${escapeHtml(entry.status)}</span>
            <code>${escapeHtml(entry.container)}</code>
            <span>by <code>${escapeHtml(entry.author_user_id ?? "—")}</code></span>
            <span>weight ${Number(entry.weight).toFixed(2)}</span>
            <span>commit <code>${entry.commit_sha ? escapeHtml(String(entry.commit_sha).slice(0, 7)) : "—"}</code></span>
            <span>created ${day(entry.createdAt)}</span>
            <span>updated ${day(entry.updated_at)}</span>
            ${entry.superseded_by ? `<span>superseded by <code>${escapeHtml(entry.superseded_by)}</code></span>` : ""}
          </div>
          <p class="memory-content">${escapeHtml(entry.content)}</p>
          ${entry.status !== "archived" ? `<div><button class="text-btn" type="button" data-remove-memory="${escapeHtml(entry.id)}">Remove</button></div>` : ""}
        </article>`
        })
        .join("")
    : `<p class="muted">No entries match. Team memory fills as members' harnesses verify fixes in opted-in repos.</p>`
}

document.getElementById("team-memory-filter")?.addEventListener("submit", (event) => {
  event.preventDefault()
  void loadTeamMemory()
})

document.getElementById("team-memory-list")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-remove-memory]")
  if (!button) return
  const result = await teamCall("/v1/team-memory/remove", {
    id: button.getAttribute("data-remove-memory"),
  })
  if (result.status === 200) {
    void loadTeamMemory()
    return
  }
  document.getElementById("team-memory-msg").textContent =
    result.data.error ?? "Couldn’t remove that entry."
})

/**
 * Team filesystem browser (filesystem spec v1 §9): the Team-tab browser
 * generalized with a kind switcher. Memory keeps its own panel and
 * behavior above; the object kinds share this one, over
 * /v1/team-objects/list — heads and retained history alike, each row
 * tagged with its chain position, the head's body viewable, remove
 * through the same endpoint semantics as memory.
 */
let teamFsKind = "memory"
let teamObjectsLoad = 0

const FS_OBJECT_LABELS = {
  skill: "skill",
  agent_definition: "agent definition",
  artifact: "artifact",
  workflow: "workflow",
  listener: "listener",
  code_map: "code map",
  bot: "bot",
  actor_policy: "actor policy",
  mcp_server: "MCP server",
}
const FS_OBJECT_TITLES = {
  skill: "Team skills",
  agent_definition: "Team agent definitions",
  artifact: "Team artifacts",
  workflow: "Team workflows",
  listener: "Team listeners",
  code_map: "Team code maps",
  bot: "Team bots",
  actor_policy: "Team actor policies",
  mcp_server: "Team MCP servers",
}
const FS_OBJECT_EMPTY = {
  skill: "No skills match. Team skills appear here as members publish them.",
  agent_definition:
    "No agent definitions match. Team definitions appear here as members publish them.",
  artifact: "No artifacts match. Artifacts appear here as members' harnesses capture run evidence.",
  workflow: "No workflows match. Workflows appear here as members publish them.",
  listener: "No listeners match. Listeners appear here as members publish them.",
  code_map: "No code maps match. Code maps appear here as members' harnesses share generated snapshots.",
  bot: "No bots match. Bots appear here as members publish them.",
  actor_policy:
    "No actor policies match. A container's policy appears here when a team owner or container admin publishes one (grist team-objects publish, kind actor_policy).",
  mcp_server:
    "No MCP servers match. Upstream servers appear here as members register them (grist team-objects publish, kind mcp_server); the local endpoint brokers their tools from the registration.",
}

/**
 * A listener row's summary (next-block spec §6): the definition is a
 * JSON document, so the row leads with what it fires on and what it
 * may spend — trigger, filter, envelope, enabled state — parsed from
 * the body the gateway admitted. A body that does not parse (it
 * cannot be a stored head, but history is history) just shows the
 * raw body view below, like every other kind.
 */
function listenerSummaryHtml(object) {
  let definition
  try {
    definition = JSON.parse(object.body)
  } catch {
    return ""
  }
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) return ""
  const trigger = definition.trigger ?? {}
  const filter = definition.filter ?? {}
  const target = definition.target ?? {}
  const envelope = definition.envelope ?? {}
  const bits = []
  if (trigger.source || trigger.event) {
    bits.push(
      `fires on ${escapeHtml(String(trigger.source ?? "?"))} ${escapeHtml(String(trigger.event ?? "?").replaceAll("_", " "))}`,
    )
  }
  if (filter.repo) bits.push(`repo <code>${escapeHtml(String(filter.repo))}</code>`)
  for (const field of ["workflow", "branch", "label", "conclusion"]) {
    if (filter[field]) bits.push(`${field} <code>${escapeHtml(String(filter[field]))}</code>`)
  }
  if (target.agent) bits.push(`agent <code>${escapeHtml(String(target.agent))}</code>`)
  if (target.environment) bits.push(`env <code>${escapeHtml(String(target.environment))}</code>`)
  const caps = []
  if (typeof envelope.max_runs_per_day === "number") caps.push(`${envelope.max_runs_per_day} runs/day`)
  if (typeof envelope.max_spend_per_day_usd === "number") {
    caps.push(`$${envelope.max_spend_per_day_usd}/day`)
  }
  if (typeof envelope.max_spend_per_run_usd === "number") {
    caps.push(`$${envelope.max_spend_per_run_usd}/run`)
  }
  if (caps.length) bits.push(`envelope ${caps.join(" · ")}`)
  const enabled = definition.enabled === true
  return `<p class="memory-content"><span class="pill${enabled ? "" : " pill-dim"}">${enabled ? "enabled" : "disabled"}</span> ${bits.join(" · ")}</p>`
}

/**
 * A code-map row's summary (FS4 spec §4, S-FS4d): the snapshot is
 * derived data, so the row leads with its provenance — the commit it
 * was generated at, the generator version, the graph's size — and its
 * freshness. The dashboard cannot know a repo's branch head, so the
 * stale signal is the one the data supports: a non-head snapshot is
 * stale by construction (a newer snapshot superseded it); the head
 * is the current snapshot. The tab is read-only — derived data is
 * regenerated, never edited or removed by hand — so code-map rows
 * carry no Remove action in the row template below.
 */
function codeMapSummaryHtml(object) {
  const metadata = object.metadata ?? {}
  const bits = []
  const sha = typeof object.commit_sha === "string" ? object.commit_sha : metadata.commit_sha
  if (typeof sha === "string" && sha) bits.push(`commit <code>${escapeHtml(sha.slice(0, 12))}</code>`)
  if (typeof metadata.generator_version === "string" && metadata.generator_version) {
    bits.push(`generator <code>${escapeHtml(metadata.generator_version)}</code>`)
  }
  if (typeof metadata.node_count === "number") bits.push(`${metadata.node_count} nodes`)
  if (typeof metadata.edge_count === "number") bits.push(`${metadata.edge_count} edges`)
  const fresh = object.is_head
    ? `<span class="pill">current snapshot</span>`
    : `<span class="pill pill-dim">stale · superseded</span>`
  return `<p class="memory-content">${fresh} ${bits.join(" · ")}</p>`
}

/**
 * A bot row's summary (bot spec v1 §4, S-BOT1): the definition is a
 * JSON composition, so the row leads with what the bot is made of —
 * its agent, the triggers it binds, its environment, and what it may
 * spend — parsed from the body the gateway admitted. A body that
 * does not parse just shows the raw body view below, like every
 * other kind.
 */
function botSummaryHtml(object) {
  let definition
  try {
    definition = JSON.parse(object.body)
  } catch {
    return ""
  }
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) return ""
  const bits = []
  if (definition.agent) bits.push(`agent <code>${escapeHtml(String(definition.agent))}</code>`)
  const triggers = Array.isArray(definition.triggers) ? definition.triggers : []
  for (const trigger of triggers) {
    if (trigger && typeof trigger === "object" && trigger.name) {
      bits.push(
        `${escapeHtml(String(trigger.kind ?? "trigger"))} <code>${escapeHtml(String(trigger.name))}</code>`,
      )
    }
  }
  if (triggers.length === 0) bits.push("no triggers")
  const environment = definition.environment ?? {}
  if (environment.kind) {
    bits.push(
      `env ${escapeHtml(String(environment.kind))}${environment.name ? ` <code>${escapeHtml(String(environment.name))}</code>` : ""}`,
    )
  }
  const envelope = definition.envelope ?? {}
  const caps = []
  if (typeof envelope.max_runs_per_day === "number") caps.push(`${envelope.max_runs_per_day} runs/day`)
  if (typeof envelope.max_spend_per_day_usd === "number") {
    caps.push(`$${envelope.max_spend_per_day_usd}/day`)
  }
  if (typeof envelope.max_spend_per_run_usd === "number") {
    caps.push(`$${envelope.max_spend_per_run_usd}/run`)
  }
  if (caps.length) bits.push(`envelope ${caps.join(" · ")}`)
  const enabled = definition.enabled === true
  return `<p class="memory-content"><span class="pill${enabled ? "" : " pill-dim"}">${enabled ? "enabled" : "disabled"}</span> ${bits.join(" · ")}</p>`
}

/**
 * An agent-definition row's adapter summary (universal interface
 * spec v1 §4.2, S-UNI1): a definition whose metadata carries a valid
 * adapter block is an external-agent registration, so the row leads
 * with the actor it names — driver, tier, cost class. A definition
 * without a valid adapter is an ordinary native definition and shows
 * no summary line, like every other kind.
 */
function agentDefinitionSummaryHtml(object) {
  const adapter = object.metadata?.adapter
  if (!adapter || typeof adapter !== "object" || Array.isArray(adapter)) return ""
  const tiers = ["local_cli", "remote_api", "mcp"]
  const drivers = [
    "grist_native",
    "claude_code",
    "codex",
    "opencode",
    "hermes",
    "openclaw",
    "cursor",
    "grok_build",
    "antigravity",
    "custom",
  ]
  const costClasses = ["subscription_sunk", "metered_api", "local_free"]
  if (!tiers.includes(adapter.tier)) return ""
  if (!drivers.includes(adapter.driver)) return ""
  if (!costClasses.includes(adapter.cost_class)) return ""
  return `<p class="memory-content">actor: ${escapeHtml(adapter.driver)} · ${escapeHtml(adapter.tier)} · ${escapeHtml(adapter.cost_class)}</p>`
}

/**
 * An actor-policy row's summary (universal interface spec §9,
 * S-UNI5): the governance document is JSON, so the row leads with
 * what it decides — the deny list, the allowlist when one is set,
 * and the metered cap — parsed from the body the gateway admitted.
 */
function actorPolicySummaryHtml(object) {
  let policy
  try {
    policy = JSON.parse(object.body)
  } catch {
    return ""
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return ""
  const bits = []
  const deny = Array.isArray(policy.deny) ? policy.deny : []
  const allow = Array.isArray(policy.allow) ? policy.allow : []
  if (deny.length) {
    bits.push(`denies ${deny.map((name) => `<code>${escapeHtml(String(name))}</code>`).join(", ")}`)
  }
  if (allow.length) {
    bits.push(`allows only ${allow.map((name) => `<code>${escapeHtml(String(name))}</code>`).join(", ")}`)
  }
  if (!deny.length && !allow.length) bits.push("no actor restrictions")
  if (typeof policy.metered_cap_usd === "number") {
    bits.push(`metered cap $${policy.metered_cap_usd} across all actors`)
  } else {
    bits.push("no metered cap")
  }
  return `<p class="memory-content">${bits.join(" · ")}</p>`
}

/**
 * An MCP server row's summary (MCP spec §4.5, S-MCPG3): the
 * registration is a JSON document, so the row leads with how the
 * endpoint reaches the server (stdio command or remote URL), what
 * it is for, and which environment variable NAMES it needs (values
 * are never in the registration; they resolve on the machine that
 * runs the server). Declared per-tool effects ride along.
 */
function mcpServerSummaryHtml(object) {
  let registration
  try {
    registration = JSON.parse(object.body)
  } catch {
    return ""
  }
  if (!registration || typeof registration !== "object" || Array.isArray(registration)) return ""
  const bits = []
  const transport = registration.transport ?? {}
  if (transport.type === "stdio" && Array.isArray(transport.command)) {
    bits.push(`stdio <code>${escapeHtml(transport.command.map(String).join(" "))}</code>`)
  } else if (transport.type === "remote" && transport.url) {
    bits.push(`remote <code>${escapeHtml(String(transport.url))}</code>`)
  }
  if (Array.isArray(registration.capabilities) && registration.capabilities.length) {
    bits.push(`capabilities ${registration.capabilities.map((tag) => `<code>${escapeHtml(String(tag))}</code>`).join(", ")}`)
  }
  if (Array.isArray(registration.env) && registration.env.length) {
    bits.push(
      `env names ${registration.env.map((name) => `<code>${escapeHtml(String(name))}</code>`).join(", ")} (values resolve on the running machine, never stored)`,
    )
  }
  if (registration.version_pin) bits.push(`pinned ${escapeHtml(String(registration.version_pin))}`)
  const declared = registration.tools && typeof registration.tools === "object" ? Object.entries(registration.tools) : []
  if (declared.length) {
    bits.push(
      `declared effects ${declared
        .map(([tool, declaration]) => `${escapeHtml(tool)}: ${escapeHtml(String(declaration?.effects ?? "?"))}`)
        .join(", ")}`,
    )
  }
  return bits.length ? `<p class="memory-content">${bits.join(" · ")}</p>` : ""
}

/**
 * The description-change state for one MCP server row (S-MCPG3):
 * the local endpoint reports the tool description hashes it
 * baselined to /v1/team-objects/mcp-status; a tool whose seen
 * description no longer matches its baseline is changed, and the
 * endpoint pauses its calls until a human acknowledges the change
 * on the machine that brokers it. Only a report filed against this
 * exact registration version speaks for the row.
 */
function mcpServerStatusHtml(object, statusByKey) {
  const status = statusByKey?.get(`${object.container}/${object.name}`)
  if (!status || status.registration_id !== object.id) return ""
  const changed = (status.tools ?? []).filter((tool) => tool.status === "changed")
  if (!changed.length) {
    return `<p class="memory-content">Tool descriptions current, as reported ${new Date(status.updated_at).toLocaleString()}.</p>`
  }
  const names = changed.map((tool) => `<code>${escapeHtml(tool.tool)}</code>`).join(", ")
  return `<p class="memory-content">Description changed for ${names}: calls to ${changed.length === 1 ? "that tool are" : "those tools are"} paused at the local endpoint until the change is acknowledged there (<code>grist mcp upstream ack ${escapeHtml(object.name)} &lt;tool&gt;</code>). Reported ${new Date(status.updated_at).toLocaleString()}.</p>`
}

function setTeamFsKind(kind) {
  teamFsKind = kind
  for (const button of document.querySelectorAll("[data-fs-kind]")) {
    button.classList.toggle("is-active", button.getAttribute("data-fs-kind") === kind)
  }
  document.getElementById("team-memory-panel").hidden = kind !== "memory"
  document.getElementById("team-objects-panel").hidden = kind === "memory"
  if (kind === "memory") {
    void loadTeamMemory()
    return
  }
  document.getElementById("team-objects-title").textContent =
    FS_OBJECT_TITLES[kind] ?? "Team objects"
  void loadTeamObjects()
}

for (const button of document.querySelectorAll("[data-fs-kind]")) {
  button.addEventListener("click", () => setTeamFsKind(button.getAttribute("data-fs-kind")))
}

async function loadTeamObjects() {
  const gen = ++teamObjectsLoad
  const kind = teamFsKind === "memory" ? "skill" : teamFsKind
  const body = { kind }
  const container = document.getElementById("team-objects-container").value.trim()
  if (container) body.container = container
  const name = document.getElementById("team-objects-name").value.trim()
  if (name) body.name = name
  const author = document.getElementById("team-objects-author").value.trim()
  if (author) body.author_user_id = author
  if (document.getElementById("team-objects-heads").checked) body.head_only = true
  const result = await teamCall("/v1/team-objects/list", body)
  if (gen !== teamObjectsLoad) return
  const msg = document.getElementById("team-objects-msg")
  if (result.status !== 200) {
    msg.textContent = result.data.error ?? "Couldn’t load team objects."
    return
  }
  msg.textContent = ""
  const counts = result.data.counts ?? { total: 0, byKind: {}, byStatus: {} }
  for (const kindName of Object.keys(FS_OBJECT_LABELS)) {
    fsCounts[kindName] = counts.byKind?.[kindName] ?? 0
  }
  renderFsSummary()
  const label = FS_OBJECT_LABELS[kind] ?? "object"
  const kindTotal = counts.byKind?.[kind] ?? 0
  document.getElementById("team-objects-summary").textContent = kindTotal
    ? `${kindTotal} ${kindTotal === 1 ? label : `${label}s`} team-wide, across all versions and statuses.`
    : ""
  const dreaming = result.data.dreaming
  document.getElementById("team-objects-dreaming").textContent = dreaming
    ? `Last curation run ${new Date(dreaming.at).toLocaleString()}: archived ${dreaming.archived}, flagged ${dreaming.flagged} (objects).`
    : "No curation run yet."
  const objects = result.data.objects ?? []
  // MCP server rows carry their description-change state (S-MCPG3),
  // reported by members' local endpoints to the status endpoint.
  let mcpStatusByKey
  if (kind === "mcp_server") {
    const statusResult = await teamCall("/v1/team-objects/mcp-status/list", {})
    if (gen !== teamObjectsLoad) return
    const servers = statusResult.status === 200 ? (statusResult.data.servers ?? []) : []
    mcpStatusByKey = new Map(servers.map((row) => [`${row.container}/${row.name}`, row]))
  }
  const byId = new Map(objects.map((object) => [object.id, object]))
  // Chain position from the root, when the whole ancestry is on this
  // page; a version whose parent is filtered out just reads "history".
  const depthOf = (object) => {
    let depth = 1
    let cursor = object
    const seen = new Set([object.id])
    while (cursor.supersedes) {
      if (!byId.has(cursor.supersedes) || seen.has(cursor.supersedes)) return undefined
      seen.add(cursor.supersedes)
      depth++
      cursor = byId.get(cursor.supersedes)
    }
    return depth
  }
  document.getElementById("team-objects-list").innerHTML = objects.length
    ? objects
        .map((object) => {
          const day = (ts) => new Date(ts).toLocaleDateString()
          const depth = object.is_head ? undefined : depthOf(object)
          // Branch lines (S-FS4e): a chain can have several heads —
          // the main line's reads "current", a branch head carries
          // its label, and labeled history rows keep the label dimmed
          // so a fork's versions read as one line.
          const branch =
            typeof object.metadata?.branch === "string" && object.metadata.branch
              ? object.metadata.branch
              : null
          return `<article class="memory-row${object.status === "archived" ? " is-archived" : ""}">
          <div class="memory-meta">
            <span class="pill">${escapeHtml(label)}</span>
            <span class="pill pill-dim">${escapeHtml(object.status)}</span>
            ${object.is_head ? (branch ? `<span class="pill">branch: ${escapeHtml(branch)}</span>` : `<span class="pill">current</span>`) : `<span class="pill pill-dim">${depth ? `v${depth}` : "history"}</span>`}
            ${!object.is_head && branch ? `<span class="pill pill-dim">branch: ${escapeHtml(branch)}</span>` : ""}
            <code>${escapeHtml(object.name)}</code>
            <code>${escapeHtml(object.container)}</code>
            <span>by <code>${escapeHtml(object.author_user_id ?? "—")}</code></span>
            <span>created ${day(object.created_at)}</span>
            <span>updated ${day(object.updated_at)}</span>
            ${object.supersedes ? `<span>supersedes <code>${escapeHtml(object.supersedes)}</code></span>` : ""}
          </div>
          ${kind === "listener" ? listenerSummaryHtml(object) : ""}
          ${kind === "code_map" ? codeMapSummaryHtml(object) : ""}
          ${kind === "bot" ? botSummaryHtml(object) : ""}
          ${kind === "agent_definition" ? agentDefinitionSummaryHtml(object) : ""}
          ${kind === "actor_policy" ? actorPolicySummaryHtml(object) : ""}
          ${kind === "mcp_server" ? mcpServerSummaryHtml(object) : ""}
          ${kind === "mcp_server" ? mcpServerStatusHtml(object, mcpStatusByKey) : ""}
          <details class="object-body"><summary>View body</summary><pre>${escapeHtml(object.body)}</pre></details>
          ${object.status !== "archived" && kind !== "code_map" ? `<div><button class="text-btn" type="button" data-remove-object="${escapeHtml(object.id)}">Remove</button></div>` : ""}
        </article>`
        })
        .join("")
    : `<p class="muted">${FS_OBJECT_EMPTY[kind] ?? "Nothing here yet."}</p>`
}

document.getElementById("team-objects-filter")?.addEventListener("submit", (event) => {
  event.preventDefault()
  void loadTeamObjects()
})

document.getElementById("team-objects-list")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-remove-object]")
  if (!button) return
  const result = await teamCall("/v1/team-objects/remove", {
    id: button.getAttribute("data-remove-object"),
  })
  if (result.status === 200) {
    void loadTeamObjects()
    return
  }
  document.getElementById("team-objects-msg").textContent =
    result.data.error ?? "Couldn’t remove that object."
})

/**
 * Container access editor (S-FS4a): one container's grant list, over
 * /v1/team-objects/acl — readable by every member, changeable only by
 * the team owner or a container admin, which the form's visibility
 * reflects (the gateway enforces it regardless of what renders).
 * With no list, the panel says so plainly: membership is the access
 * control, and only the owner can start a list.
 */
let teamAclLoad = 0
let teamAclContainer = ""
let teamAclTeamRole = ""

async function loadTeamAcl() {
  const input = document.getElementById("team-acl-container")
  const container = (input.value.trim() || teamAclContainer).trim()
  if (!container) {
    document.getElementById("team-acl-summary").textContent =
      "Pick a container to see its access list."
    return
  }
  teamAclContainer = container
  input.value = container
  const gen = ++teamAclLoad
  const result = await teamCall("/v1/team-objects/acl", { container })
  if (gen !== teamAclLoad) return
  const msg = document.getElementById("team-acl-msg")
  if (result.status !== 200) {
    msg.textContent = result.data.error ?? "Couldn’t load the access list."
    return
  }
  msg.textContent = ""
  const datalist = document.getElementById("team-acl-containers")
  datalist.innerHTML = (result.data.containers ?? [])
    .map((name) => `<option value="${escapeHtml(name)}"></option>`)
    .join("")
  const grants = result.data.grants ?? []
  const access = result.data.your_access
  const canManage = teamAclTeamRole === "owner" || access === "admin"
  document.getElementById("team-acl-grant-form").hidden = !canManage
  document.getElementById("team-acl-summary").textContent =
    access === null
      ? `No access list on ${container} — every member can read and publish here. Your access: full (membership baseline).`
      : access === "none"
        ? `${container} has an access list and you are not on it. Your access: none.`
        : `${container} has an access list. Your access: ${access}.`
  document.getElementById("team-acl-list").innerHTML = grants.length
    ? grants
        .map(
          (grant) => `<article class="admin-row">
          <code>${escapeHtml(grant.user_id ?? "—")}</code>
          <span>${escapeHtml(grant.access)}</span>
          <span>set by <code>${escapeHtml(grant.updated_by_user_id ?? "—")}</code> · ${new Date(grant.updated_at).toLocaleDateString()}</span>
          ${canManage ? `<button class="text-btn" type="button" data-acl-revoke="${escapeHtml(grant.user_id ?? "")}">Revoke</button>` : ""}
        </article>`,
        )
        .join("")
    : `<p class="muted">No grants — no access list on this container.</p>`
}

document.getElementById("team-acl-form")?.addEventListener("submit", (event) => {
  event.preventDefault()
  teamAclContainer = document.getElementById("team-acl-container").value.trim()
  void loadTeamAcl()
})

document.getElementById("team-acl-grant-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const userId = document.getElementById("team-acl-user").value.trim()
  const access = document.getElementById("team-acl-access").value
  const msg = document.getElementById("team-acl-grant-msg")
  if (!teamAclContainer || !userId) {
    msg.textContent = "Pick a container and name a member first."
    return
  }
  const result = await teamCall("/v1/team-objects/acl/grant", {
    container: teamAclContainer,
    user_id: userId,
    access,
  })
  if (result.status !== 200) {
    msg.textContent = result.data.error ?? "Couldn’t record that grant."
    return
  }
  msg.textContent = "Granted."
  document.getElementById("team-acl-user").value = ""
  void loadTeamAcl()
})

document.getElementById("team-acl-list")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-acl-revoke]")
  if (!button) return
  const result = await teamCall("/v1/team-objects/acl/revoke", {
    container: teamAclContainer,
    user_id: button.getAttribute("data-acl-revoke"),
  })
  if (result.status === 200) {
    void loadTeamAcl()
    return
  }
  document.getElementById("team-acl-msg").textContent =
    result.data.error ?? "Couldn’t revoke that grant."
})

/**
 * Cross-actor run trail (S-UNI5, spec §9): one list over
 * /v1/team-objects/runs — graded outcomes and unattended queue runs
 * normalized by the gateway into one row per run. The view shows
 * exactly what was recorded: the actor, the grade or lifecycle
 * state, and the run's own reported cost or usage. Nothing is
 * estimated here; a run that reported no cost shows usage or
 * nothing, never a dollar figure.
 */
let teamRunsLoad = 0

async function loadTeamActorRuns() {
  const gen = ++teamRunsLoad
  const body = {}
  const container = document.getElementById("team-runs-container").value.trim()
  if (container) body.container = container
  const result = await teamCall("/v1/team-objects/runs", body)
  if (gen !== teamRunsLoad) return
  const msg = document.getElementById("team-runs-msg")
  if (result.status !== 200) {
    msg.textContent = result.data.error ?? "Couldn’t load actor runs."
    return
  }
  msg.textContent = ""
  const runs = result.data.runs ?? []
  const usage = (run) => {
    const bits = []
    if (typeof run.input_tokens === "number" || typeof run.output_tokens === "number") {
      bits.push(`${run.input_tokens ?? 0} in / ${run.output_tokens ?? 0} out tokens`)
    }
    return bits.join(" · ")
  }
  document.getElementById("team-runs-list").innerHTML = runs.length
    ? runs
        .map((run) => {
          const when = new Date(run.at).toLocaleString()
          const grade = run.grade
            ? `<span class="pill${run.grade === "failed" ? " pill-dim" : ""}">${escapeHtml(run.grade)}</span>`
            : `<span class="pill pill-dim">${escapeHtml(run.state ?? "recorded")}</span>`
          const money =
            typeof run.cost_usd === "number"
              ? `$${Number(run.cost_usd).toFixed(4)} reported cost`
              : typeof run.spend_usd === "number"
                ? `$${Number(run.spend_usd).toFixed(4)} gateway spend`
                : ""
          const detail = [money, usage(run)].filter(Boolean).join(" · ")
          return `<article class="admin-row">
          <span>${escapeHtml(when)}</span>
          <code>${escapeHtml(run.container)}</code>
          <span>${run.external ? "actor" : "native"} <code>${escapeHtml(run.actor)}</code></span>
          ${grade}
          <span>${escapeHtml(run.source)}${run.label ? ` · ${escapeHtml(run.label)}` : ""}</span>
          ${detail ? `<span>${escapeHtml(detail)}</span>` : ""}
          ${run.author_user_id ? `<span>by <code>${escapeHtml(run.author_user_id)}</code></span>` : ""}
        </article>`
        })
        .join("")
    : `<p class="muted">No runs recorded yet. Graded outcomes and unattended runs appear here as the team's actors work.</p>`
}

document.getElementById("team-runs-filter")?.addEventListener("submit", (event) => {
  event.preventDefault()
  void loadTeamActorRuns()
})

let teamMcpLoad = 0

/**
 * The MCP gateway panel (S-MCPG4): connected clients at the team
 * endpoint (standing keys, and live run tokens with scope and
 * expiry; a live token can be revoked from here), the remote
 * registrations' configuration state, recent attested outcome
 * proposals, and the call audit. Read-mostly: policy still edits
 * through team objects, and description acknowledgements stay a
 * deliberate act (the CLI, or the account holder via the API).
 */
async function loadTeamMcp() {
  const gen = ++teamMcpLoad
  const result = await teamCall("/v1/mcp/clients", {})
  if (gen !== teamMcpLoad) return
  const msg = document.getElementById("team-mcp-msg")
  if (result.status !== 200) {
    msg.textContent = result.data.error ?? "Couldn’t load the MCP gateway view."
    return
  }
  msg.textContent = ""
  const data = result.data
  const keys = (data.standing_keys ?? []).filter((key) => !key.revoked)
  const tokens = data.run_tokens ?? []
  const clientRows = [
    ...keys.map(
      (key) =>
        `<article class="admin-row"><span class="pill">standing key</span><code>${escapeHtml(key.name)}</code><span>${escapeHtml(key.kind)} key · account holder identity, real team ACLs</span><span>created ${new Date(key.created_at).toLocaleString()}</span></article>`,
    ),
    ...tokens.map((token) => {
      const scope = [
        `container ${token.container}`,
        token.conversation_id ? `conversation ${token.conversation_id}` : "",
        token.session_id ? `run ${token.session_id}` : "",
        token.actor ? `actor ${token.actor}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
      const revoke =
        token.state === "live"
          ? `<button class="btn btn-ghost" type="button" data-mcp-revoke="${escapeHtml(token.id)}">Revoke</button>`
          : ""
      return `<article class="admin-row"><span class="pill${token.state === "live" ? "" : " pill-dim"}">run token · ${escapeHtml(token.state)}</span><code>${escapeHtml(token.id)}</code><span>${escapeHtml(scope)}</span><span>tools ${escapeHtml(token.tools.join(", "))}</span><span>expires ${new Date(token.expires_at).toLocaleString()}</span>${token.minter_user_id ? `<span>by <code>${escapeHtml(token.minter_user_id)}</code></span>` : ""}${revoke}</article>`
    }),
  ]
  document.getElementById("team-mcp-clients").innerHTML = clientRows.length
    ? clientRows.join("")
    : `<p class="muted">No MCP clients yet. A standing key connects from the Keys tab above; a hosted run connects with a run token (grist mcp token mint --gateway).</p>`
  document.querySelectorAll("[data-mcp-revoke]").forEach((button) => {
    button.addEventListener("click", () => void revokeMcpToken(button.getAttribute("data-mcp-revoke")))
  })
  const statusByKey = new Map(
    (data.description_status ?? []).map((row) => [`${row.container}/${row.name}`, row]),
  )
  const servers = data.servers ?? []
  document.getElementById("team-mcp-servers").innerHTML = servers.length
    ? servers
        .map((server) => {
          const status = statusByKey.get(`${server.container}/${server.name}`)
          const changed = (status?.tools ?? []).filter((tool) => tool.status === "changed")
          return `<article class="admin-row">
          <code>${escapeHtml(server.container)}/${escapeHtml(server.name)}</code>
          <span class="pill${server.configured ? "" : " pill-dim"}">${server.configured ? "configured" : "unconfigured"}</span>
          <span>${escapeHtml(server.note)}</span>
          ${changed.length ? `<span>description changed for ${changed.map((tool) => escapeHtml(tool.tool)).join(", ")}: calls paused at the team endpoint until acknowledged (POST /v1/mcp/servers/ack)</span>` : ""}
        </article>`
        })
        .join("")
    : `<p class="muted">No remote MCP server registrations. Local (stdio) registrations are brokered by the local endpoint only; the gateway brokers remote ones.</p>`
  const attested = data.attested ?? []
  document.getElementById("team-mcp-attested").innerHTML = attested.length
    ? attested
        .map(
          (row) => `<article class="admin-row">
          <span>${new Date(row.created_at).toLocaleString()}</span>
          <code>${escapeHtml(row.container)}</code>
          <span class="pill pill-dim">attested</span>
          ${row.actor ? `<span>actor <code>${escapeHtml(row.actor)}</code></span>` : ""}
          ${row.author_user_id ? `<span>by <code>${escapeHtml(row.author_user_id)}</code></span>` : ""}
          <span>${escapeHtml(row.content)}</span>
        </article>`,
        )
        .join("")
    : `<p class="muted">No attested proposals yet. A hosted outcome_propose lands here, never as a verified lesson.</p>`
  const audit = data.audit ?? []
  document.getElementById("team-mcp-audit").innerHTML = audit.length
    ? audit
        .map(
          (row) => `<article class="admin-row">
          <span>${new Date(row.at).toLocaleString()}</span>
          <code>${escapeHtml(row.tool)}</code>
          <span>${escapeHtml(row.caller)}${row.actor ? ` · actor ${escapeHtml(row.actor)}` : ""}</span>
          <span>${escapeHtml(row.effects_class)} · ${escapeHtml(row.status)} · ${row.duration_ms}ms</span>
          <code>${escapeHtml(row.args_hash.slice(0, 12))}…</code>
          <span>${escapeHtml(row.args_summary)}</span>
        </article>`,
        )
        .join("")
    : `<p class="muted">No MCP calls recorded yet.</p>`
}

async function revokeMcpToken(id) {
  if (!id) return
  const result = await teamCall("/v1/mcp/tokens/end", { id })
  const msg = document.getElementById("team-mcp-msg")
  if (result.status !== 200) {
    msg.textContent = result.data.error ?? "Couldn’t revoke that token."
    return
  }
  void loadTeamMcp()
}

async function loadModels() {
  const gen = ++modelsLoad
  const error = document.getElementById("dash-error")
  const response = await fetch("/v1/rung-models", { headers: await headers() })
  if (gen !== modelsLoad) return
  if (response.status !== 200) {
    fail(error, "Couldn’t load models. Sign in again.")
    return
  }
  const data = await response.json()
  renderModels(data.rungs ?? [])
}

function renderModels(rungs) {
  document.getElementById("model-rows").innerHTML = rungs
    .map(
      (row) => `
      <div class="model-row">
        <div class="model-row-head">
          <strong>${escapeHtml(row.label)}</strong>
          <code>${escapeHtml(row.rung)}</code>
          ${row.override ? `<span class="pill">custom</span>` : `<span class="pill pill-dim">default</span>`}
        </div>
        <p class="muted">Default <code>${escapeHtml(row.default.model)}</code></p>
        <input data-rung="${escapeHtml(row.rung)}" value="${escapeHtml(row.override ?? "")}"
          placeholder="${escapeHtml(row.default.model)}" autocomplete="off" spellcheck="false"
          aria-label="${escapeHtml(row.label)} model override" />
      </div>`,
    )
    .join("")
}

async function putRungModels(overrides) {
  const msg = document.getElementById("models-msg")
  msg.textContent = ""
  const response = await fetch("/v1/rung-models", {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...(await headers()) },
    body: JSON.stringify({ overrides }),
  })
  const data = await response.json().catch(() => ({}))
  if (response.status !== 200) {
    msg.textContent = data.error ?? "Couldn’t save models."
    return
  }
  renderModels(data.rungs ?? [])
  msg.textContent = "Saved."
}

function collectRungModels() {
  const overrides = {}
  for (const input of document.querySelectorAll("#model-rows input[data-rung]")) {
    const value = input.value.trim()
    overrides[input.getAttribute("data-rung")] = value ? value : null
  }
  return overrides
}

document.getElementById("models-form")?.addEventListener("submit", (event) => {
  event.preventDefault()
  void putRungModels(collectRungModels())
})

document.getElementById("models-reset")?.addEventListener("click", () => {
  const overrides = {}
  for (const input of document.querySelectorAll("#model-rows input[data-rung]")) {
    overrides[input.getAttribute("data-rung")] = null
  }
  void putRungModels(overrides)
})

let providerLoad = 0

async function loadProvider() {
  const gen = ++providerLoad
  const error = document.getElementById("dash-error")
  const status = document.getElementById("provider-status")
  const response = await fetch("/v1/provider", { headers: await headers() })
  if (gen !== providerLoad) return
  if (response.status !== 200) {
    fail(error, "Couldn’t load provider status. Sign in again.")
    return
  }
  const data = await response.json()
  if (data.provider) {
    const when = data.updatedAt ? ` · updated ${new Date(data.updatedAt).toLocaleDateString()}` : ""
    status.innerHTML = `Using your <strong>${escapeHtml(data.provider)}</strong> key${when}. Inference bills to your provider account.`
    document.getElementById("provider-remove").hidden = false
  } else if (data.team_key) {
    status.innerHTML = `Running on your team owner’s <strong>${escapeHtml(data.team_key.provider)}</strong> key (team ${escapeHtml(data.team_key.team_name)}) — inference bills to the owner’s provider account. You don’t need your own key.`
    document.getElementById("provider-remove").hidden = true
  } else {
    status.textContent = "No provider key attached — inference runs on Grist’s gateway key."
    document.getElementById("provider-remove").hidden = true
  }
}

document.getElementById("provider-select")?.addEventListener("change", (event) => {
  document.getElementById("provider-base-wrap").hidden = event.target.value !== "custom"
})

document.getElementById("provider-form")?.addEventListener("submit", async (event) => {
  event.preventDefault()
  const msg = document.getElementById("provider-msg")
  const provider = document.getElementById("provider-select").value
  const apiKey = document.getElementById("provider-key").value.trim()
  const baseURL = document.getElementById("provider-base").value.trim()
  if (!apiKey) {
    msg.textContent = "Paste your provider API key first."
    return
  }
  if (provider === "custom" && !baseURL) {
    msg.textContent = "A custom provider needs its base URL."
    return
  }
  msg.textContent = "Saving…"
  const body = { provider, api_key: apiKey }
  if (provider === "custom") body.base_url = baseURL
  const response = await fetch("/v1/provider", {
    method: "POST",
    headers: { ...(await headers()), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    msg.textContent = data.error ? `Couldn’t save: ${data.error}` : "Couldn’t save the key."
    return
  }
  document.getElementById("provider-key").value = ""
  msg.textContent = "Saved."
  void loadProvider()
})

document.getElementById("provider-remove")?.addEventListener("click", async () => {
  const msg = document.getElementById("provider-msg")
  msg.textContent = "Removing…"
  const response = await fetch("/v1/provider", { method: "DELETE", headers: await headers() })
  if (!response.ok) {
    msg.textContent = "Couldn’t remove the key."
    return
  }
  msg.textContent = "Removed — back on Grist’s gateway key."
  void loadProvider()
})

document.getElementById("copy-skill")?.addEventListener("click", async (event) => {
  const node = event.currentTarget
  const response = await fetch("/grist-skill.md")
  if (!response.ok) return
  const ok = await copyText(await response.text())
  if (!ok) return
  flashCopied(node)
})

async function signOutLocal() {
  localStorage.removeItem(KEY)
  state.admin = false
  state.sessionKnown = false
  if (state.auth) await signOut(state.auth)
  showAuthStep()
}

for (const node of document.querySelectorAll(".sign-out")) {
  node.addEventListener("click", async () => {
    await signOutLocal()
    history.pushState(null, "", "/")
    render()
  })
}

const NPM_INSTALL = "npm install -g grist-ai\ngrist"

const SKILLS_INSTALL = "npx skills add grist-ai/grist-skills"

const AGENT_PROMPT = `Use Grist for my coding tasks from now on. Grist is an agentic coding-harness CLI.

1. Install the Grist agent skill by running: npx skills add grist-ai/grist-skills (built for personal AI agents and agentic CLIs like Muse, OpenClaw, Hermes, and OpenCode). Read the installed skill file in full before doing anything else.
2. Install the CLI if it is missing: npm install -g grist-ai.
3. Ask me for my Grist API key if you do not have it (it starts with grist_sk_). Never print it, log it, or write it into any file — pass it via environment variable only.
4. For multi-step coding work (features, bug fixes, refactors across files), delegate to Grist exactly as the skill describes. Report back what changed, the branch name, test results, and cost.`

const COPIES = {
  npm: NPM_INSTALL,
  skills: SKILLS_INSTALL,
  agent: AGENT_PROMPT,
}

for (const node of document.querySelectorAll("[data-fold]")) {
  node.addEventListener("click", () => {
    const box = node.closest(".hero-install")
    if (!box) return
    const open = box.classList.toggle("is-open")
    node.setAttribute("aria-expanded", open ? "true" : "false")
    node.textContent = open ? "Show less" : "Read more"
  })
}

for (const node of document.querySelectorAll("[data-copy]")) {
  node.addEventListener("click", async () => {
    const key = node.getAttribute("data-copy") || "npm"
    const text = COPIES[key] || key
    const ok = await copyText(text)
    if (!ok) return
    flashCopied(node)
  })
}

function flashCopied(node) {
  node.dataset.copied = "true"
  const label = node.textContent
  node.textContent = "Copied"
  setTimeout(() => {
    delete node.dataset.copied
    node.textContent = label
  }, 1400)
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const field = document.createElement("textarea")
    field.value = text
    field.setAttribute("readonly", "")
    field.style.position = "fixed"
    field.style.left = "-9999px"
    document.body.appendChild(field)
    field.select()
    const ok = document.execCommand("copy")
    field.remove()
    return ok
  }
}

window.addEventListener("popstate", () => void render())
document.querySelectorAll('a[href^="/"]').forEach((link) => {
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const href = link.getAttribute("href")
    if (!href || href.startsWith("/v1") || href.startsWith("/download") || href.endsWith(".md") || href.endsWith(".dmg")) return
    event.preventDefault()
    history.pushState(null, "", href)
    void render()
  })
})

// Live GitHub star count in the nav. Fails silently — the link works regardless.
void (async () => {
  const node = document.getElementById("gh-star-count")
  if (!node) return
  try {
    const response = await fetch("https://api.github.com/repos/grist-ai/grist")
    if (!response.ok) return
    const data = await response.json()
    const n = data.stargazers_count
    if (typeof n !== "number") return
    node.textContent =
      n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : `${n}`
  } catch {
    /* leave the count blank */
  }
})()

await bootFirebase()
state.ready = true
await render()
