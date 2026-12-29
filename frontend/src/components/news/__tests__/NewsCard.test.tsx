import { Suspense } from "react"
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"

type AuthUserStub = { role: string } | null
type InteractionSummaryStub = {
  likes_count?: number
  comments_count?: number
  is_liked?: boolean
}
type InteractionCallStub = {
  newsId: string
  options?: {
    initialData?: InteractionSummaryStub
    loadComments?: boolean
  }
}

const mocks = vi.hoisted(() => {
  let currentUser: AuthUserStub = null
  const authListeners = new Set<() => void>()

  return {
    get user() {
      return currentUser
    },
    set user(value: AuthUserStub) {
      currentUser = value
      authListeners.forEach((listener) => listener())
    },
    subscribeAuth(listener: () => void) {
      authListeners.add(listener)
      return () => {
        authListeners.delete(listener)
      }
    },
    getAuthSnapshot() {
      return currentUser
    },
    language: "en",
    t: (key: string) => key,
    toggleLikeAsync: vi.fn((): Promise<void> => Promise.resolve()),
    fetchNewsItem: vi.fn(),
    interactionCalls: [] as InteractionCallStub[],
  }
})

vi.mock("@/contexts/AuthContext", async () => {
  const { useSyncExternalStore } = await import("react")
  return {
    useAuth: () => ({
      user: useSyncExternalStore(mocks.subscribeAuth, mocks.getAuthSnapshot, mocks.getAuthSnapshot),
    }),
  }
})
vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: mocks.language }),
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
}))
vi.mock("@/hooks/useNewsInteraction", () => ({
  useNewsInteraction: (
    newsId: string,
    options?: {
      initialData?: InteractionSummaryStub
      loadComments?: boolean
    }
  ) => {
    mocks.interactionCalls.push({ newsId, options })
    return {
      interactions: {
        likes_count: options?.initialData?.likes_count ?? 1,
        comments_count: options?.initialData?.comments_count ?? 0,
        is_liked: options?.initialData?.is_liked ?? false,
      },
      toggleLikeAsync: mocks.toggleLikeAsync,
    }
  },
}))
vi.mock("@/hooks/useBookmarks", () => ({
  useIsBookmarked: () => false,
  toggleNewsBookmark: vi.fn(),
}))
vi.mock("@/hooks/useNewsPreviewText", () => ({
  useNewsPreviewText: (content: string) => content,
}))
vi.mock("@/api/news", () => ({
  fetchNewsItem: (...args: unknown[]) => mocks.fetchNewsItem(...args),
}))
vi.mock("@/api/client", () => ({
  default: { delete: vi.fn() },
}))
vi.mock("@/components/news/NewsCardView", () => ({
  NewsCardView: (props: {
    isAdmin: boolean
    isLiked: boolean
    likesCount: number
    commentsCount: number
    editOpen: boolean
    error: string
    onEditOpen: () => void
    onToggleLike: () => void
  }) => (
    <div>
      <span data-testid="interaction-summary">
        {`${props.isLiked ? "liked" : "unliked"}:${props.likesCount}:${props.commentsCount}`}
      </span>
      <button type="button" onClick={props.onToggleLike}>
        Toggle like
      </button>
      {props.isAdmin && (
        <button type="button" onClick={props.onEditOpen}>
          Open edit
        </button>
      )}
      {props.editOpen && <div role="dialog" aria-label="Edit article" />}
      {props.error && <div role="status">{props.error}</div>}
    </div>
  ),
}))

import NewsCard from "@/components/news/NewsCard"

const baseProps = {
  id: "news-1",
  title: "Campus announcement",
  content: "Library hours are extended this week.",
  title_en: "Campus announcement",
  content_en: "Library hours are extended this week.",
  created_at: "2026-08-03T12:00:00Z",
  image_url: "/news.png",
}

describe("NewsCard behavioral contracts", () => {
  beforeEach(() => {
    mocks.user = null
    mocks.language = "en"
    mocks.t = (key: string) => key
    mocks.toggleLikeAsync = vi.fn((): Promise<void> => Promise.resolve())
    mocks.interactionCalls.length = 0
    mocks.fetchNewsItem.mockReset().mockResolvedValue({
      status: 200,
      data: {
        id: "news-1",
        title: "Original title",
        content: "Original content.",
        title_en: "Campus announcement",
        content_en: "Library hours are extended this week.",
        image_url: "/news.png",
      },
    })
  })

  it("clears an open edit session when admin access is revoked so regaining admin does not reopen it", async () => {
    const user = userEvent.setup()
    mocks.user = { role: "admin" }
    render(
      <Suspense fallback={null}>
        <NewsCard {...baseProps} />
      </Suspense>
    )

    await user.click(await screen.findByRole("button", { name: "Open edit" }))
    expect(await screen.findByRole("dialog", { name: "Edit article" })).toBeInTheDocument()

    act(() => {
      mocks.user = { role: "student" }
    })
    expect(screen.queryByRole("dialog", { name: "Edit article" })).not.toBeInTheDocument()

    act(() => {
      mocks.user = { role: "admin" }
    })
    expect(screen.queryByRole("dialog", { name: "Edit article" })).not.toBeInTheDocument()
  })

  it("uses updated like handler and translation function after re-rendering", async () => {
    const user = userEvent.setup()
    const firstToggleLike = vi.fn((): Promise<void> => Promise.reject(new Error("initial error")))
    const secondToggleLike = vi.fn((): Promise<void> => Promise.reject(new Error("updated error")))
    const firstTranslate = (key: string) =>
      key === "news:notifications.interactionError" ? "Initial like error" : key
    const secondTranslate = (key: string) =>
      key === "news:notifications.interactionError" ? "Updated like error" : key

    mocks.toggleLikeAsync = firstToggleLike
    mocks.t = firstTranslate

    const { rerender } = render(
      <Suspense fallback={null}>
        <NewsCard {...baseProps} id="news-1" />
      </Suspense>
    )
    await screen.findByRole("button", { name: "Toggle like" })

    mocks.toggleLikeAsync = secondToggleLike
    mocks.t = secondTranslate
    rerender(
      <Suspense fallback={null}>
        <NewsCard {...baseProps} id="news-2" />
      </Suspense>
    )

    await user.click(screen.getByRole("button", { name: "Toggle like" }))

    expect(await screen.findByRole("status")).toHaveTextContent("Updated like error")
    expect(secondToggleLike).toHaveBeenCalledOnce()
    expect(firstToggleLike).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: "likes_count",
      updated: { likes_count: 9, comments_count: 2, is_liked: false },
      expectedSummary: "unliked:9:2",
    },
    {
      label: "comments_count",
      updated: { likes_count: 5, comments_count: 7, is_liked: false },
      expectedSummary: "unliked:5:7",
    },
    {
      label: "is_liked",
      updated: { likes_count: 5, comments_count: 2, is_liked: true },
      expectedSummary: "liked:5:2",
    },
  ])(
    "updates rendered counts and interaction seed when only $label changes",
    async ({ updated, expectedSummary }) => {
      const { rerender, unmount } = render(
        <Suspense fallback={null}>
          <NewsCard {...baseProps} likes_count={5} comments_count={2} is_liked={false} />
        </Suspense>
      )
      try {
        expect(await screen.findByTestId("interaction-summary")).toHaveTextContent("unliked:5:2")
        expect(mocks.interactionCalls.at(-1)).toEqual({
          newsId: baseProps.id,
          options: {
            initialData: { likes_count: 5, comments_count: 2, is_liked: false },
            loadComments: false,
          },
        })

        rerender(
          <Suspense fallback={null}>
            <NewsCard {...baseProps} {...updated} />
          </Suspense>
        )

        expect(screen.getByTestId("interaction-summary")).toHaveTextContent(expectedSummary)
        expect(mocks.interactionCalls.at(-1)).toEqual({
          newsId: baseProps.id,
          options: {
            initialData: updated,
            loadComments: false,
          },
        })
      } finally {
        unmount()
      }
    }
  )
})
