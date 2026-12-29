type _MockedModuleType1 = typeof import("@/hooks/useShare")
import {
  QueryClient,
  QueryClientProvider,
  notifyManager,
  onlineManager,
} from "@tanstack/react-query"
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { NEWS_COMMENTS_PAGE_SIZE, type NewsComment } from "@/hooks/useNewsInteraction"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { server } from "@/tests/mocks/server"
import type { UserState } from "@/types/Auth"
import NewsDetail from "../NewsDetail"

const fixture = vi.hoisted(() => ({
  newsId: "019961d3-bb00-7000-8000-000000000020",
  user: null as { id: string; full_name: string; role: "student" } | null,
}))

// The API client allows 90 GETs a minute per process; this file makes more.
vi.hoisted(() => vi.stubEnv("VITE_API_RATE_LIMIT_PER_MINUTE", "1000"))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ id: fixture.newsId }),
  useRouter: () => ({ history: { canGoBack: () => false, back: vi.fn() } }),
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: fixture.user }) }))
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ language: "en" }) }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/hooks/useBookmarks", () => ({
  useBookmarks: () => ({ isBookmarked: () => false, toggleBookmark: vi.fn() }),
}))
vi.mock("@/hooks/useRelatedNews", () => ({ useRelatedNews: () => [] }))
vi.mock("@/hooks/useArticleNavigation", () => ({
  useArticleNavigation: () => ({ prevId: null, nextId: null, prevTitle: null, nextTitle: null }),
}))
vi.mock("@/hooks/useSwipe", () => ({ useSwipe: () => ({}) }))
vi.mock("@/hooks/useShare", async (importOriginal) => ({
  ...(await importOriginal<_MockedModuleType1>()),
  useShare: () => ({
    sharing: false,
    shareDialogOpen: false,
    setShareDialogOpen: vi.fn(),
    copyingLink: false,
    copiedLink: false,
    shareOptions: [],
    handleShare: vi.fn(),
    handleCopyLink: vi.fn(),
  }),
}))
vi.mock("@/utils/newsTransition", () => ({ setNewsHeroId: vi.fn() }))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
vi.mock("@/components/news/NewsDetailHeader", () => ({ NewsDetailHeader: () => null }))
vi.mock("@/components/news/NewsDetailHero", () => ({ NewsDetailHero: () => null }))
vi.mock("@/components/news/NewsDetailBody", () => ({ NewsDetailBody: () => null }))
vi.mock("@/components/news/NewsDetailNavigation", () => ({ NewsDetailNavigation: () => null }))
vi.mock("@/components/news/NewsDetailEditDialog", () => ({ NewsDetailEditDialog: () => null }))
vi.mock("@/components/news/RelatedNews", () => ({ RelatedNews: () => null }))
vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
    confirmText,
  }: {
    open: boolean
    onConfirm: () => void
    confirmText: string
  }) => (open ? <button onClick={onConfirm}>{confirmText}</button> : null),
}))
vi.mock("@/components/settings", () => ({
  Alert: () => null,
  Dialog: () => null,
  DialogActions: () => null,
  DialogContent: () => null,
  DialogTitle: () => null,
  Snackbar: () => null,
}))

const comments: NewsComment[] = Array.from({ length: NEWS_COMMENTS_PAGE_SIZE + 3 }, (_, index) => ({
  id: `019961d3-bb00-7000-8000-${String(index).padStart(12, "0")}`,
  user_id: "019961d3-bb00-7000-8000-000000000010",
  user_name: "Comment Author",
  content: `Comment number ${index}`,
  created_at: "2026-10-01T12:00:00Z",
}))

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

beforeAll(() => {
  notifyManager.setNotifyFunction((callback) => act(callback))
})
afterAll(() => {
  notifyManager.setNotifyFunction((callback) => callback())
})
beforeEach(() => {
  window.localStorage.clear()
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
})
afterEach(() => {
  cleanup()
  fixture.user = null
  useAuthStore.setState({ user: null, loading: true })
  window.localStorage.clear()
})

describe("NewsDetail comment pagination", () => {
  it.each(["authenticated", "anonymous"] as const)(
    "loads and displays the next bounded comment page for an %s reader",
    async (mode) => {
      fixture.user =
        mode === "authenticated"
          ? {
              id: "019961d3-bb00-7000-8000-000000000010",
              full_name: "Comment Author",
              role: "student",
            }
          : null
      useAuthStore.setState({ user: fixture.user as UserState | null, loading: false })
      const secondPage = deferred()
      const requests: { offset: number; limit: number }[] = []
      const fetchSpy = vi.spyOn(globalThis, "fetch")
      server.use(
        http.get(`*/news/${fixture.newsId}`, () =>
          HttpResponse.json({
            id: fixture.newsId,
            title: "Article",
            content: "Body",
            created_at: "2026-10-01T12:00:00Z",
            image_url_optimized: null,
            likes_count: 4,
            is_liked: mode === "authenticated",
            comments_count: comments.length,
          })
        ),
        http.get(`*/news/${fixture.newsId}/interactions`, async ({ request }) => {
          const params = new URL(request.url).searchParams
          const offset = Number(params.get("offset"))
          const limit = Number(params.get("limit"))
          requests.push({ offset, limit })
          if (offset > 0) await secondPage.promise
          return HttpResponse.json({
            likes_count: 4,
            is_liked: mode === "authenticated",
            comments: comments.slice(offset, offset + limit),
            comments_count: comments.length,
          })
        })
      )

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      })
      const user = userEvent.setup()
      const view = render(
        <QueryClientProvider client={client}>
          <NewsDetail />
        </QueryClientProvider>
      )

      try {
        const section = await screen.findByRole("region", { name: "news:sections.comments" })
        await within(section).findByText("Comment number 19")
        expect(within(section).queryByText("Comment number 20")).not.toBeInTheDocument()
        expect(requests.map(({ limit, offset }) => [limit, offset])).toEqual([[20, 0]])

        const loadMore = screen.getByRole("button", { name: "news:actions.loadMoreComments" })
        await user.click(loadMore)
        await waitFor(() => expect(requests).toHaveLength(2))
        expect(loadMore).toBeDisabled()
        expect(loadMore).toHaveAttribute("aria-busy", "true")
        expect(within(section).getByText("Comment number 0")).toBeVisible()

        await act(async () => secondPage.resolve())
        await within(section).findByText("Comment number 22")
        for (const comment of comments) {
          expect(within(section).getByText(comment.content)).toBeVisible()
        }
        expect(screen.queryByRole("button", { name: "news:actions.loadMoreComments" })).toBeNull()
        expect(requests.map(({ limit, offset }) => [limit, offset])).toEqual([
          [20, 0],
          [20, 20],
        ])
        if (mode === "anonymous") {
          expect(
            client
              .getQueryCache()
              .find({ queryKey: ["news", fixture.newsId, "anonymous-interactions"] })?.meta?.persist
          ).toBe(false)
          expect(client.getQueryData(["news", fixture.newsId, "interactions"])).toBeUndefined()
          const publicReads = fetchSpy.mock.calls.filter(([url]) =>
            String(url).includes(`/news/${fixture.newsId}/interactions`)
          )
          expect(publicReads).toHaveLength(2)
          expect(publicReads.map(([, init]) => init?.credentials)).toEqual(["omit", "omit"])
        }
      } finally {
        await act(async () => secondPage.resolve())
        view.unmount()
        client.clear()
      }
    }
  )

  it("loads the next server page without skipping a comment while a new comment is pending", async () => {
    fixture.user = {
      id: "019961d3-bb00-7000-8000-000000000010",
      full_name: "Comment Author",
      role: "student",
    }
    useAuthStore.setState({ user: fixture.user as UserState, loading: false })
    const post = deferred()
    const serverComments = [...comments]
    const offsets: number[] = []
    let postStarted = false
    server.use(
      http.get(`*/news/${fixture.newsId}`, () =>
        HttpResponse.json({
          id: fixture.newsId,
          title: "Article",
          content: "Body",
          created_at: "2026-10-01T12:00:00Z",
          image_url_optimized: null,
          likes_count: 4,
          is_liked: false,
          comments_count: serverComments.length,
        })
      ),
      http.get(`*/news/${fixture.newsId}/interactions`, ({ request }) => {
        const params = new URL(request.url).searchParams
        const offset = Number(params.get("offset"))
        const limit = Number(params.get("limit"))
        offsets.push(offset)
        return HttpResponse.json({
          likes_count: 4,
          is_liked: false,
          comments: serverComments.slice(offset, offset + limit),
          comments_count: serverComments.length,
        })
      }),
      http.post(`*/news/${fixture.newsId}/comment`, async () => {
        postStarted = true
        await post.promise
        const created = {
          ...comments[0]!,
          id: "019961d3-bb00-7000-8000-000000000099",
          content: "New comment",
        }
        serverComments.push(created)
        return HttpResponse.json(created)
      })
    )

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const user = userEvent.setup()
    const view = render(
      <QueryClientProvider client={client}>
        <NewsDetail />
      </QueryClientProvider>
    )
    try {
      const section = await screen.findByRole("region", { name: "news:sections.comments" })
      await within(section).findByText("Comment number 19")
      await user.type(
        screen.getByRole("textbox", { name: "news:form.commentAriaLabel" }),
        "New comment"
      )
      await user.click(screen.getByRole("button", { name: "news:actions.postComment" }))
      await within(section).findByText("New comment", { selector: "p" })
      await waitFor(() => expect(postStarted).toBe(true))

      await user.click(screen.getByRole("button", { name: "news:actions.loadMoreComments" }))
      await waitFor(() => expect(offsets).toHaveLength(2), { timeout: 4000 })
      expect([...offsets]).toEqual([0, 20])
      await within(section).findByText("Comment number 22")
      for (const comment of comments) {
        expect(within(section).getAllByText(comment.content)).toHaveLength(1)
      }
      expect(within(section).getByText("New comment", { selector: "p" })).toBeVisible()

      await act(async () => post.resolve())
      await waitFor(() => expect(client.isMutating()).toBe(0))
      await waitFor(() => {
        const row = within(section).getByText("New comment", { selector: "p" }).parentElement!
        expect(within(row).getByRole("button", { name: "news:actions.editComment" })).toBeEnabled()
      })
    } finally {
      await act(async () => post.resolve())
      view.unmount()
      await waitFor(() => expect(client.isMutating()).toBe(0))
      client.clear()
    }
  })

  it("preserves the server offset while a comment deletion is pending", async () => {
    fixture.user = {
      id: "019961d3-bb00-7000-8000-000000000010",
      full_name: "Comment Author",
      role: "student",
    }
    useAuthStore.setState({ user: fixture.user as UserState, loading: false })
    const deletion = deferred()
    const serverComments = [...comments]
    const offsets: number[] = []
    let deleteStarted = false
    server.use(
      http.get(`*/news/${fixture.newsId}`, () =>
        HttpResponse.json({
          id: fixture.newsId,
          title: "Article",
          content: "Body",
          created_at: "2026-10-01T12:00:00Z",
          image_url_optimized: null,
          likes_count: 4,
          is_liked: false,
          comments_count: serverComments.length,
        })
      ),
      http.get(`*/news/${fixture.newsId}/interactions`, ({ request }) => {
        const params = new URL(request.url).searchParams
        const offset = Number(params.get("offset"))
        const limit = Number(params.get("limit"))
        offsets.push(offset)
        return HttpResponse.json({
          likes_count: 4,
          is_liked: false,
          comments: serverComments.slice(offset, offset + limit),
          comments_count: serverComments.length,
        })
      }),
      http.delete(`*/news/comments/${comments[0]!.id}`, async () => {
        deleteStarted = true
        await deletion.promise
        serverComments.shift()
        return HttpResponse.json({ ok: true })
      })
    )
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const user = userEvent.setup()
    const view = render(
      <QueryClientProvider client={client}>
        <NewsDetail />
      </QueryClientProvider>
    )
    try {
      const section = await screen.findByRole("region", { name: "news:sections.comments" })
      await within(section).findByText("Comment number 19")
      const row = within(section).getByText("Comment number 0").parentElement!
      await user.click(within(row).getByRole("button", { name: "news:actions.deleteComment" }))
      await user.click(screen.getByRole("button", { name: "common:buttons.delete" }))
      await waitFor(() => expect(deleteStarted).toBe(true))
      await waitFor(() => expect(within(section).queryByText("Comment number 0")).toBeNull())

      await user.click(screen.getByRole("button", { name: "news:actions.loadMoreComments" }))
      await waitFor(() => expect(offsets).toHaveLength(2))
      expect([...offsets]).toEqual([0, 20])
      await within(section).findByText("Comment number 22")
      for (const comment of comments.slice(1)) {
        expect(within(section).getAllByText(comment.content)).toHaveLength(1)
      }
      await act(async () => deletion.resolve())
      await waitFor(() => expect(client.isMutating()).toBe(0))
    } finally {
      await act(async () => deletion.resolve())
      view.unmount()
      await waitFor(() => expect(client.isMutating()).toBe(0))
      client.clear()
    }
  })

  it("retires an old article's pending edit when the same account opens a warm article", async () => {
    const articleA = fixture.newsId
    const articleB = "019961d3-bb00-7000-8000-000000000021"
    const commentA = { ...comments[0]!, content: "Article A comment" }
    const commentB = {
      ...comments[0]!,
      id: "019961d3-bb00-7000-8000-000000000098",
      content: "Article B comment",
    }
    fixture.user = {
      id: commentA.user_id,
      full_name: "Comment Author",
      role: "student",
    }
    useAuthStore.setState({ user: fixture.user as UserState, loading: false })
    const edit = deferred()
    let editStarted = false
    for (const [id, comment] of [
      [articleA, commentA],
      [articleB, commentB],
    ] as const) {
      server.use(
        http.get(`*/news/${id}`, () =>
          HttpResponse.json({
            id,
            title: "Article",
            content: "Body",
            created_at: "2026-10-01T12:00:00Z",
            image_url_optimized: null,
            likes_count: 0,
            is_liked: false,
            comments_count: 1,
          })
        ),
        http.get(`*/news/${id}/interactions`, () =>
          HttpResponse.json({
            likes_count: 0,
            is_liked: false,
            comments: [comment],
            comments_count: 1,
          })
        )
      )
    }
    server.use(
      http.patch(`*/news/comments/${commentA.id}`, async () => {
        editStarted = true
        await edit.promise
        return HttpResponse.json({ detail: "Edit rejected" }, { status: 500 })
      })
    )
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const renderArticle = () => (
      <QueryClientProvider client={client}>
        <NewsDetail />
      </QueryClientProvider>
    )
    const user = userEvent.setup()
    fixture.newsId = articleB
    const view = render(renderArticle())
    try {
      await screen.findByText(commentB.content)
      fixture.newsId = articleA
      view.rerender(renderArticle())
      await screen.findByText(commentA.content)
      await user.click(screen.getByRole("button", { name: "news:actions.editComment" }))
      const editor = screen.getByRole("textbox", { name: "news:form.editCommentAriaLabel" })
      await user.clear(editor)
      await user.type(editor, "Pending article A edit")
      await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
      await waitFor(() => expect(editStarted).toBe(true))
      expect(screen.getByRole("button", { name: "news:actions.editComment" })).toBeDisabled()

      fixture.newsId = articleB
      view.rerender(renderArticle())
      await screen.findByText(commentB.content)
      expect(screen.getByRole("button", { name: "news:actions.editComment" })).toBeEnabled()
      expect(screen.getByRole("button", { name: "news:actions.deleteComment" })).toBeEnabled()
      await act(async () => edit.resolve())
      await waitFor(() => expect(client.isMutating()).toBe(0))
      expect(client.getQueryData(["news", articleA, "interactions"])).toMatchObject({
        pages: [{ comments: [commentA] }],
      })
      expect(client.getQueryData(["news", articleB, "interactions"])).toMatchObject({
        pages: [{ comments: [commentB] }],
      })
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    } finally {
      await act(async () => edit.resolve())
      view.unmount()
      await waitFor(() => expect(client.isMutating()).toBe(0))
      client.clear()
      fixture.newsId = articleA
    }
  })

  it("uses the previous page format when reading an existing account cache", async () => {
    fixture.user = {
      id: "019961d3-bb00-7000-8000-000000000010",
      full_name: "Comment Author",
      role: "student",
    }
    useAuthStore.setState({ user: fixture.user as UserState, loading: false })
    const offsets: number[] = []
    server.use(
      http.get(`*/news/${fixture.newsId}`, () =>
        HttpResponse.json({
          id: fixture.newsId,
          title: "Article",
          content: "Body",
          created_at: "2026-10-01T12:00:00Z",
          image_url_optimized: null,
          likes_count: 4,
          is_liked: false,
          comments_count: comments.length,
        })
      ),
      http.get(`*/news/${fixture.newsId}/interactions`, ({ request }) => {
        const params = new URL(request.url).searchParams
        const offset = Number(params.get("offset"))
        const limit = Number(params.get("limit"))
        offsets.push(offset)
        return HttpResponse.json({
          likes_count: 4,
          is_liked: false,
          comments: comments.slice(offset, offset + limit),
          comments_count: comments.length,
        })
      })
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(["news", fixture.newsId, "interactions"], {
      pages: [
        {
          likes_count: 4,
          is_liked: false,
          comments: [
            ...comments.slice(0, NEWS_COMMENTS_PAGE_SIZE),
            { ...comments[0]!, id: "optimistic-existing", content: "Pending cached comment" },
          ],
          comments_count: comments.length + 1,
        },
      ],
      pageParams: [0],
    })
    const user = userEvent.setup()
    const view = render(
      <QueryClientProvider client={client}>
        <NewsDetail />
      </QueryClientProvider>
    )
    try {
      await screen.findByText("Pending cached comment")
      await user.click(screen.getByRole("button", { name: "news:actions.loadMoreComments" }))
      await screen.findByText("Comment number 22")
      expect(offsets).toEqual([20])
      expect(screen.getByText("Comment number 20")).toBeVisible()
    } finally {
      view.unmount()
      client.clear()
    }
  })
})

const MORE_LABEL = "news:actions.loadMoreComments"
const NEW_TEXT = "Fresh comment"
const AUTHOR_ID = "019961d3-bb00-7000-8000-000000000010"
// Ids grow with the index, so comparing them is the server's (created_at, id) keyset order.
const commentRow = (index: number): NewsComment => ({
  id: `019961d3-bb00-7000-8000-${String(index).padStart(12, "0")}`,
  user_id: AUTHOR_ID,
  user_name: "Comment Author",
  content: `Comment number ${index}`,
  created_at: "2026-10-01T12:00:00Z",
})

type Paging = "cursor" | "offset"

/**
 * An article whose writes stay pending until the test answers them. "cursor" is the
 * current backend: a page has a cursor only when a comment follows it. "offset" is a
 * server without cursors, where the comment count decides whether more remain.
 */
async function openArticle(paging: Paging, count: number) {
  fixture.user = { id: AUTHOR_ID, full_name: "Comment Author", role: "student" }
  useAuthStore.setState({ user: fixture.user as UserState, loading: false })
  const rows = Array.from({ length: count }, (_, index) => commentRow(index))
  const writes: ((accepted: boolean) => void)[] = []
  const heldReads: (() => void)[] = []
  const gate = { holdReads: false, readsToFail: 0 }
  const asked: string[] = []
  let created = 0
  const answer = () => new Promise<boolean>((resolve) => writes.push(resolve))
  const rejected = () => HttpResponse.json({ detail: "Rejected" }, { status: 500 })

  server.use(
    http.get(`*/news/${fixture.newsId}`, () =>
      HttpResponse.json({
        id: fixture.newsId,
        title: "Article",
        content: "Body",
        created_at: "2026-10-01T12:00:00Z",
        image_url_optimized: null,
        likes_count: 0,
        is_liked: false,
        comments_count: rows.length,
      })
    ),
    http.get(`*/news/${fixture.newsId}/interactions`, async ({ request }) => {
      const params = new URL(request.url).searchParams
      const limit = Number(params.get("limit"))
      const cursor = params.get("cursor")
      const offset = Number(params.get("offset"))
      const following =
        paging === "cursor" && cursor !== "start"
          ? rows.filter((row) => row.id > cursor!)
          : rows.slice(offset)
      const page = following.slice(0, limit)
      const body = {
        likes_count: 0,
        is_liked: false,
        comments: page,
        comments_count: rows.length,
        ...(paging === "cursor"
          ? { next_cursor: following.length > limit ? page.at(-1)!.id : null }
          : {}),
      }
      asked.push(params.toString())
      if (gate.holdReads) await new Promise<void>((resolve) => heldReads.push(resolve))
      if (gate.readsToFail > 0) {
        gate.readsToFail -= 1
        return rejected()
      }
      return HttpResponse.json(body)
    }),
    http.post(`*/news/${fixture.newsId}/comment`, async ({ request }) => {
      const { content } = (await request.json()) as { content: string }
      if (!(await answer())) return rejected()
      const row = { ...commentRow(count + created++), content }
      rows.push(row)
      return HttpResponse.json(row)
    }),
    http.patch("*/news/comments/:commentId", async ({ params, request }) => {
      const { content } = (await request.json()) as { content: string }
      if (!(await answer())) return rejected()
      const row = { ...rows.find((entry) => entry.id === params["commentId"])!, content }
      rows.splice(
        rows.findIndex((entry) => entry.id === row.id),
        1,
        row
      )
      return HttpResponse.json(row)
    }),
    http.delete("*/news/comments/:commentId", async ({ params }) => {
      if (!(await answer())) return rejected()
      rows.splice(
        rows.findIndex((row) => row.id === params["commentId"]),
        1
      )
      return HttpResponse.json({ ok: true })
    })
  )

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const user = userEvent.setup()
  const view = render(
    <QueryClientProvider client={client}>
      <NewsDetail />
    </QueryClientProvider>
  )
  const section = await screen.findByRole("region", { name: "news:sections.comments" })
  await within(section).findByText(count > 0 ? "Comment number 0" : "news:states.noComments")

  const shown = () => screen.queryByText(MORE_LABEL) !== null
  // Every value the control takes from here on, including ones it holds only briefly.
  const history: boolean[] = [shown()]
  const observer = new MutationObserver(() => {
    if (history.at(-1) !== shown()) history.push(shown())
  })
  observer.observe(document.body, { childList: true, subtree: true })

  const idle = () => waitFor(() => expect(client.isMutating() + client.isFetching()).toBe(0))
  return {
    history,
    shown,
    idle,
    gate,
    asked,
    counter: () =>
      screen.getByRole("heading", { name: "news:sections.comments" }).nextElementSibling
        ?.textContent,
    async edit(content: string, next: string) {
      const sent = writes.length
      const row = within(section).getByText(content).parentElement!
      await user.click(within(row).getByRole("button", { name: "news:actions.editComment" }))
      const editor = screen.getByRole("textbox", { name: "news:form.editCommentAriaLabel" })
      await user.clear(editor)
      await user.type(editor, next)
      await user.click(screen.getByRole("button", { name: "common:buttons.save" }))
      await waitFor(() => expect(writes).toHaveLength(sent + 1))
    },
    async loadMore() {
      await user.click(screen.getByRole("button", { name: MORE_LABEL }))
      await idle()
      history.splice(0, history.length, shown())
    },
    // While a write is pending: the next page is asked for and left to arrive.
    async clickMore() {
      await user.click(screen.getByRole("button", { name: MORE_LABEL }))
    },
    async waitForHeldRead() {
      await waitFor(() => expect(heldReads).toHaveLength(1))
    },
    // Answers the reads held so far; later ones are still held.
    async releaseHeld() {
      await act(async () => heldReads.splice(0).forEach((release) => release()))
    },
    async post(text = NEW_TEXT) {
      const sent = writes.length
      const draft = screen.getByRole("textbox", { name: "news:form.commentAriaLabel" })
      await user.clear(draft)
      await user.type(draft, text)
      await user.click(screen.getByRole("button", { name: "news:actions.postComment" }))
      await waitFor(() => expect(writes).toHaveLength(sent + 1))
    },
    async remove(content: string) {
      const sent = writes.length
      const row = within(section).getByText(content).parentElement!
      await user.click(within(row).getByRole("button", { name: "news:actions.deleteComment" }))
      await user.click(screen.getByRole("button", { name: "common:buttons.delete" }))
      await waitFor(() => expect(writes).toHaveLength(sent + 1))
      await waitFor(() => expect(within(section).queryByText(content)).toBeNull())
    },
    async respond(index: number, accepted = true) {
      await act(async () => writes[index]!(accepted))
    },
    async releaseReads() {
      gate.holdReads = false
      await act(async () => heldReads.splice(0).forEach((release) => release()))
    },
    async close() {
      observer.disconnect()
      gate.holdReads = false
      await act(async () => {
        heldReads.splice(0).forEach((release) => release())
        writes.forEach((respond) => respond(true))
      })
      await idle()
      view.unmount()
      client.clear()
    },
  }
}

describe("NewsDetail comment pagination control", () => {
  it.each(["cursor", "offset"] as const)(
    "keeps the reader's new comment below the list until %s paging reaches it",
    async (paging) => {
      const article = await openArticle(paging, 45)
      try {
        await article.post()
        await article.respond(0)
        await article.idle()
        expect(readerSees()).toEqual([...firstComments(20), NEW_TEXT])
        expect(article.counter()).toBe("46")
        const own = screen.getByText(NEW_TEXT, { selector: "p" })

        await article.loadMore()
        expect(readerSees()).toEqual([...firstComments(40), NEW_TEXT])
        // The same element, so focus and the reader's place in it are kept.
        expect(screen.getByText(NEW_TEXT, { selector: "p" })).toBe(own)
        expect(screen.getByRole("button", { name: MORE_LABEL })).toHaveFocus()

        await article.loadMore()
        expect(readerSees()).toEqual([...firstComments(45), NEW_TEXT])
        expect(screen.getByText(NEW_TEXT, { selector: "p" })).toBe(own)
        expect(article.counter()).toBe("46")
        expect(article.shown()).toBe(false)
      } finally {
        await article.close()
      }
    }
  )

  it.each([
    // paging, comments before, pages loaded, post accepted, values the control takes
    ["cursor", 0, 1, true, [false]],
    ["cursor", 19, 1, true, [false]],
    ["cursor", 19, 1, false, [false]],
    ["cursor", 20, 1, true, [false, true]],
    ["cursor", 20, 1, false, [false]],
    ["cursor", 23, 1, true, [true]],
    ["cursor", 23, 1, false, [true]],
    ["cursor", 23, 2, true, [false]],
    ["cursor", 40, 2, true, [false, true]],
    ["offset", 0, 1, true, [false]],
    ["offset", 5, 1, true, [false]],
    ["offset", 5, 1, false, [false]],
    ["offset", 20, 1, true, [false, true]],
    ["offset", 23, 1, true, [true]],
    ["offset", 23, 2, true, [false]],
    ["offset", 23, 2, false, [false]],
  ] as const)(
    "%s paging, %i comments, %i pages loaded, post accepted %s: the control changes only with the server",
    async (paging, count, pages, accepted, expected) => {
      const article = await openArticle(paging, count)
      try {
        if (pages === 2) await article.loadMore()
        const before = article.shown()
        expect(before).toBe(expected[0])

        await article.post()
        await screen.findByText(NEW_TEXT, { selector: "p" })
        expect(article.shown()).toBe(before)

        await article.respond(0, accepted)
        await article.idle()
        expect(article.history).toEqual(expected)
      } finally {
        await article.close()
      }
    }
  )

  it.each([
    ["cursor", 18],
    ["offset", 5],
  ] as const)(
    "%s paging, %i comments: stays hidden across a second post sent during the first refresh",
    async (paging, count) => {
      const article = await openArticle(paging, count)
      try {
        await article.post()
        expect(article.shown()).toBe(false)
        article.gate.holdReads = true
        await article.respond(0)
        await waitFor(() =>
          expect(screen.getByRole("textbox", { name: "news:form.commentAriaLabel" })).toHaveValue(
            ""
          )
        )

        await article.post()
        expect(article.shown()).toBe(false)
        await article.releaseReads()
        await article.respond(1)
        await article.idle()
        expect(article.history).toEqual([false])
      } finally {
        await article.close()
      }
    }
  )

  it.each([
    // paging, comments before, delete accepted, values the control takes
    ["cursor", 21, true, [true, false]],
    ["cursor", 21, false, [true]],
    ["offset", 21, true, [true, false]],
    ["offset", 21, false, [true]],
  ] as const)(
    "%s paging, %i comments, delete accepted %s: the control waits for the server",
    async (paging, count, accepted, expected) => {
      const article = await openArticle(paging, count)
      try {
        await article.remove("Comment number 0")
        expect(article.shown()).toBe(true)

        await article.respond(0, accepted)
        await article.idle()
        expect(article.history).toEqual(expected)
      } finally {
        await article.close()
      }
    }
  )

  it.each([
    // paging, comments before, delete accepted, values the control takes
    ["cursor", 23, true, [true]],
    ["offset", 6, true, [false]],
    ["offset", 6, false, [false]],
  ] as const)(
    "%s paging, %i comments, delete accepted %s: a deletion during a pending post keeps the control",
    async (paging, count, accepted, expected) => {
      const article = await openArticle(paging, count)
      try {
        await article.post()
        await article.remove("Comment number 0")
        expect(article.shown()).toBe(expected[0])

        await article.respond(1, accepted)
        await article.respond(0)
        await article.idle()
        expect(article.history).toEqual(expected)
      } finally {
        await article.close()
      }
    }
  )

  const shownComments = () =>
    screen.getAllByText(/^Comment number \d+$/).map((node) => node.textContent)
  const firstComments = (count: number) =>
    Array.from({ length: count }, (_, index) => `Comment number ${index}`)

  it.each(["cursor", "offset"] as const)(
    "%s paging: a page loaded during a post stays when the post fails",
    async (paging) => {
      const article = await openArticle(paging, 23)
      try {
        await article.post()
        await article.clickMore()
        await screen.findByText("Comment number 22")

        article.gate.holdReads = true
        await article.respond(0, false)
        await waitFor(() => expect(screen.queryByText(NEW_TEXT, { selector: "p" })).toBeNull())
        expect(shownComments()).toEqual(firstComments(23))
        await article.releaseReads()
        await article.idle()
        expect(shownComments()).toEqual(firstComments(23))
        expect(article.history).toEqual([true, false])
      } finally {
        await article.close()
      }
    }
  )

  it.each(["cursor", "offset"] as const)(
    "%s paging: a page loaded during a deletion stays when the deletion fails",
    async (paging) => {
      const article = await openArticle(paging, 23)
      try {
        await article.remove("Comment number 0")
        await article.clickMore()
        await screen.findByText("Comment number 22")

        article.gate.holdReads = true
        await article.respond(0, false)
        await screen.findByText("Comment number 0")
        expect(shownComments()).toEqual(firstComments(23))
        await article.releaseReads()
        await article.idle()
        expect(shownComments()).toEqual(firstComments(23))
        expect(article.history).toEqual([true, false])
      } finally {
        await article.close()
      }
    }
  )

  const posted = () => screen.queryAllByText(NEW_TEXT, { selector: "p" })
  const confirmed = () =>
    waitFor(() =>
      expect(screen.getByRole("textbox", { name: "news:form.commentAriaLabel" })).toHaveValue("")
    )

  it.each(["cursor", "offset"] as const)(
    "%s paging: show more during the refresh after a post still loads and shows the post once",
    async (paging) => {
      const article = await openArticle(paging, 23)
      try {
        await article.post()
        article.gate.holdReads = true
        await article.respond(0)
        await confirmed()

        await article.clickMore()
        await article.releaseReads()
        await article.idle()
        expect(shownComments()).toEqual(firstComments(23))
        expect(posted()).toHaveLength(1)
      } finally {
        await article.close()
      }
    }
  )

  it.each([
    ["cursor", true],
    ["cursor", false],
    ["offset", true],
    ["offset", false],
  ] as const)(
    "%s paging: a post settling (accepted %s) while the next page loads keeps that page",
    async (paging, accepted) => {
      const article = await openArticle(paging, 23)
      try {
        await article.post()
        article.gate.holdReads = true
        await article.clickMore()
        await article.waitForHeldRead()
        await article.respond(0, accepted)

        // The page lands; the refresh that follows it stays unanswered.
        await article.releaseHeld()
        await screen.findByText("Comment number 22")
        expect(posted()).toHaveLength(accepted ? 1 : 0)
        await article.releaseReads()
        await article.idle()
        expect(shownComments()).toEqual(firstComments(23))
        expect(posted()).toHaveLength(accepted ? 1 : 0)
      } finally {
        await article.close()
      }
    }
  )

  it.each(["cursor", "offset"] as const)(
    "%s paging: a deletion failing while the next page loads keeps both",
    async (paging) => {
      const article = await openArticle(paging, 23)
      try {
        await article.remove("Comment number 0")
        article.gate.holdReads = true
        await article.clickMore()
        await article.waitForHeldRead()
        await article.respond(0, false)

        await article.releaseHeld()
        await screen.findByText("Comment number 22")
        expect(shownComments()).toEqual(firstComments(23))
        await article.releaseReads()
        await article.idle()
        expect(shownComments()).toEqual(firstComments(23))
      } finally {
        await article.close()
      }
    }
  )

  it.each(["cursor", "offset"] as const)(
    "%s paging: a post sent while the next page loads keeps that page",
    async (paging) => {
      const article = await openArticle(paging, 23)
      try {
        article.gate.holdReads = true
        await article.clickMore()
        await article.waitForHeldRead()
        await article.post()

        await article.releaseHeld()
        await screen.findByText("Comment number 22")
        expect(posted()).toHaveLength(1)
        await article.releaseReads()
        await article.respond(0)
        await article.idle()
        expect(shownComments()).toEqual(firstComments(23))
        expect(posted()).toHaveLength(1)
      } finally {
        await article.close()
      }
    }
  )

  const moreButton = () => screen.getByRole("button", { name: MORE_LABEL })
  const SECOND_TEXT = "Second comment"
  const EDITED_TEXT = "Edited comment"
  const readerSees = () =>
    screen
      .getAllByText(/^(Comment number \d+|Fresh comment|Second comment|Edited comment)$/, {
        selector: "p",
      })
      .map((node) => node.textContent)

  it("show more pressed during a refresh looks busy and asks for one page", async () => {
    const article = await openArticle("cursor", 45)
    try {
      await article.post()
      article.gate.holdReads = true
      await article.respond(0)
      await article.waitForHeldRead()
      const before = article.asked.length

      await article.clickMore()
      expect(moreButton()).toBeDisabled()
      expect(moreButton()).toHaveAttribute("aria-busy", "true")
      await article.clickMore()
      await article.clickMore()

      await article.releaseReads()
      await screen.findByText("Comment number 39")
      await article.idle()
      expect(article.asked.slice(before)).toHaveLength(1)
      expect(moreButton()).toBeEnabled()
      expect(moreButton()).toHaveAttribute("aria-busy", "false")
    } finally {
      await article.close()
    }
  })

  it("frees the show more button when the refresh it waits for fails", async () => {
    const article = await openArticle("cursor", 45)
    try {
      await article.post()
      article.gate.holdReads = true
      await article.respond(0)
      await article.waitForHeldRead()
      await article.clickMore()
      expect(moreButton()).toBeDisabled()

      article.gate.readsToFail = 1
      await article.releaseReads()
      await screen.findByText("Comment number 39")
      await article.idle()
      expect(moreButton()).toBeEnabled()
    } finally {
      await article.close()
    }
  })

  it.each(["cursor", "offset"] as const)(
    "%s paging: offline after posting, show more stays usable and the post shows once",
    async (paging) => {
      const article = await openArticle(paging, 23)
      try {
        await article.post()
        act(() => onlineManager.setOnline(false))
        await article.respond(0)
        await confirmed()

        await article.clickMore()
        expect(moreButton()).toBeEnabled()
        act(() => onlineManager.setOnline(true))
        await screen.findByText("Comment number 22")
        await article.idle()
        expect(readerSees()).toEqual([...firstComments(23), NEW_TEXT])
        expect(article.counter()).toBe("24")
      } finally {
        onlineManager.setOnline(true)
        await article.close()
      }
    }
  )

  it.each(["cursor", "offset"] as const)(
    "%s paging: a post whose refresh failed shows once and can be edited and deleted",
    async (paging) => {
      const article = await openArticle(paging, 23)
      try {
        await article.post()
        article.gate.readsToFail = 1
        await article.respond(0)
        await article.idle()
        await article.loadMore()
        expect(readerSees()).toEqual([...firstComments(23), NEW_TEXT])
        expect(article.counter()).toBe("24")

        article.gate.readsToFail = Infinity
        await article.edit(NEW_TEXT, EDITED_TEXT)
        await article.respond(1)
        await article.idle()
        expect(readerSees()).toEqual([...firstComments(23), EDITED_TEXT])
        expect(article.counter()).toBe("24")

        await article.remove(EDITED_TEXT)
        await article.respond(2)
        await article.idle()
        expect(readerSees()).toEqual(firstComments(23))
        expect(article.counter()).toBe("23")
      } finally {
        article.gate.readsToFail = 0
        await article.close()
      }
    }
  )

  it.each(["edit", "delete"] as const)(
    "keeps order and count when the reader does a %s while a second comment is being sent",
    async (change) => {
      const article = await openArticle("cursor", 23)
      try {
        await article.post()
        article.gate.readsToFail = 1
        await article.respond(0)
        await article.idle()
        await article.post(SECOND_TEXT)
        await article.clickMore()
        await screen.findByText("Comment number 22")
        expect(readerSees()).toEqual([...firstComments(23), NEW_TEXT, SECOND_TEXT])
        expect(article.counter()).toBe("25")

        article.gate.readsToFail = Infinity
        if (change === "edit") await article.edit(NEW_TEXT, EDITED_TEXT)
        else await article.remove(NEW_TEXT)
        await article.respond(2)
        const first = change === "edit" ? [EDITED_TEXT] : []
        const total = change === "edit" ? "25" : "24"
        await waitFor(() =>
          expect(readerSees()).toEqual([...firstComments(23), ...first, SECOND_TEXT])
        )
        expect(article.counter()).toBe(total)

        await article.respond(1)
        await article.idle()
        expect(readerSees()).toEqual([...firstComments(23), ...first, SECOND_TEXT])
        expect(article.counter()).toBe(total)
      } finally {
        article.gate.readsToFail = 0
        await article.close()
      }
    }
  )
})
