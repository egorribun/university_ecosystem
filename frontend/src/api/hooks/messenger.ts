/**
 * @fileoverview SSR-safe queryOptions factories for /messenger chat data.
 *
 * Extracted as a queryOptions factory mirroring the events.ts, news.ts,
 * schedule.ts, users.ts and sessions.ts pattern.
 *
 * `/messenger` routes use `ssr: 'data-only'`: SSR renders the route shell
 * but no loader prefetch fires, so chat data loads client-side after
 * hydration via React Query. Chat lists expose user-private relationship
 * state, so `/messenger` responses carry `Cache-Control: no-store` and
 * `Vary: Cookie` (injected in `frontend/src/server.ts`) and browsers or
 * intermediaries never cache SSR responses with per-user state.
 *
 * Cache identity: queryKey tuples are shared with useMessengerController.ts
 * and MessengerContext.tsx:
 *  - chats list: `["chats"]`
 *  - single chat: `["chats", chatId]`
 *  - messages: `["messages", chatId]`
 *
 * SSR cookie forwarding: when `ssr: 'data-only'` is annotated on the
 * route, this factory is NOT consumed by a loader (privacy posture per
 * #2). Client-side React Query fires the actual chat/message
 * fetches post-hydration via `withCredentials: true` axios cookie chain.
 * The factory's `queryFn` would work in SSR context too (via
 * AsyncLocalStorage cookie forwarding), but we intentionally do not
 * prefetch chat data server-side — privacy gate.
 *
 * Usage:
 *
 * ```ts
 * // Hook (component-side consumer — useMessengerController.ts)
 * useQuery({
 *   ...chatsQueryOptions(queryClient),
 *   enabled: !!user,
 * })
 *
 * useQuery({
 *   ...chatQueryOptions(chatId),
 *   enabled: !!chatId && !chats.some((c) => c.id === chatId),
 * })
 *
 * useQuery({
 *   ...messagesQueryOptions(selectedChatId),
 *   enabled: !!selectedChatId,
 * })
 * ```
 */
import type { QueryClient, QueryFunctionContext } from "@tanstack/react-query"
import { isAxiosError } from "axios"

import {
  chatApi,
  type Chat,
  type ChatsListResponse,
  type MessagesListResponse,
  type Reactor,
} from "@/api/chat"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { defaultQueryRetryDelay, shouldRetryQuery } from "./queryRetry"

// QueryKeys — shared with the controller and MessengerContext.tsx, which
// already carries the `enabled` gate.

/**
 * QueryKey for the chat list (GET /chats). Stable across SSR + browser
 * paths.
 */
export const chatsQueryKey = ["chats"] as const
export type ChatsQueryKey = typeof chatsQueryKey

/**
 * QueryKey for a single chat by id (GET /chats/:id). Used by the detail
 * route + the useMessengerController fallback when activeChat isn't in
 * the list (e.g., direct URL navigation to a chat the user has access
 * to but hasn't paginated to yet).
 */
export const chatQueryKey = (chatId: string) => ["chats", chatId] as const
export type ChatQueryKey = ReturnType<typeof chatQueryKey>

/**
 * QueryKey for a chat's message list (GET /chats/:id/messages). Used by
 * ChatWindow + the active-chat selection effect in useMessengerController.
 */
export const messagesQueryKey = (chatId: string) => ["messages", chatId] as const
export type MessagesQueryKey = ReturnType<typeof messagesQueryKey>

// Kept in sync with the controller's useQuery defaults so the
// factory refactor is a pure code-shape change (no behavioural drift).
const QUERY_STALE_TIME_MS = 30_000
const QUERY_GC_TIME_MS = 5 * 60_000

export const CHAT_LIST_PAGE_SIZE = 20

/**
 * Refresh only the already loaded extent, using fresh server cursors throughout.
 * Keep the flat cache envelope shared by the shell, realtime and route callers;
 * retaining old tail rows here would also retain conversations removed on the server.
 */
export async function fetchLoadedChats(
  queryClient: QueryClient,
  signal?: AbortSignal
): Promise<ChatsListResponse> {
  const current = queryClient.getQueryData<ChatsListResponse>(chatsQueryKey)
  const loadedCount = Array.isArray(current?.items) ? current.items.length : 0
  const pageCount = Math.max(1, Math.ceil(loadedCount / CHAT_LIST_PAGE_SIZE))
  // Preserve the existing first-page transport contract, including the optional
  // badge providers' fail-closed handling of malformed envelopes.
  if (pageCount === 1) return chatApi.getChats(undefined, CHAT_LIST_PAGE_SIZE, signal)
  const cache = queryClient.getQueryCache()
  const query = cache.find({ queryKey: chatsQueryKey, exact: true })
  const ownsSession = captureSessionEpoch()
  const ownsRefresh = () =>
    query !== undefined &&
    cache.find({ queryKey: chatsQueryKey, exact: true }) === query &&
    ownsSession() &&
    !signal?.aborted
  const items = new Map<string, Chat>()
  const visited = new Set<string>()
  let cursor: string | undefined
  let page: ChatsListResponse = { items: [], has_more: false, next_cursor: null }
  for (let index = 0; index < pageCount; index += 1) {
    if (!ownsRefresh()) throw new Error("Chat list request was cancelled")
    page = await chatApi.getChats(cursor, CHAT_LIST_PAGE_SIZE, signal)
    if (!ownsRefresh()) throw new Error("Chat list request was cancelled")
    if (!Array.isArray(page.items)) throw new Error("Chat list page is invalid")
    for (const chat of page.items) {
      if (!items.has(chat.id)) items.set(chat.id, chat)
    }
    if (!page.has_more) break
    const next = page.next_cursor
    if (!next || visited.has(next)) throw new Error("Chat list cursor did not advance")
    visited.add(next)
    cursor = next
  }
  return { ...page, items: [...items.values()] }
}

/**
 * Pure factory for the `GET /chats` query.
 *
 * Pass the consuming QueryClient to refresh its already loaded extent. The
 * optional argument preserves the standalone first-page factory contract.
 *
 * Used by `useMessengerController` (spread + enabled gate). Matches
 * MessengerContext.tsx, which already gates
 * its own chat-list query via `enabled: isAuth`. The factory itself does
 * NOT include an `enabled` gate — that's the consumer's responsibility
 * (mirrors sessions.ts pattern: factory exports core options,
 * consumer adds `enabled: ...`).
 *
 * SSR-safety: queryFn delegates to `chatApi.getChats` (axios via
 * `@/api/client`). Under Node SSR (`ssr: 'data-only'` routes), this
 * factory would work via cookie forwarding — but messenger
 * routes intentionally do NOT call `ensureQueryData(chatsQueryOptions())`
 * in their loaders (privacy posture).
 */
export const chatsQueryOptions = (queryClient?: QueryClient) => ({
  queryKey: chatsQueryKey,
  queryFn: async ({ signal }: QueryFunctionContext<ChatsQueryKey>): Promise<ChatsListResponse> => {
    return queryClient
      ? fetchLoadedChats(queryClient, signal)
      : chatApi.getChats(undefined, CHAT_LIST_PAGE_SIZE, signal)
  },
  staleTime: QUERY_STALE_TIME_MS,
  gcTime: QUERY_GC_TIME_MS,
  networkMode: "online" as const,
  retry: shouldRetryQuery(2),
  retryDelay: defaultQueryRetryDelay,
})

/**
 * Pure factory for the `GET /chats/:id` query.
 *
 * Consumer (useMessengerController) adds an additional gate beyond `enabled:
 * !!chatId` to skip the fetch when the chat is already in the cached list:
 *
 * ```ts
 * useQuery({
 *   ...chatQueryOptions(chatId),
 *   enabled: !!chatId && !chats.some((c) => c.id === chatId),
 *   retry: false,
 * })
 * ```
 *
 * The consumer's `retry: false` override exists because a chat-not-found should surface
 * quickly without exponential backoff. We expose retry: 2 default in the
 * factory because that's the codebase convention; consumers override.
 */
/**
 * True when the server says this user may no longer see the chat: 403 after removal,
 * 404 after deletion. A cached copy must then be replaced, not kept, because React
 * Query keeps the last data on error and that data may be restored from IndexedDB.
 * Network failures and 5xx keep the cache, so offline reading still works.
 */
export function deniesChatAccess(error: unknown): boolean {
  if (!isAxiosError(error)) return false
  const status = error.response?.status
  return status === 403 || status === 404
}

export const chatQueryOptions = (
  chatId: string | undefined,
  onDenied?: (chatId: string) => void
) => ({
  queryKey: chatQueryKey(chatId ?? ""),
  queryFn: async ({ signal }: QueryFunctionContext<ChatQueryKey>): Promise<Chat | null> => {
    if (!chatId) {
      // Defensive — `enabled: !!chatId` in the consumer prevents this from
      // firing, but if a caller forgets the gate this throws cleanly
      // rather than hitting `chatApi.getChat("")` and producing a 404.
      throw new Error("chatId required")
    }
    try {
      return await chatApi.getChat(chatId, signal)
    } catch (error) {
      if (!deniesChatAccess(error)) throw error
      onDenied?.(chatId)
      return null
    }
  },
  staleTime: QUERY_STALE_TIME_MS,
  gcTime: QUERY_GC_TIME_MS,
  networkMode: "online" as const,
  retry: shouldRetryQuery(2),
  retryDelay: defaultQueryRetryDelay,
})

/**
 * QueryKey for the reactor list of one message+emoji
 * (GET /chats/:id/messages/:mid/reactions?emoji=). On-demand: fetched only when a
 * ReactionPill popover opens (hover desktop / long-press mobile), NOT bundled into
 * the message list. Keyed by all three so each emoji's reactor list caches
 * independently.
 */
export const reactorsQueryKey = (chatId: string, messageId: string, emoji: string) =>
  ["reactors", chatId, messageId, emoji] as const
export type ReactorsQueryKey = ReturnType<typeof reactorsQueryKey>

/**
 * Pure factory for one message+emoji's reactor list. The consumer
 * (ReactionPill) adds `enabled: isOpen && !!chatId` so the fetch only fires while
 * the popover is open. A self-toggle updates the count optimistically (separate
 * query key) but not this list — it self-heals on the next stale-open (staleTime
 * 30 s), acceptable for supplementary identity info.
 */
export const reactorsQueryOptions = (chatId: string, messageId: string, emoji: string) => ({
  queryKey: reactorsQueryKey(chatId, messageId, emoji),
  queryFn: async ({ signal }: QueryFunctionContext<ReactorsQueryKey>): Promise<Reactor[]> => {
    return chatApi.getReactors(chatId, messageId, emoji, signal)
  },
  staleTime: QUERY_STALE_TIME_MS,
  gcTime: QUERY_GC_TIME_MS,
  networkMode: "online" as const,
  retry: shouldRetryQuery(2),
  retryDelay: defaultQueryRetryDelay,
})

/**
 * Pure factory for the `GET /chats/:id/messages` query.
 *
 * Used by useMessengerController (spread + enabled gate). The consumer's
 * `enabled: !!selectedChatId` gate is preserved as-is.
 *
 * The queryFn has a defensive fallback returning
 * `{ items: [], has_more: false, next_cursor: null }` when chatId was
 * absent — this factory keeps the same behaviour for cache stability
 * (React Query would otherwise see undefined results and refetch eagerly).
 */
export const messagesQueryOptions = (chatId: string | null) => ({
  queryKey: messagesQueryKey(chatId ?? ""),
  queryFn: async ({
    signal,
  }: QueryFunctionContext<MessagesQueryKey>): Promise<MessagesListResponse> => {
    if (!chatId) {
      // Defensive — `enabled: !!chatId` gates the fetch; this branch only
      // fires if a caller forgets the gate. Returns the same
      // shape (return empty list instead of throwing).
      return { items: [], has_more: false, next_cursor: null }
    }
    return chatApi.getMessages(chatId, undefined, 50, signal)
  },
  staleTime: QUERY_STALE_TIME_MS,
  gcTime: QUERY_GC_TIME_MS,
  networkMode: "online" as const,
  retry: shouldRetryQuery(2),
  retryDelay: defaultQueryRetryDelay,
})
