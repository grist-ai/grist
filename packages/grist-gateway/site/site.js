// Grist site — copy buttons, scroll reveal, footer year, live GitHub stars. No framework.
document.querySelectorAll("[data-copy], [data-copy-target]").forEach((button) => {
  button.addEventListener("click", async () => {
    const target = button.getAttribute("data-copy-target")
    const text = target
      ? (document.getElementById(target)?.textContent ?? "").trim()
      : (button.getAttribute("data-copy") ?? "")
    try {
      await navigator.clipboard.writeText(text)
      const original = button.textContent
      button.textContent = "copied"
      setTimeout(() => (button.textContent = original), 1400)
    } catch {
      button.textContent = text
    }
  })
})

const year = document.getElementById("year")
if (year) year.textContent = String(new Date().getFullYear())

if ("IntersectionObserver" in window) {
  const observer = new IntersectionObserver(
    (entries) => entries.forEach((entry) => entry.isIntersecting && entry.target.classList.add("in")),
    { threshold: 0.12 },
  )
  document.querySelectorAll(".reveal").forEach((el) => observer.observe(el))
} else {
  document.querySelectorAll(".reveal").forEach((el) => el.classList.add("in"))
}

// Live GitHub star count for grist-ai/grist. If the fetch fails (offline,
// rate limit), the chip simply keeps its "star" label.
const starEls = document.querySelectorAll("[data-gh-stars]")
if (starEls.length) {
  fetch("https://api.github.com/repos/grist-ai/grist", { headers: { Accept: "application/vnd.github+json" } })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error("github"))))
    .then((d) => {
      const n = d.stargazers_count
      if (typeof n !== "number") return
      const label = n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : String(n)
      starEls.forEach((el) => (el.textContent = label))
    })
    .catch(() => {})
}

// Hero board: the run card cycles its steps (Recall, Route, Verify, Land)
// until the visitor picks one. It only runs while on screen, and never
// auto-cycles for reduced-motion visitors.
document.querySelectorAll("[data-runcard]").forEach((card) => {
  const tabs = [...card.querySelectorAll(".run-tab")]
  const panes = [...card.querySelectorAll(".run-pane")]
  const bars = [...card.querySelectorAll(".run-progress span")]
  let current = 0
  let paused = false
  const show = (i) => {
    current = i
    tabs.forEach((t, j) => t.classList.toggle("is-on", j === i))
    panes.forEach((p, j) => p.classList.toggle("is-on", j === i))
    bars.forEach((b, j) => b.classList.toggle("is-on", j === i))
  }
  tabs.forEach((tab, i) =>
    tab.addEventListener("click", () => {
      paused = true
      show(i)
    }),
  )
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
  let timer
  const run = (on) => {
    clearInterval(timer)
    if (on && !paused) timer = setInterval(() => show((current + 1) % tabs.length), 2600)
  }
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => entries.forEach((e) => run(e.isIntersecting)), { threshold: 0.2 }).observe(card)
  } else {
    run(true)
  }
})
