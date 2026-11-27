import { For, Show, Switch, Match } from "solid-js"
import { createQuery } from "@tanstack/solid-query"
import type { GristPostedItem } from "@opencode/client/promise"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"

/**
 * S-CONV2 — the conversation front door (spec §5.4).
 *
 * The conversation list is the primary navigation surface for a project:
 * stored conversations plus the read-side grouped one-session
 * conversations for pre-S-CONV1 sessions (S-CONV2 grouping in core — the
 * server derives them; nothing is backfilled or rewritten). Opening a
 * conversation shows its POSTED STREAM — the deliberate projection from
 * S-CONV1 (asks, results, outcomes, questions, files, lifecycle) with no
 * raw tool calls — plus "what was learned here" (the memory join) and the
 * linked sessions, which open into the unchanged session inspect view.
 * Scoped by the `directory` prop, like the memory browser.
 */
export function GristConversationList(props: {
  directory?: string
  label?: string
  onOpen: (conversationID: string) => void
  onNew: () => void
}) {
  const language = useLanguage()
  const sdk = useServerSDK()

  const query = createQuery(() => ({
    queryKey: ["grist-conversations", props.directory],
    enabled: !!props.directory,
    queryFn: () =>
      sdk.api.grist.conversation
        .list({ location: { directory: props.directory! } })
        .catch(() => ({ conversations: [] })),
  }))

  const conversations = () => query.data?.conversations ?? []

  return (
    <Show when={props.directory}>
      <section aria-label={language.t("grist.conversations.title")} class="flex min-h-0 flex-col gap-1">
        <div class="flex items-center justify-between">
          <h2 class="text-[13px] [line-height:var(--line-height-compact)] [font-weight:560]">
            {language.t("grist.conversations.title")}
            <Show when={props.label}>
              <span class="text-v2-text-text-muted"> · {props.label}</span>
            </Show>
          </h2>
          <button
            type="button"
            class="rounded-md px-1.5 py-0.5 text-[12px] [line-height:var(--line-height-compact)] hover:bg-v2-background-bg-layer-02"
            onClick={() => props.onNew()}
          >
            {language.t("grist.conversations.new")}
          </button>
        </div>
        <Show
          when={!query.isLoading}
          fallback={
            <div class="px-2 py-1 text-[12px] text-v2-text-text-muted">{language.t("grist.conversations.loading")}</div>
          }
        >
          <Show
            when={conversations().length > 0}
            fallback={
              <div class="px-2 py-1 text-[12px] text-v2-text-text-muted">{language.t("grist.conversations.empty")}</div>
            }
          >
            <For each={conversations()}>
              {(conversation) => (
                <button
                  type="button"
                  class="flex w-full items-start gap-2 rounded-md px-2 py-1 text-left hover:bg-v2-background-bg-hover"
                  onClick={() => props.onOpen(conversation.id)}
                >
                  <div class="flex min-w-0 flex-1 flex-col">
                    <span class="truncate text-[13px] [line-height:var(--line-height-compact)]">
                      {conversation.title || language.t("grist.conversations.untitled")}
                    </span>
                    <span class="text-[11px] [line-height:var(--line-height-compact)] text-v2-text-text-muted">
                      {language.t(`grist.conversations.status.${conversation.status}`)} ·{" "}
                      {language.plural("grist.conversations.sessions", conversation.sessionIDs.length)} ·{" "}
                      {new Date(conversation.time.updated).toLocaleDateString()}
                    </span>
                  </div>
                </button>
              )}
            </For>
          </Show>
        </Show>
      </section>
    </Show>
  )
}

export function GristConversationView(props: {
  directory: string
  conversationID: string
  onBack: () => void
  onOpenSession: (sessionID: string) => void
  onContinue: (conversationID: string) => void
}) {
  const language = useLanguage()
  const sdk = useServerSDK()

  const query = createQuery(() => ({
    queryKey: ["grist-conversation", props.directory, props.conversationID],
    queryFn: () =>
      sdk.api.grist.conversation
        .show({ id: props.conversationID, location: { directory: props.directory } })
        .catch(() => undefined),
  }))

  const view = () => query.data

  return (
    <section aria-label={language.t("grist.conversations.title")} class="flex min-h-0 flex-col gap-3">
      <div class="flex items-center gap-2">
        <button
          type="button"
          class="rounded-md px-1.5 py-0.5 text-[12px] [line-height:var(--line-height-compact)] hover:bg-v2-background-bg-layer-02"
          onClick={() => props.onBack()}
        >
          {language.t("grist.conversations.back")}
        </button>
        <Show when={view()}>
          {(data) => (
            <>
              <h2 class="min-w-0 flex-1 truncate text-[13px] [line-height:var(--line-height-compact)] [font-weight:560]">
                {data().conversation.title || language.t("grist.conversations.untitled")}
              </h2>
              <span class="text-[11px] [line-height:var(--line-height-compact)] text-v2-text-text-muted">
                {language.t(`grist.conversations.status.${data().conversation.status}`)}
              </span>
              <button
                type="button"
                class="rounded-md px-1.5 py-0.5 text-[12px] [line-height:var(--line-height-compact)] hover:bg-v2-background-bg-layer-02"
                onClick={() => props.onContinue(data().conversation.id)}
              >
                {language.t("grist.conversations.continue")}
              </button>
            </>
          )}
        </Show>
      </div>
      <Show
        when={view()}
        fallback={
          <div class="px-2 py-1 text-[12px] text-v2-text-text-muted">{language.t("grist.conversations.loading")}</div>
        }
      >
        {(data) => (
          <>
            <Show
              when={data().stream.length > 0}
              fallback={
                <div class="px-2 py-1 text-[12px] text-v2-text-text-muted">
                  {language.t("grist.conversations.streamEmpty")}
                </div>
              }
            >
              <div class="flex flex-col gap-2">
                <For each={data().stream}>{(item) => <PostedItem item={item} />}</For>
              </div>
            </Show>
            <div class="flex flex-col gap-1">
              <h3 class="text-[13px] [line-height:var(--line-height-compact)] [font-weight:560]">
                {language.t("grist.conversations.sessionsTitle")}
              </h3>
              <For each={data().conversation.sessionIDs}>
                {(sessionID) => (
                  <div class="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-v2-background-bg-hover">
                    <span class="min-w-0 flex-1 truncate text-[12px] [line-height:var(--line-height-compact)] text-v2-text-text-muted">
                      {sessionID}
                    </span>
                    <button
                      type="button"
                      class="rounded-md px-1.5 py-0.5 text-[12px] [line-height:var(--line-height-compact)] hover:bg-v2-background-bg-layer-02"
                      onClick={() => props.onOpenSession(sessionID)}
                    >
                      {language.t("grist.conversations.openSession")}
                    </button>
                  </div>
                )}
              </For>
            </div>
            <div class="flex flex-col gap-1">
              <h3 class="text-[13px] [line-height:var(--line-height-compact)] [font-weight:560]">
                {language.t("grist.conversations.learned")}
              </h3>
              <Show
                when={data().memory.length > 0}
                fallback={
                  <div class="px-2 py-1 text-[12px] text-v2-text-text-muted">
                    {language.t("grist.conversations.learnedEmpty")}
                  </div>
                }
              >
                <For each={data().memory}>
                  {(record) => (
                    <div class="flex flex-col rounded-md px-2 py-1">
                      <span class="text-[13px] [line-height:var(--line-height-compact)]">{record.content}</span>
                      <span class="text-[11px] [line-height:var(--line-height-compact)] text-v2-text-text-muted">
                        {language.t(`grist.memory.outcome.${record.outcome}`)} ·{" "}
                        {new Date(record.createdAt).toLocaleDateString()}
                      </span>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}

/** One posted-stream entry. Only the deliberate S-CONV1 subset reaches this component. */
function PostedItem(props: { item: GristPostedItem }) {
  const language = useLanguage()
  const item = () => props.item
  return (
    <Switch>
      <Match when={item().kind === "user"}>
        <div class="rounded-md bg-v2-background-bg-layer-02 px-2 py-1 text-[13px] [line-height:var(--line-height-base)] whitespace-pre-wrap">
          {item().text}
        </div>
      </Match>
      <Match when={item().kind === "message"}>
        <div class="px-2 py-1 text-[13px] [line-height:var(--line-height-base)] whitespace-pre-wrap">{item().text}</div>
      </Match>
      <Match when={item().kind === "outcome"}>
        <div class="px-2 py-1 text-[12px] [line-height:var(--line-height-compact)] text-v2-text-text-muted">
          {language.t(`grist.conversations.outcome.${item().status}`)}
        </div>
      </Match>
      <Match when={item().kind === "question"}>
        <div class="flex flex-col rounded-md bg-v2-background-bg-layer-02 px-2 py-1">
          <span class="text-[12px] [line-height:var(--line-height-compact)] [font-weight:560]">
            {language.t("grist.conversations.question")}
          </span>
          <Show when={item().reason}>
            <span class="text-[13px] [line-height:var(--line-height-compact)]">{item().reason}</span>
          </Show>
        </div>
      </Match>
      <Match when={item().kind === "files"}>
        <div class="flex flex-col px-2 py-1">
          <span class="text-[12px] [line-height:var(--line-height-compact)] text-v2-text-text-muted">
            {language.t("grist.conversations.files")}
          </span>
          <For each={item().files ?? []}>
            {(file) => (
              <span class="truncate text-[12px] [line-height:var(--line-height-compact)] text-v2-text-text-muted">
                {file}
              </span>
            )}
          </For>
        </div>
      </Match>
      <Match when={item().kind === "lifecycle"}>
        <div class="px-2 py-1 text-[12px] [line-height:var(--line-height-compact)] text-v2-text-text-muted">
          {item().event}
        </div>
      </Match>
    </Switch>
  )
}
