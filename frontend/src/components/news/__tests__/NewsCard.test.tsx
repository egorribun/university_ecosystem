import { Suspense } from "react"
import { act, cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type AuthUserStub = { id?: string; role: string } | null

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
    deleteNews: vi.fn(),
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
  useNewsInteraction: () => ({
    interactions: { likes_count: 1, comments_count: 0, is_liked: false },
    toggleLikeAsync: mocks.toggleLikeAsync,
  }),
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
  default: { delete: (...args: unknown[]) => mocks.deleteNews(...args) },
}))
vi.mock("@/components/news/NewsCardView", () => ({
  NewsCardView: (props: {
    isAdmin: boolean
    loading: boolean
    editOpen: boolean
    confirmDeleteOpen: boolean
    error: string
    onEditOpen: () => void
    onDeleteOpen: () => void
    onDeleteConfirm: () => void
    onToggleLike: () => void
  }) => (
    <article data-loading={props.loading}>
      <button type="button" onClick={props.onToggleLike}>
        Toggle like
      </button>
      {props.isAdmin && (
        <>
          <button type="button" onClick={props.onEditOpen}>
            Open edit
          </button>
          <button type="button" onClick={props.onDeleteOpen}>
            Open delete
          </button>
        </>
      )}
      {props.editOpen && <div role="dialog" aria-label="Edit article" />}
      {props.confirmDeleteOpen && (
        <div role="dialog" aria-label="Delete article">
          <button type="button" onClick={props.onDeleteConfirm}>
            Confirm delete
          </button>
        </div>
      )}
      {props.error && <div role="status">{props.error}</div>}
    </article>
  ),
}))

import NewsCard from "@/components/news/NewsCard"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"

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
    mocks.deleteNews.mockReset().mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    cleanup()
    localStorage.removeItem("ecosystem.session.generation.v1")
    acceptBrowserSessionGeneration()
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

  it("closes the edit dialog and clears the error when switching to a different admin", async () => {
    const user = userEvent.setup()
    mocks.user = { id: "admin-1", role: "admin" }
    mocks.toggleLikeAsync = vi.fn((): Promise<void> => Promise.reject(new Error("like failed")))
    render(
      <Suspense fallback={null}>
        <NewsCard {...baseProps} />
      </Suspense>
    )

    await user.click(await screen.findByRole("button", { name: "Open edit" }))
    expect(await screen.findByRole("dialog", { name: "Edit article" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Toggle like" }))
    expect(await screen.findByRole("status")).toHaveTextContent(
      "news:notifications.interactionError"
    )

    act(() => {
      mocks.user = { id: "admin-2", role: "admin" }
    })

    expect(screen.queryByRole("dialog", { name: "Edit article" })).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("closes the delete confirmation dialog and clears the error when switching to a different admin", async () => {
    const user = userEvent.setup()
    mocks.user = { id: "admin-1", role: "admin" }
    mocks.toggleLikeAsync = vi.fn((): Promise<void> => Promise.reject(new Error("like failed")))
    render(
      <Suspense fallback={null}>
        <NewsCard {...baseProps} />
      </Suspense>
    )

    await user.click(await screen.findByRole("button", { name: "Open delete" }))
    expect(screen.getByRole("dialog", { name: "Delete article" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Toggle like" }))
    expect(await screen.findByRole("status")).toHaveTextContent(
      "news:notifications.interactionError"
    )

    act(() => {
      mocks.user = { id: "admin-2", role: "admin" }
    })

    expect(screen.queryByRole("dialog", { name: "Delete article" })).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("aborts a pending edit source request when switching to a different admin", async () => {
    const user = userEvent.setup()
    const newsResponse = {
      status: 200,
      data: {
        id: "news-1",
        title: "Original title",
        content: "Original content.",
        title_en: "Campus announcement",
        content_en: "Library hours are extended this week.",
        image_url: "/news.png",
      },
    }
    let capturedSignal: AbortSignal | undefined
    let resolveFetch!: (value: typeof newsResponse) => void
    mocks.fetchNewsItem.mockImplementationOnce(
      (_id: string, options?: { signal?: AbortSignal }) => {
        capturedSignal = options?.signal
        return new Promise<typeof newsResponse>((resolve) => {
          resolveFetch = resolve
        })
      }
    )
    mocks.user = { id: "admin-1", role: "admin" }
    render(
      <Suspense fallback={null}>
        <NewsCard {...baseProps} />
      </Suspense>
    )

    await user.click(await screen.findByRole("button", { name: "Open edit" }))
    expect(capturedSignal).toBeDefined()
    expect(capturedSignal?.aborted).toBe(false)

    act(() => {
      mocks.user = { id: "admin-2", role: "admin" }
    })

    expect(capturedSignal?.aborted).toBe(true)

    await act(async () => {
      resolveFetch(newsResponse)
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(screen.queryByRole("dialog", { name: "Edit article" })).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it.each(["resolve", "reject"] as const)(
    "ignores a late delete %s after the session epoch changes",
    async (outcome) => {
      const user = userEvent.setup()
      const onChange = vi.fn()
      let resolveDelete!: (value: { data: Record<string, never> }) => void
      let rejectDelete!: (reason?: unknown) => void
      mocks.deleteNews.mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, never> }>((resolve, reject) => {
            resolveDelete = resolve
            rejectDelete = reject
          })
      )
      mocks.user = { id: "admin-1", role: "admin" }
      render(
        <Suspense fallback={null}>
          <NewsCard {...baseProps} onChange={onChange} />
        </Suspense>
      )

      await user.click(await screen.findByRole("button", { name: "Open delete" }))
      await user.click(screen.getByRole("button", { name: "Confirm delete" }))
      expect(mocks.deleteNews).toHaveBeenCalledWith("/news/news-1")
      expect(screen.getByRole("article")).toHaveAttribute("data-loading", "true")

      act(() => {
        invalidateSessionEpoch()
      })

      await act(async () => {
        if (outcome === "resolve") {
          resolveDelete({ data: {} })
        } else {
          rejectDelete(new Error("delete failed"))
        }
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })

      expect(onChange).not.toHaveBeenCalled()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.getByRole("dialog", { name: "Delete article" })).toBeInTheDocument()
      expect(screen.getByRole("article")).toHaveAttribute("data-loading", "false")
    }
  )

  it.each(["resolve", "reject"] as const)(
    "resets loading and ignores a late delete %s when switching to a different admin in the same epoch",
    async (outcome) => {
      const user = userEvent.setup()
      const onChange = vi.fn()
      let resolveDelete!: (value: { data: Record<string, never> }) => void
      let rejectDelete!: (reason?: unknown) => void
      mocks.deleteNews.mockImplementationOnce(
        () =>
          new Promise<{ data: Record<string, never> }>((resolve, reject) => {
            resolveDelete = resolve
            rejectDelete = reject
          })
      )
      mocks.user = { id: "admin-1", role: "admin" }
      render(
        <Suspense fallback={null}>
          <NewsCard {...baseProps} onChange={onChange} />
        </Suspense>
      )

      await user.click(await screen.findByRole("button", { name: "Open delete" }))
      await user.click(screen.getByRole("button", { name: "Confirm delete" }))
      expect(mocks.deleteNews).toHaveBeenCalledWith("/news/news-1")
      expect(screen.getByRole("article")).toHaveAttribute("data-loading", "true")

      act(() => {
        mocks.user = { id: "admin-2", role: "admin" }
      })

      expect(screen.getByRole("article")).toHaveAttribute("data-loading", "false")
      expect(screen.queryByRole("dialog", { name: "Delete article" })).not.toBeInTheDocument()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()

      await act(async () => {
        if (outcome === "resolve") {
          resolveDelete({ data: {} })
        } else {
          rejectDelete(new Error("delete failed"))
        }
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })

      expect(onChange).not.toHaveBeenCalled()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.getByRole("article")).toHaveAttribute("data-loading", "false")
    }
  )

  it.each(["resolve", "reject"] as const)(
    "aborts and ignores an in-flight edit source %s when the same admin session validity changes",
    async (outcome) => {
      const user = userEvent.setup()
      const newsResponse = {
        status: 200,
        data: {
          id: "news-1",
          title: "Original title",
          content: "Original content.",
          title_en: "Campus announcement",
          content_en: "Library hours are extended this week.",
          image_url: "/news.png",
        },
      }
      let capturedSignal: AbortSignal | undefined
      let resolveFetch!: (value: typeof newsResponse) => void
      let rejectFetch!: (reason?: unknown) => void
      mocks.fetchNewsItem.mockImplementationOnce(
        (_id: string, options?: { signal?: AbortSignal }) => {
          capturedSignal = options?.signal
          return new Promise<typeof newsResponse>((resolve, reject) => {
            resolveFetch = resolve
            rejectFetch = reject
          })
        }
      )
      mocks.user = { id: "admin-1", role: "admin" }
      render(
        <Suspense fallback={null}>
          <NewsCard {...baseProps} />
        </Suspense>
      )

      await user.click(await screen.findByRole("button", { name: "Open edit" }))
      expect(capturedSignal?.aborted).toBe(false)
      expect(screen.getByRole("article")).toHaveAttribute("data-loading", "true")

      await act(async () => {
        localStorage.setItem("ecosystem.session.generation.v1", "not-json")
        window.dispatchEvent(
          new StorageEvent("storage", { key: "ecosystem.session.generation.v1" })
        )
        await Promise.resolve()
      })

      expect(capturedSignal?.aborted).toBe(true)
      expect(screen.getByRole("article")).toHaveAttribute("data-loading", "false")

      await act(async () => {
        if (outcome === "resolve") {
          resolveFetch(newsResponse)
        } else {
          rejectFetch(new Error("fetch failed"))
        }
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      })

      expect(screen.queryByRole("dialog", { name: "Edit article" })).not.toBeInTheDocument()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
    }
  )

  it("ignores a late edit source response when the session epoch advances without aborting", async () => {
    const user = userEvent.setup()
    const newsResponse = {
      status: 200,
      data: {
        id: "news-1",
        title: "Original title",
        content: "Original content.",
        title_en: "Campus announcement",
        content_en: "Library hours are extended this week.",
        image_url: "/news.png",
      },
    }
    let resolveFetch!: (value: typeof newsResponse) => void
    mocks.fetchNewsItem.mockImplementationOnce(
      () =>
        new Promise<typeof newsResponse>((resolve) => {
          resolveFetch = resolve
        })
    )
    mocks.user = { id: "admin-1", role: "admin" }
    render(
      <Suspense fallback={null}>
        <NewsCard {...baseProps} />
      </Suspense>
    )

    await user.click(await screen.findByRole("button", { name: "Open edit" }))
    expect(screen.getByRole("article")).toHaveAttribute("data-loading", "true")

    act(() => {
      invalidateSessionEpoch()
    })

    await act(async () => {
      resolveFetch(newsResponse)
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(screen.queryByRole("dialog", { name: "Edit article" })).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("ignores a late edit source rejection when switching to a different admin in the same epoch", async () => {
    const user = userEvent.setup()
    let rejectFetch!: (reason?: unknown) => void
    mocks.fetchNewsItem.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFetch = reject
        })
    )
    mocks.user = { id: "admin-1", role: "admin" }
    render(
      <Suspense fallback={null}>
        <NewsCard {...baseProps} />
      </Suspense>
    )

    await user.click(await screen.findByRole("button", { name: "Open edit" }))
    expect(screen.getByRole("article")).toHaveAttribute("data-loading", "true")

    act(() => {
      mocks.user = { id: "admin-2", role: "admin" }
    })

    await act(async () => {
      rejectFetch(new Error("source fetch failed"))
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(screen.queryByRole("dialog", { name: "Edit article" })).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("keeps loading true for an incoming admin delete when a previous aborted edit source request settles", async () => {
    const user = userEvent.setup()
    let rejectFetch!: (reason?: unknown) => void
    let resolveDelete!: (value: { data: Record<string, never> }) => void
    mocks.fetchNewsItem.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFetch = reject
        })
    )
    mocks.deleteNews.mockImplementationOnce(
      () =>
        new Promise<{ data: Record<string, never> }>((resolve) => {
          resolveDelete = resolve
        })
    )
    mocks.user = { id: "admin-1", role: "admin" }
    render(
      <Suspense fallback={null}>
        <NewsCard {...baseProps} />
      </Suspense>
    )

    await user.click(await screen.findByRole("button", { name: "Open edit" }))
    expect(screen.getByRole("article")).toHaveAttribute("data-loading", "true")

    act(() => {
      mocks.user = { id: "admin-2", role: "admin" }
    })
    expect(screen.getByRole("article")).toHaveAttribute("data-loading", "false")

    await user.click(screen.getByRole("button", { name: "Open delete" }))
    await user.click(screen.getByRole("button", { name: "Confirm delete" }))
    expect(screen.getByRole("article")).toHaveAttribute("data-loading", "true")

    await act(async () => {
      rejectFetch(new Error("aborted source fetch"))
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(screen.getByRole("article")).toHaveAttribute("data-loading", "true")

    await act(async () => {
      resolveDelete({ data: {} })
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })
    expect(screen.getByRole("article")).toHaveAttribute("data-loading", "false")
  })
})
