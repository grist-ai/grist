import { ScrollView } from "@opencode/ui/scroll-view"
import { createMediaQuery } from "@solid-primitives/media"
import { createMemo, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { createHomeController } from "./model"
import { createHomeProjectsController } from "./projects/controller"
import { HomeUtilityNav } from "./projects/view"
import { HomeProjects } from "./projects/region"
import { createHomeScrollController } from "./scroll"
import { createHomeSessionSearchController } from "./sessions/search"
import { createHomeSessionsController } from "./sessions/controller"
import { HomeSessions } from "./sessions/region"
import { GristCodeMapCard } from "@/grist/code-map-card"
import { GristConversationList, GristConversationView } from "@/grist/conversations"
import { GristMemoryBrowser } from "@/grist/memory-browser"
import { GristReviewQueue } from "@/grist/review-queue"
import { GristThreadSidebar } from "@/grist/thread-sidebar"
import { ServerProvider } from "@/runtime/server/current"

export function Home() {
  const mobile = createMediaQuery("(max-width: 767px)")
  const home = createHomeController()
  const projects = createHomeProjectsController(home)
  const sessions = createHomeSessionsController(home)
  const search = createHomeSessionSearchController(home, sessions)
  const scroll = createHomeScrollController(sessions.data.groups)
  const threadSessions = createMemo(() => sessions.data.groups().flatMap((group) => group.sessions.map((record) => record.session)))
  const threadWorktreeDirs = createMemo(() => [...new Set(sessions.data.records().flatMap((record) => record.project.sandboxes ?? []))])
  // D5 surfaces scope: the most recently active thread's project directory.
  const gristSurface = createMemo(() => {
    const latest = threadSessions().toSorted((a, b) => b.time.updated - a.time.updated)[0]
    if (!latest) return undefined
    const directory = latest.location.directory
    return { directory, label: directory.split("/").filter(Boolean).at(-1) ?? directory }
  })
  const openThread = (sessionID: string) => {
    const session = threadSessions().find((candidate) => candidate.id === sessionID)
    if (session) sessions.session.open(session)
  }
  // S-CONV2 front door: the main column leads with conversations; selecting
  // one swaps the sessions region for the conversation view (posted stream,
  // learned memory, linked sessions). Sessions stay one click down and open
  // through the exact same path as everywhere else on Home.
  const [conversation, setConversation] = createStore<{ selectedID: string | undefined }>({
    selectedID: undefined,
  })
  const openConversationSession = (sessionID: string) => {
    const known = threadSessions().find((candidate) => candidate.id === sessionID)
    if (known) return sessions.session.open(known)
    void sessions.session.lookup(sessionID).then((record) => {
      if (record) sessions.session.open(record.session)
    })
  }
  const newConversation = () => {
    const conn = home.server.focused()
    const surface = gristSurface()
    const ctx = home.server.focusedContext()
    if (!conn || !surface || !ctx) return
    void ctx.sdk.api.grist.conversation
      .create({ location: { directory: surface.directory } })
      .then((created) => home.project.openProjectNewSession(conn, surface.directory, created.id))
      .catch(() => undefined)
  }
  const continueConversation = (conversationID: string) => {
    const conn = home.server.focused()
    const surface = gristSurface()
    if (!conn || !surface) return
    home.project.openProjectNewSession(conn, surface.directory, conversationID)
  }
  return (
    <div
      data-slot="home-panel"
      class={`
        mx-[var(--shell-inline-inset,8px)] mb-[var(--shell-bottom-inset,8px)] mt-[var(--shell-top-inset,8px)] flex min-h-0 flex-1 flex-col self-stretch overflow-hidden
        bg-v2-background-bg-base
      `}
    >
      <Show when={mobile()}>
        <div class="relative z-40 -mb-3 shrink-0 px-3 pt-3">
          <HomeProjects projects={projects} scroll={scroll} dropdown />
        </div>
      </Show>
      <ScrollView
        class="min-h-0 flex-1 [container-type:size]"
        thumbContainer={scroll.viewport.thumbTrack()}
        thumbHoverTarget={scroll.viewport.hoverTarget()}
        viewportRef={scroll.viewport.setViewport}
        onScroll={(event) => scroll.viewport.update(event.currentTarget.scrollTop)}
        onWheel={scroll.viewport.containOuterWheel}
      >
        <div
          class={`
            mx-auto grid min-h-full w-full max-w-[1080px] grid-rows-[auto_minmax(0,1fr)] gap-4 px-3
            max-md:grid-rows-[minmax(0,1fr)] lg:grid-cols-[280px_minmax(0,720px)] lg:grid-rows-1 lg:gap-8 lg:px-6
          `}
        >
          <Show when={!mobile()}>
            <div class="flex min-h-0 flex-col gap-6">
              <HomeProjects projects={projects} scroll={scroll} />
              <GristThreadSidebar sessions={threadSessions()} worktreeDirs={threadWorktreeDirs()} onOpen={openThread} />
              <GristReviewQueue sessions={threadSessions()} onOpen={openThread} />
              {/* The D5 surfaces call useServerSDK, which requires the current-server
                  context. Home renders outside any ServerProvider, so give them the
                  focused server's provider (same pattern as the new-session route). */}
              <Show when={home.server.focused()} keyed>
                {(conn) => (
                  <ServerProvider conn={conn}>
                    <GristMemoryBrowser directory={gristSurface()?.directory} label={gristSurface()?.label} />
                    <GristCodeMapCard directory={gristSurface()?.directory} label={gristSurface()?.label} />
                  </ServerProvider>
                )}
              </Show>
            </div>
          </Show>
          <div class="flex min-h-0 flex-col gap-4">
            <Show when={home.server.focused()} keyed>
              {(conn) => (
                <ServerProvider conn={conn}>
                  <Show
                    when={conversation.selectedID}
                    fallback={
                      <GristConversationList
                        directory={gristSurface()?.directory}
                        label={gristSurface()?.label}
                        onOpen={(id) => setConversation("selectedID", id)}
                        onNew={newConversation}
                      />
                    }
                  >
                    {(selectedID) => (
                      <Show when={gristSurface()?.directory}>
                        {(directory) => (
                          <GristConversationView
                            directory={directory()}
                            conversationID={selectedID()}
                            onBack={() => setConversation("selectedID", undefined)}
                            onOpenSession={openConversationSession}
                            onContinue={continueConversation}
                          />
                        )}
                      </Show>
                    )}
                  </Show>
                </ServerProvider>
              )}
            </Show>
            <Show when={!conversation.selectedID}>
              <HomeSessions sessions={sessions} search={search} scroll={scroll} />
            </Show>
          </div>
        </div>
      </ScrollView>
      <div class="hidden shrink-0 px-3 py-2 md:block lg:hidden">
        <HomeUtilityNav
          class="flex"
          onOpenSettings={projects.utility.settings}
          onOpenHelp={projects.utility.help}
          language={projects.copy.language}
        />
      </div>
    </div>
  )
}
