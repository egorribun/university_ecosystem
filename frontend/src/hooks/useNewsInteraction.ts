import { useCallback, useEffect, useRef, useState } from "react"
import { isAxiosError } from "axios"
import api, { fetchAnonymousNewsInteractions, isValidAnonymousNewsCursor } from "@/api/client"
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
  replaceEqualDeep,
  type QueryKey,
  type InfiniteData,
} from "@tanstack/react-query"
import { useAuth } from "@/contexts/AuthContext"
import i18n from "@/i18n/config"
import { useAnonymousReadMode } from "@/api/hooks/news"
import { captureSessionEpoch } from "@/stores/sessionEpoch"

// Temporary comments have no server ID until the interactions query reconciles.
export const OPTIMISTIC_COMMENT_ID_PREFIX = "optimistic-"

/** Comments per request; prefer opaque server cursors with legacy offset fallback. */
export const NEWS_COMMENTS_PAGE_SIZE = 20

export type NewsComment = {
  id: string
  content: string
  user_id: string
  user_name: string
  created_at: string
}

export type NewsInteractions = {
  likes_count: number
  is_liked: boolean
  comments: NewsComment[]
  comments_count?: number
  next_cursor?: string | null
}

type NewsInteractionSummary = Pick<NewsInteractions, "likes_count" | "is_liked" | "comments_count">
// Optimistic inserts and deletes change the visible array and count, not what
// the server returned for this page. Keep the server's numbers with the page so
// paging (the next offset, and whether more remain) never follows the UI.
type InteractionPage = NewsInteractions & {
  serverCommentsLength?: number
  serverCommentsCount?: number
  isSummarySeed?: boolean
  /** Unconfirmed like toggles this page shows. A refetch drops them with the toggle. */
  pendingLikes?: string[]
  /** Unsent comments this page's count includes. A refetch drops them with that count. */
  pendingComments?: string[]
  /** When this page was requested, on the `readCount` clock. */
  askedAt?: number
}
/** A comment posted here. Until a page lists it, it is shown below the loaded ones. */
type SentComment = {
  comment: NewsComment
  confirmedAt?: number
  ownsSession: () => boolean
  /** While unsent: what was listed and counted when the post started. */
  before?: { ids: Set<string>; count?: number }
}
type CommentPageParam = number | { cursor: string; requiresCursor: boolean }
type InteractionPages = InfiniteData<InteractionPage, CommentPageParam> & {
  sent?: SentComment[]
}
type MutationOwner = { ownsSession: () => boolean }
/** What a write remembers for later: whose it is, on which article, and what was shown. */
type Write = MutationOwner & { queryKey: QueryKey; previous?: InteractionPages }

function requireCurrentSession(ownsSession: () => boolean) {
  if (!ownsSession()) throw new Error("News interaction session changed")
}

// Articles whose comments this session changed: a copy the service worker stored
// earlier would undo the change, so their reads go to the server.
const ownWrites = new Map<string, () => boolean>()

function recordOwnWrite(newsId: string, ownsSession: () => boolean) {
  if (ownsSession()) ownWrites.set(newsId, ownsSession)
}

// Numbers the page requests, to tell which were made after a post was confirmed.
let readCount = 0

// The server lists comments oldest first and breaks ties by id. One still being
// sent stays last: its time is this device's.
function inShownOrder(a: NewsComment, b: NewsComment) {
  const pending = (c: NewsComment) => Number(c.id.startsWith(OPTIMISTIC_COMMENT_ID_PREFIX))
  return (
    pending(a) - pending(b) ||
    Date.parse(a.created_at) - Date.parse(b.created_at) ||
    a.id.localeCompare(b.id)
  )
}

// A page asked for after the post was confirmed shows whether the comment still
// exists, once it reaches that far: to the end, or past the comment's place.
function isGone({ comment, confirmedAt }: SentComment, data: InteractionPages) {
  const last = data.pages.at(-1)
  // Unsent, or nothing read since the post was confirmed.
  if (!(last!.askedAt! > confirmedAt!)) return false
  return (
    nextCommentsPage(last!, data.pages, data.pageParams.at(-1)!) === undefined ||
    last!.comments.some((loaded) => inShownOrder(loaded, comment) > 0)
  )
}

// Each page repeats the summary; only the comments differ between pages. A
// comment sent from here follows the loaded ones until a page lists it.
function flattenInteractions(data: InteractionPages): NewsInteractions {
  const first = data.pages[0]
  const byId = new Map(data.pages.flatMap((page) => page.comments).map((c) => [c.id, c]))
  const sent = data.sent ?? []
  // A read may list a comment before its post is answered: each such copy stands
  // for one comment being sent.
  const taken = new Set(sent.map((entry) => entry.comment.id))
  const isListed = ({ comment, before }: SentComment) => {
    if (!before) return byId.has(comment.id)
    const copy = [...byId.values()].find(
      (c) =>
        !before.ids.has(c.id) &&
        !taken.has(c.id) &&
        c.user_id === comment.user_id &&
        c.content.trim() === comment.content.trim()
    )
    if (copy) taken.add(copy.id)
    return copy !== undefined
  }
  const below = sent
    .filter((entry) => !isListed(entry) && !isGone(entry, data))
    .map((entry) => entry.comment)
  return {
    likes_count: first?.likes_count ?? 0,
    is_liked: first?.is_liked ?? false,
    comments: [...[...byId.values()].sort(inShownOrder), ...below.sort(inShownOrder)],
    comments_count: first?.comments_count,
  }
}

function nextCommentsPage(
  lastPage: InteractionPage,
  _allPages: InteractionPage[],
  lastPageParam: CommentPageParam
): CommentPageParam | undefined {
  if (Object.hasOwn(lastPage, "next_cursor")) {
    return lastPage.next_cursor ? { cursor: lastPage.next_cursor, requiresCursor: true } : undefined
  }
  // Only the initial probe may fall back when an older server omits cursors.
  // Numeric page parameters also preserve already-loaded legacy cache entries.
  const lastOffset = typeof lastPageParam === "number" ? lastPageParam : 0
  const serverLength =
    lastPage.serverCommentsLength ??
    lastPage.comments.filter((comment) => !comment.id.startsWith(OPTIMISTIC_COMMENT_ID_PREFIX))
      .length
  const loaded = lastOffset + serverLength
  const total = lastPage.serverCommentsCount ?? lastPage.comments_count ?? loaded
  return serverLength > 0 && loaded < total ? loaded : undefined
}

function mapPages(
  data: InteractionPages,
  update: (page: InteractionPage) => InteractionPage
): InteractionPages {
  return {
    ...data,
    pages: data.pages.map(update),
  }
}

// A next page arrives together with the earlier pages as they were when it was
// asked for. Keep the ones shown now: a write may have changed them since. No
// fetch knows the comments sent from here, so the session's own stay too.
// TanStack applies this to the selected result too, which has no pages.
function keepShownPages(shown: unknown, fetched: unknown) {
  const current = shown as Partial<InteractionPages> | undefined
  let next = fetched as InteractionPages
  if (current?.pages && next.pages.length > current.pages.length) {
    next = { ...next, pages: [...current.pages, ...next.pages.slice(current.pages.length)] }
  }
  const sent = current?.sent?.filter((entry) => entry.ownsSession())
  if (sent?.length && !next.sent) next = { ...next, sent }
  return replaceEqualDeep(current, next)
}

function flipLike(page: InteractionPage): InteractionPage {
  return {
    ...page,
    is_liked: !page.is_liked,
    likes_count: page.is_liked ? Math.max(0, page.likes_count - 1) : page.likes_count + 1,
  }
}

function holdsComment(data: InteractionPages, commentId: string) {
  return (
    data.pages.some((page) => page.comments.some((comment) => comment.id === commentId)) ||
    (data.sent?.some((entry) => entry.comment.id === commentId) ?? false)
  )
}

function mapSent(
  data: InteractionPages,
  update: (sent: SentComment[]) => SentComment[]
): InteractionPages {
  return { ...data, sent: update(data.sent ?? []) }
}

// Rewrites one comment wherever it is listed.
function mapComment(
  data: InteractionPages,
  commentId: string,
  update: (comment: NewsComment) => NewsComment
): InteractionPages {
  const apply = (comment: NewsComment) => (comment.id === commentId ? update(comment) : comment)
  const pages = mapPages(data, (page) => ({ ...page, comments: page.comments.map(apply) }))
  return mapSent(pages, (sent) =>
    sent.map((entry) => ({ ...entry, comment: apply(entry.comment) }))
  )
}

// The count follows the comment: data that no longer holds it stays as it is.
function withoutComment(data: InteractionPages, commentId: string): InteractionPages {
  if (!holdsComment(data, commentId)) return data
  const loaded = flattenInteractions(data).comments.length
  const pages = mapPages(data, (page) => ({
    ...page,
    comments: page.comments.filter((c) => c.id !== commentId),
    comments_count: Math.max(0, (page.comments_count ?? loaded) - 1),
  }))
  return mapSent(pages, (sent) => sent.filter((entry) => entry.comment.id !== commentId))
}

// Takes back a comment that was never sent, and its place in the counts.
function withoutUnsent(data: InteractionPages, commentId: string): InteractionPages {
  const pages = mapPages(data, (page) =>
    page.pendingComments?.includes(commentId)
      ? {
          ...page,
          comments_count: page.comments_count! - 1,
          pendingComments: page.pendingComments.filter((id) => id !== commentId),
        }
      : page
  )
  return mapSent(pages, (sent) => sent.filter((entry) => entry.comment.id !== commentId))
}

// Puts a comment back on its page, unless a refetch has already returned it.
function withRestoredComment(
  data: InteractionPages,
  previous: InteractionPages,
  commentId: string
): InteractionPages {
  if (holdsComment(data, commentId) || !holdsComment(previous, commentId)) return data
  const loaded = flattenInteractions(data).comments.length
  const restored = previous.sent?.filter((entry) => entry.comment.id === commentId) ?? []
  return {
    ...mapSent(data, (sent) => [...sent, ...restored]),
    pages: data.pages.map((page, index) => {
      const removed = previous.pages[index]?.comments.filter((c) => c.id === commentId) ?? []
      return {
        ...page,
        comments: [...page.comments, ...removed],
        comments_count: (page.comments_count ?? loaded) + 1,
      }
    }),
  }
}

function interactionQueryKey(newsId: string, anonymous: boolean) {
  return anonymous
    ? (["news", newsId, "anonymous-interactions"] as const)
    : (["news", newsId, "interactions"] as const)
}

interface NewsInteractionOptions {
  /**
   * Summary already known from the news payload. It is shown at once, but it
   * never counts as a loaded comment list: the comments are always requested.
   */
  initialData?: Partial<NewsInteractionSummary>
  /** `false` keeps the summary only (feed cards show counts and never open comments). */
  loadComments?: boolean
  /** Reuse the detail page's mode so its summary seed stays in the same cache partition. */
  anonymousRead?: boolean
  language?: string
}

export function useNewsInteraction(newsId: string, options: NewsInteractionOptions = {}) {
  const queryClient = useQueryClient()
  const { user } = useAuth()
  const { anonymous: inferredAnonymous } = useAnonymousReadMode()
  const anonymous = options.anonymousRead ?? inferredAnonymous
  const queryKey = interactionQueryKey(newsId, anonymous)
  const seed = options.initialData
  const loadComments = options.loadComments
  const hasSeed = seed !== undefined
  const seedLikes = seed?.likes_count
  const seedComments = seed?.comments_count
  const seedIsLiked = seed?.is_liked
  const prevSeedRef = useRef<{
    newsId: string
    anonymous: boolean
    likes?: number
    comments?: number
    isLiked?: boolean
  } | null>(null)

  useEffect(() => {
    if (loadComments !== false || !hasSeed) {
      prevSeedRef.current = null
      return
    }
    const nextIsLiked = anonymous ? false : seedIsLiked
    const prev = prevSeedRef.current
    if (prev === null || prev.newsId !== newsId || prev.anonymous !== anonymous) {
      prevSeedRef.current = {
        newsId,
        anonymous,
        likes: seedLikes,
        comments: seedComments,
        isLiked: nextIsLiked,
      }
      return
    }
    if (
      prev.likes === seedLikes &&
      prev.comments === seedComments &&
      prev.isLiked === nextIsLiked
    ) {
      return
    }
    prevSeedRef.current = {
      newsId,
      anonymous,
      likes: seedLikes,
      comments: seedComments,
      isLiked: nextIsLiked,
    }
    queryClient.setQueryData<InteractionPages>(
      interactionQueryKey(newsId, anonymous),
      (current) =>
        current &&
        mapPages(current, (page) => {
          if (page.pendingLikes?.length || page.pendingComments?.length) return page
          return {
            ...page,
            ...(seedLikes !== undefined && { likes_count: seedLikes }),
            ...(seedComments !== undefined && { comments_count: seedComments }),
            ...(nextIsLiked !== undefined && { is_liked: nextIsLiked }),
          }
        })
    )
  }, [anonymous, hasSeed, loadComments, newsId, queryClient, seedComments, seedIsLiked, seedLikes])

  const interactionsQuery = useInfiniteQuery({
    queryKey,
    queryFn: async ({ pageParam, signal }) => {
      const pagination =
        typeof pageParam === "number" ? { offset: pageParam } : { cursor: pageParam.cursor }
      const cached = queryClient.getQueryData<InteractionPages>(queryKey)
      // Only a comment held beside the pages needs to know how old they are; an
      // unstamped read of unchanged comments keeps the cache as it was.
      const askedAt = cached?.sent?.length ? ++readCount : undefined
      const cachedPages = cached?.pages
      const requiresCursor =
        (typeof pageParam !== "number" && pageParam.requiresCursor) ||
        cachedPages?.some((page) => Object.hasOwn(page, "next_cursor")) === true
      let interactions: NewsInteractions
      if (anonymous) {
        const response = await fetchAnonymousNewsInteractions({
          id: newsId,
          language: options.language ?? i18n.language,
          limit: NEWS_COMMENTS_PAGE_SIZE,
          ...pagination,
          signal,
        })
        if (!response.ok) {
          throw new Error(`News interactions request failed with status ${response.status}`)
        }
        interactions = (await response.json()) as NewsInteractions
      } else {
        const headers: Record<string, string> = {}
        if (options.language) headers["Accept-Language"] = options.language
        if (ownWrites.get(newsId)?.()) headers["Cache-Control"] = "no-store"
        const response = await api.get<NewsInteractions>(`/news/${newsId}/interactions`, {
          ...(Object.keys(headers).length > 0 && { headers }),
          params: { limit: NEWS_COMMENTS_PAGE_SIZE, ...pagination },
          signal,
        })
        interactions = response.data
      }
      const hasCursor = Object.hasOwn(interactions, "next_cursor")
      if (
        (requiresCursor && !hasCursor) ||
        (hasCursor &&
          interactions.next_cursor !== null &&
          !isValidAnonymousNewsCursor(interactions.next_cursor))
      ) {
        throw new Error("News interactions cursor contract changed")
      }
      return {
        ...interactions,
        askedAt,
        serverCommentsLength: interactions.comments.length,
        serverCommentsCount: interactions.comments_count,
        isSummarySeed: false,
      }
    },
    initialPageParam: { cursor: "start", requiresCursor: false } as CommentPageParam,
    getNextPageParam: nextCommentsPage,
    select: (data) => ({
      interactions: flattenInteractions(data),
      commentsLoaded: data.pages.length > 0 && data.pages[0]?.isSummarySeed !== true,
    }),
    enabled: options.loadComments ?? true,
    staleTime: 30_000, // 30s cache — optimistic updates handle local state immediately
    // The seed is stale on purpose: a detail page mounted after a feed card must
    // still fetch the comments, which the summary does not contain.
    initialData: seed
      ? {
          pages: [
            {
              likes_count: seed.likes_count ?? 0,
              is_liked: anonymous ? false : (seed.is_liked ?? false),
              comments: [],
              comments_count: seed.comments_count ?? 0,
              serverCommentsLength: 0,
              isSummarySeed: true,
            },
          ],
          pageParams: [{ cursor: "start", requiresCursor: false } as CommentPageParam],
        }
      : undefined,
    initialDataUpdatedAt: 0,
    structuralSharing: keepShownPages,
    // Optimistic comments and edits must not survive as confirmed account data
    // in a persisted query snapshot while their request is unresolved.
    meta: { persist: false },
  })
  const interactions = interactionsQuery.data?.interactions
  const commentsStatus: "ready" | "loading" | "error" = interactionsQuery.data?.commentsLoaded
    ? "ready"
    : interactionsQuery.isError
      ? "error"
      : "loading"
  const fetchNextPage = interactionsQuery.fetchNextPage
  const refetch = interactionsQuery.refetch
  // The list has two fetches, a refresh of the loaded pages and a next page, and
  // TanStack cancels the one under way when the other starts. So each waits.
  const fetching = (key: QueryKey) => {
    const state = queryClient.getQueryState(key)
    if (state?.fetchStatus !== "fetching") return undefined
    return state.fetchMeta?.fetchMore ? "nextPage" : "refresh"
  }
  const joinFetch = (key: QueryKey) =>
    queryClient.refetchQueries({ queryKey: key }, { cancelRefetch: false })
  const latestPress = useRef<symbol>(undefined)
  // The article whose next page waits for a refresh: its button stays busy while
  // that refresh is running, not once it has failed or lost the connection.
  const [waitingOn, setWaitingOn] = useState<string>()
  const loadMoreComments = () => {
    const press = Symbol()
    latestPress.current = press
    const ownsSession = captureSessionEpoch()
    // A refresh is replacing the pages the next one is cut from: let it land.
    const refreshing = fetching(queryKey) === "refresh"
    setWaitingOn(refreshing ? newsId : undefined)
    void (async () => {
      if (refreshing) {
        await joinFetch(queryKey)
        // A later press has taken this one over.
        if (press !== latestPress.current) return
        setWaitingOn(undefined)
        // The reader may have signed out or left the article meanwhile.
        const open = queryClient.getQueryCache().find({ queryKey })?.isActive()
        if (!ownsSession() || !open) return
      }
      await fetchNextPage()
    })()
  }
  const retryComments = useCallback(() => {
    void refetch()
  }, [refetch])

  // Changes what is shown for one article. A failed write takes back only its own
  // change this way: putting an earlier snapshot back would also drop what arrived
  // since, such as a page that "show more" loaded or another pending write.
  const editCache = (key: QueryKey, edit: (current: InteractionPages) => InteractionPages) => {
    queryClient.setQueryData<InteractionPages>(key, (current) => current && edit(current))
  }
  const beginWrite = async (ownsSession: () => boolean): Promise<Write> => {
    const write = { ownsSession, queryKey }
    if (!ownsSession()) return write
    // A refresh under way would undo the optimistic change; a next page will not.
    if (fetching(queryKey) !== "nextPage") await queryClient.cancelQueries({ queryKey })
    if (!ownsSession()) return write
    return { ...write, previous: queryClient.getQueryData<InteractionPages>(queryKey) }
  }
  // Reads the loaded pages again. A next page the reader asked for lands first.
  const refreshAfter = async (write: Write | undefined) => {
    if (!write) return
    if (fetching(write.queryKey) === "nextPage") await joinFetch(write.queryKey)
    if (write.ownsSession()) void queryClient.invalidateQueries({ queryKey: write.queryKey })
  }

  const newestLikeRef = useRef("")
  const likeMutation = useMutation({
    networkMode: "always",
    meta: { persist: false },
    mutationFn: async ({ ownsSession }: MutationOwner) => {
      // An ambiguous network failure cannot safely be retried without a
      // server-bound session and durable idempotency. Let it reject so the UI
      // rolls back and the user is not told an unowned operation was queued.
      requireCurrentSession(ownsSession)
      const res = await api.post<{ is_liked?: boolean } | undefined>(`/news/${newsId}/like`)
      return res?.data?.is_liked
    },
    onMutate: async ({ ownsSession }) => {
      const write = await beginWrite(ownsSession)
      const likeId = crypto.randomUUID()
      newestLikeRef.current = likeId
      if (write.previous) {
        editCache(write.queryKey, (data) =>
          mapPages(data, (page) => ({
            ...flipLike(page),
            pendingLikes: page.pendingLikes?.concat(likeId) ?? [likeId],
          }))
        )
      }
      return { ...write, likeId }
    },
    onSuccess: (serverLiked, { ownsSession }, context) => {
      if (!ownsSession()) return
      recordOwnWrite(String(context.queryKey[1]), ownsSession)
      editCache(context.queryKey, (current) =>
        mapPages(current, (page) => {
          if (!page.pendingLikes?.includes(context.likeId)) return page
          // An older answer that arrives last knows nothing of the newer tap.
          const next =
            context.likeId === newestLikeRef.current &&
            page.pendingLikes.length === 1 &&
            typeof serverLiked === "boolean" &&
            page.is_liked !== serverLiked
              ? flipLike(page)
              : page
          return {
            ...next,
            pendingLikes: page.pendingLikes.filter((id) => id !== context.likeId),
          }
        })
      )
    },
    onError: (_err, _variables, context) => {
      if (context?.previous && context.ownsSession()) {
        const { likeId } = context
        editCache(context.queryKey, (data) =>
          mapPages(data, (page) =>
            page.pendingLikes?.includes(likeId)
              ? {
                  ...flipLike(page),
                  pendingLikes: page.pendingLikes.filter((id) => id !== likeId),
                }
              : page
          )
        )
      }
    },
    onSettled: (_data, _error, _variables, context) => void refreshAfter(context),
  })

  const commentMutation = useMutation({
    networkMode: "always",
    meta: { persist: false },
    mutationFn: async ({ content, ownsSession }: MutationOwner & { content: string }) => {
      requireCurrentSession(ownsSession)
      const res = await api.post<NewsComment>(`/news/${newsId}/comment`, { content })
      return res.data
    },
    onMutate: async ({ content, ownsSession }) => {
      const write = await beginWrite(ownsSession)
      const optimisticId = OPTIMISTIC_COMMENT_ID_PREFIX + crypto.randomUUID()
      if (write.previous) {
        // Optimistic comment
        const optimisticComment: NewsComment = {
          id: optimisticId,
          content,
          user_id: user?.id ?? "",
          user_name: user?.full_name || i18n.t("messenger:senderYou"),
          created_at: new Date().toISOString(),
        }
        editCache(write.queryKey, (data) => {
          const listed = flattenInteractions(data).comments
          const loaded = listed.length
          const before = {
            ids: new Set(listed.map((c) => c.id)),
            count: data.pages[0]!.serverCommentsCount,
          }
          const pages = mapPages(data, (page) => ({
            ...page,
            comments_count: (page.comments_count ?? loaded) + 1,
            pendingComments: page.pendingComments?.concat(optimisticId) ?? [optimisticId],
          }))
          return mapSent(pages, (sent) => [
            ...sent,
            { comment: optimisticComment, ownsSession, before },
          ])
        })
      }
      return { ...write, optimisticId }
    },
    // Listed at once: the refresh that would do it may fail or have to wait.
    onSuccess: (comment, { ownsSession }, context) => {
      if (ownsSession()) {
        const { optimisticId } = context
        const confirmedAt = readCount
        recordOwnWrite(String(context.queryKey[1]), ownsSession)
        editCache(context.queryKey, (data) => {
          const counted = data.sent?.find((entry) => entry.comment.id === optimisticId)
          const countBefore = counted?.before!.count ?? Number.NaN
          const listed = data.pages.some((page) => page.comments.some((c) => c.id === comment.id))
          // A read made while sending may have replaced the count that included
          // this comment with one from before the server stored it.
          const pages = mapPages(data, (page) => {
            const hasPending = page.pendingComments?.includes(optimisticId) ?? false
            const nextPending = hasPending
              ? page.pendingComments!.filter((id) => id !== optimisticId)
              : page.pendingComments
            if (!listed && !hasPending && page.serverCommentsCount! <= countBefore) {
              return { ...page, comments_count: page.comments_count! + 1 }
            }
            return hasPending ? { ...page, pendingComments: nextPending } : page
          })
          return mapSent(pages, (sent) => [
            ...sent.filter((entry) => entry.comment.id !== optimisticId),
            { comment, confirmedAt, ownsSession },
          ])
        })
      }
    },
    onError: (_err, _variables, context) => {
      if (context?.previous && context.ownsSession()) {
        const { optimisticId } = context
        editCache(context.queryKey, (data) => withoutUnsent(data, optimisticId))
      }
    },
    onSettled: (_data, _error, _variables, context) => void refreshAfter(context),
  })

  const updateCommentMutation = useMutation({
    networkMode: "always",
    meta: { persist: false },
    mutationFn: async ({
      commentId,
      content,
      ownsSession,
    }: MutationOwner & { commentId: string; content: string }) => {
      requireCurrentSession(ownsSession)
      const res = await api.patch(`/news/comments/${commentId}`, { content })
      return res.data
    },
    onMutate: async ({ commentId, content, ownsSession }) => {
      const write = await beginWrite(ownsSession)
      if (write.previous) {
        editCache(write.queryKey, (data) => mapComment(data, commentId, (c) => ({ ...c, content })))
      }
      return write
    },
    onSuccess: (_data, { ownsSession }, context) => {
      recordOwnWrite(String(context.queryKey[1]), ownsSession)
    },
    onError: (_err, { commentId }, context) => {
      if (context?.previous && context.ownsSession()) {
        const original = flattenInteractions(context.previous).comments.find(
          (c) => c.id === commentId
        )
        editCache(context.queryKey, (data) => mapComment(data, commentId, (c) => original ?? c))
      }
    },
    onSettled: (_data, _error, _variables, context) => void refreshAfter(context),
  })

  const deleteCommentMutation = useMutation({
    networkMode: "always",
    meta: { persist: false },
    mutationFn: async ({ commentId, ownsSession }: MutationOwner & { commentId: string }) => {
      requireCurrentSession(ownsSession)
      try {
        await api.delete(`/news/comments/${commentId}`)
      } catch (error) {
        // Already deleted: what the reader asked for is done.
        if (!isAxiosError(error) || error.response?.status !== 404) throw error
      }
    },
    onMutate: async ({ commentId, ownsSession }) => {
      const write = await beginWrite(ownsSession)
      if (write.previous) {
        editCache(write.queryKey, (data) => withoutComment(data, commentId))
      }
      return write
    },
    onSuccess: (_data, { ownsSession }, context) => {
      recordOwnWrite(String(context.queryKey[1]), ownsSession)
    },
    onError: (_err, { commentId }, context) => {
      if (context?.previous && context.ownsSession()) {
        const { previous } = context
        editCache(context.queryKey, (data) => withRestoredComment(data, previous, commentId))
      }
    },
    onSettled: (_data, _error, _variables, context) => void refreshAfter(context),
  })

  const likeMutateAsync = likeMutation.mutateAsync
  const commentMutateAsync = commentMutation.mutateAsync
  const updateCommentMutateAsync = updateCommentMutation.mutateAsync
  const deleteCommentMutateAsync = deleteCommentMutation.mutateAsync

  return {
    interactions,
    commentsStatus,
    isRetryingComments: interactionsQuery.isFetching,
    retryComments,
    hasMoreComments: interactionsQuery.hasNextPage,
    isLoadingMoreComments:
      interactionsQuery.isFetchingNextPage ||
      (waitingOn === newsId && interactionsQuery.isFetching),
    isLoadingMoreCommentsError: interactionsQuery.isFetchNextPageError,
    loadMoreComments,
    toggleLikeAsync: useCallback(
      () => likeMutateAsync({ ownsSession: captureSessionEpoch() }),
      [likeMutateAsync]
    ),
    addComment: useCallback(
      (content: string) => commentMutateAsync({ content, ownsSession: captureSessionEpoch() }),
      [commentMutateAsync]
    ),
    updateCommentAsync: useCallback(
      (commentId: string, content: string) =>
        updateCommentMutateAsync({ commentId, content, ownsSession: captureSessionEpoch() }),
      [updateCommentMutateAsync]
    ),
    deleteCommentAsync: useCallback(
      (commentId: string) =>
        deleteCommentMutateAsync({ commentId, ownsSession: captureSessionEpoch() }),
      [deleteCommentMutateAsync]
    ),
    isCommenting: commentMutation.isPending,
  }
}
