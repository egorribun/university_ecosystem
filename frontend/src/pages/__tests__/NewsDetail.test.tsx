type _MockedModuleType1 = typeof import("@/hooks/useShare")
type NewsApiModule = typeof import("@/api/news")
type SettingsModule = typeof import("@/components/settings")
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { NewsRequestError } from "@/api/news"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import NewsDetail from "../NewsDetail"

const article = {
  id: "news-1",
  title: "Russian title",
  title_en: "English title",
  content: "Russian content",
  content_en: "English content",
  image_url: "https://example.test/article.jpg",
  created_at: "2026-08-01T10:00:00.000Z",
  likes_count: 4,
  comments_count: 2,
  is_liked: false,
  version: "v1",
}

const mocks = vi.hoisted(() => ({
  query: {} as Record<string, unknown>,
  navigate: vi.fn(),
  useRouter: vi.fn(),
  historyCanGoBack: vi.fn(() => false),
  historyBack: vi.fn(),
  removeQueries: vi.fn(),
  invalidateQueries: vi.fn(),
  deleteNews: vi.fn(),
  toggleLike: vi.fn(),
  toggleBookmark: vi.fn(),
  interactions: {} as Record<string, unknown> | undefined,
  hasMoreComments: false,
  loadMoreComments: vi.fn(),
  setNewsHeroId: vi.fn(),
  articleNavigation: {} as Record<string, unknown>,
  swipe: {} as Record<string, unknown>,
  share: undefined as Record<string, unknown> | undefined,
  shareNotify: (_message: string): void => undefined,
  shareUrl: undefined as string | undefined,
  routeId: "news-1",
  anonymous: false,
  relatedArticles: [] as unknown[],
  relatedCategory: "general",
  language: "en",
  t: (key: string) => key,
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => ({ id: mocks.routeId }),
  useRouter: (...args: unknown[]) => mocks.useRouter(...args),
}))

vi.mock("@tanstack/react-query", () => ({
  useIsRestoring: () => false,
  useQuery: () => mocks.query,
  useQueryClient: () => ({
    removeQueries: mocks.removeQueries,
    invalidateQueries: mocks.invalidateQueries,
  }),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "admin-1", role: "admin" } }),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: mocks.language }),
}))

vi.mock("@/api/news", async (importOriginal) => ({
  ...(await importOriginal<NewsApiModule>()),
  deleteNews: mocks.deleteNews,
}))

vi.mock("@/api/hooks/news", () => ({
  newsDetailQueryOptions: vi.fn(() => ({ queryKey: ["news", "news-1"] })),
  useAnonymousReadMode: () => ({ owner: "news-detail-test-user", anonymous: mocks.anonymous }),
}))

vi.mock("@/hooks/useNewsInteraction", () => ({
  useNewsInteraction: () => ({
    interactions: mocks.interactions,
    toggleLikeAsync: mocks.toggleLike,
    addComment: vi.fn(),
    isCommenting: false,
    updateCommentAsync: vi.fn(),
    deleteCommentAsync: vi.fn(),
    hasMoreComments: mocks.hasMoreComments,
    isLoadingMoreComments: false,
    loadMoreComments: mocks.loadMoreComments,
  }),
}))

vi.mock("@/hooks/useShare", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  const useRealShare = actual.useShare
  return {
    ...actual,
    useShare: (options: Parameters<typeof useRealShare>[0]) => {
      const liveShare = useRealShare(options)
      mocks.shareNotify = options.onNotify ?? (() => undefined)
      mocks.shareUrl = options.url
      return mocks.share ?? liveShare
    },
  }
})

vi.mock("@/hooks/useBookmarks", () => ({
  useBookmarks: () => ({
    isBookmarked: () => false,
    toggleBookmark: mocks.toggleBookmark,
  }),
}))

vi.mock("@/hooks/useRelatedNews", () => ({
  useRelatedNews: (_id: string, category: string) => {
    mocks.relatedCategory = category
    return mocks.relatedArticles
  },
}))
vi.mock("@/hooks/useArticleNavigation", () => ({
  useArticleNavigation: () => mocks.articleNavigation,
}))
vi.mock("@/hooks/useSwipe", () => ({
  useSwipe: (options: Record<string, unknown>) => {
    mocks.swipe = options
    return {}
  },
}))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/utils/newsTransition", () => ({ setNewsHeroId: mocks.setNewsHeroId }))

vi.mock("@/components/ui/Button", () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode
    onClick?: () => void
    disabled?: boolean
  }) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    title,
    confirmText,
    cancelText,
    onConfirm,
    onCancel,
  }: {
    open: boolean
    title: string
    confirmText: string
    cancelText: string
    onConfirm: () => void
    onCancel: () => void
  }) =>
    open ? (
      <div role="alertdialog" aria-label={title}>
        <button onClick={onCancel}>{cancelText}</button>
        <button onClick={onConfirm}>{confirmText}</button>
      </div>
    ) : null,
}))

vi.mock("@/components/ui/SEO", async () =>
  vi.importActual<typeof import("@/components/ui/SEO")>("@/components/ui/SEO")
)

vi.mock("@/components/settings", async (importOriginal) => ({
  ...(await importOriginal<SettingsModule>()),
  Alert: ({
    children,
    onClose,
    severity,
  }: {
    children: ReactNode
    onClose?: () => void
    severity?: string
  }) => (
    <div role="alert" data-severity={severity}>
      {children}
      {onClose ? <button aria-label="alert-close" onClick={onClose} /> : null}
    </div>
  ),
  Snackbar: ({
    children,
    onClose,
    open,
    message,
    severity,
    anchorOrigin,
  }: {
    children: ReactNode
    onClose?: () => void
    open: boolean
    message: string
    severity?: string
    anchorOrigin?: { vertical: string; horizontal: string }
  }) => (
    <div
      data-testid="news-snackbar"
      data-open={String(open)}
      data-message={message}
      data-severity={severity}
      data-anchor-vertical={anchorOrigin?.vertical}
      data-anchor-horizontal={anchorOrigin?.horizontal}
    >
      {children}
      {onClose ? <button aria-label="snackbar-close" onClick={onClose} /> : null}
    </div>
  ),
}))

vi.mock("@/components/news/NewsDetailSkeleton", () => ({
  NewsDetailSkeleton: () => <div data-testid="news-detail-skeleton" />,
}))
vi.mock("@/components/news/NewsDetailHero", () => ({
  NewsDetailHero: ({ displayTitle }: { displayTitle: string }) => (
    <div>{`hero:${displayTitle}`}</div>
  ),
}))
vi.mock("@/components/news/NewsDetailBody", () => ({
  NewsDetailBody: ({ content }: { content: string }) => <div>{`body:${content}`}</div>,
}))
vi.mock("@/components/news/NewsComments", () => ({ NewsComments: () => <div /> }))
vi.mock("@/components/news/RelatedNews", () => ({
  RelatedNews: ({ items }: { items: unknown[] }) => (
    <div data-testid="related-news">{items.length}</div>
  ),
}))
vi.mock("@/components/news/NewsDetailNavigation", () => ({ NewsDetailNavigation: () => <div /> }))
vi.mock("@/components/news/NewsDetailEditDialog", () => ({
  NewsDetailEditDialog: ({
    open,
    initialData,
    onClose,
    onSuccess,
    onError,
  }: {
    open: boolean
    initialData?: { version?: string | null }
    onClose?: () => void
    onSuccess?: (message: string) => void
    onError?: (message: string) => void
  }) =>
    open ? (
      <div>
        <div>edit-dialog</div>
        <span data-testid="edit-version">{initialData?.version ?? "none"}</span>
        <button onClick={onClose}>edit-close</button>
        <button onClick={() => onSuccess?.("edit-success")}>edit-success</button>
        <button onClick={() => onError?.("edit-error")}>edit-error</button>
      </div>
    ) : null,
}))
vi.mock("@/components/news/NewsDetailHeader", () => ({
  NewsDetailHeader: ({
    displayTitle,
    isLiked,
    onToggleLike,
    onToggleBookmark,
    onShare,
    onEditOpen,
    onDeleteOpen,
  }: {
    displayTitle: string
    isLiked: boolean
    onToggleLike: () => void
    onToggleBookmark: () => void
    onShare: () => void
    onEditOpen: () => void
    onDeleteOpen: () => void
  }) => (
    <header>
      <h1>{displayTitle}</h1>
      <button aria-pressed={isLiked} onClick={onToggleLike}>
        like
      </button>
      <button onClick={onToggleBookmark}>bookmark</button>
      <button onClick={onShare}>share</button>
      <button onClick={onEditOpen}>edit</button>
      <button onClick={onDeleteOpen}>delete</button>
    </header>
  ),
}))

describe("NewsDetail", () => {
  beforeEach(() => {
    // History entries created by another case must not choose this case's route.
    vi.spyOn(window.history, "length", "get").mockReturnValue(1)
    mocks.query = { isLoading: false, isError: false, data: article }
    mocks.navigate.mockReset()
    mocks.historyCanGoBack.mockReset().mockReturnValue(false)
    mocks.historyBack.mockReset()
    mocks.useRouter.mockReset()
    mocks.useRouter.mockReturnValue({
      history: {
        canGoBack: mocks.historyCanGoBack,
        back: mocks.historyBack,
      },
    })
    mocks.removeQueries.mockReset()
    mocks.invalidateQueries.mockReset().mockResolvedValue(undefined)
    mocks.deleteNews.mockReset().mockResolvedValue(undefined)
    mocks.toggleLike.mockReset()
    mocks.toggleBookmark.mockReset()
    mocks.interactions = { is_liked: false, likes_count: 4, comments: [] }
    mocks.setNewsHeroId.mockReset()
    mocks.articleNavigation = {
      prevId: null,
      nextId: null,
      prevTitle: null,
      nextTitle: null,
    }
    mocks.relatedArticles = []
    mocks.anonymous = false
    mocks.relatedCategory = "general"
    mocks.language = "en"
    mocks.swipe = {}
    mocks.share = {
      sharing: false,
      shareDialogOpen: false,
      setShareDialogOpen: vi.fn(),
      copyingLink: false,
      copiedLink: false,
      shareOptions: [],
      handleShare: vi.fn(),
      handleCopyLink: vi.fn(),
    }
  })

  afterEach(() => {
    try {
      cleanup()
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it("reports a like request whose outcome could not be confirmed", async () => {
    mocks.toggleLike.mockRejectedValueOnce(new Error("Network Error"))
    render(<NewsDetail />)
    fireEvent.click(screen.getByRole("button", { name: "like" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "news:notifications.interactionError"
    )
  })

  it("does not show a late like failure after the session changes", async () => {
    let reject!: (error: Error) => void
    mocks.toggleLike.mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail
      })
    )
    render(<NewsDetail />)
    fireEvent.click(screen.getByRole("button", { name: "like" }))
    invalidateSessionEpoch()
    await act(async () => reject(new Error("Network Error")))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it.each([
    [
      "ru",
      "ГУУ вошёл в топ-20 лучших университетов страны",
      "Научных публикаций стало больше; гранты и стипендии поддерживают исследования.",
    ],
    [
      "en",
      "GUU ranks among the country's top 20 universities",
      "Research publications helped raise the result.",
    ],
  ] as const)("uses the stable Science category for %s detail data", (language, title, content) => {
    mocks.language = language
    mocks.query = {
      isLoading: false,
      isError: false,
      data: {
        ...article,
        title,
        content,
        title_en: "GUU ranks among the country's top 20 universities",
        content_en: "Research publications helped raise the result.",
      },
    }

    render(<NewsDetail />)

    expect(mocks.relatedCategory).toBe("science")
  })

  it("renders the loading skeleton without attempting the article layout", () => {
    mocks.query = { isLoading: true, isError: false, data: undefined }
    let frame: FrameRequestCallback | undefined
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        frame = callback
        return 1
      })

    render(<NewsDetail />)

    expect(screen.getByTestId("news-detail-skeleton")).toBeInTheDocument()
    expect(document.title).toBe("news:pageTitle | brandName")
    expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
    expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
      "content",
      "news:pageDescription"
    )
    expect(screen.queryByRole("heading")).not.toBeInTheDocument()
    window.dispatchEvent(new Event("scroll"))
    expect(() => frame?.(0)).not.toThrow()
    requestAnimationFrame.mockRestore()
  })

  it("renders a recoverable error state when the article is absent", () => {
    mocks.query = { isLoading: false, isError: true, data: undefined }

    render(<NewsDetail />)

    expect(screen.getByText("news:states.loadError")).toBeInTheDocument()
    expect(document.title).toBe("news:pageTitle | brandName")
    expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
    expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
      "content",
      "news:pageDescription"
    )
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.back" }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/news" })
  })

  it("offers a query retry for a terminal HTTP 500", () => {
    const refetch = vi.fn()
    mocks.query = {
      isLoading: false,
      isError: true,
      isFetching: false,
      data: undefined,
      error: {
        isAxiosError: true,
        message: "PRIVATE_AXIOS_DIAGNOSTIC https://private.example.test/?token=DO_NOT_REFLECT",
        response: { status: 500, data: { detail: "PRIVATE_PROBLEM_DETAIL" } },
      },
      refetch,
    }
    const view = render(<NewsDetail />)
    expect(document.body).not.toHaveTextContent(
      /PRIVATE_AXIOS_DIAGNOSTIC|PRIVATE_PROBLEM_DETAIL|DO_NOT_REFLECT/u
    )
    fireEvent.click(screen.getByRole("button", { name: "common:errorBoundary.retry" }))
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false })
    mocks.query.isFetching = true
    view.rerender(<NewsDetail />)
    expect(screen.getByRole("button", { name: "common:errorBoundary.retry" })).toBeDisabled()
  })

  it.each([404, 401, 422])("does not offer a server retry for HTTP %s", (status) => {
    mocks.query = {
      isLoading: false,
      isError: true,
      data: undefined,
      error: { isAxiosError: true, response: { status } },
    }
    render(<NewsDetail />)
    expect(
      screen.queryByRole("button", { name: "common:errorBoundary.retry" })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "common:buttons.back" })).toBeEnabled()
  })

  it("navigates through swipe callbacks and updates the reading progress fallback", () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined)
    const animationFrames: FrameRequestCallback[] = []
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        animationFrames.push(callback)
        return animationFrames.length
      })
    const scrollHeight = vi
      .spyOn(document.documentElement, "scrollHeight", "get")
      .mockReturnValue(1000)
    const innerHeight = vi.spyOn(window, "innerHeight", "get").mockReturnValue(100)
    const scrollY = vi.spyOn(window, "scrollY", "get").mockReturnValue(450)
    mocks.articleNavigation = {
      prevId: "news-0",
      nextId: "news-2",
      prevTitle: "Previous",
      nextTitle: "Next",
    }

    render(<NewsDetail />)

    const swipe = mocks.swipe as {
      onSwipeLeft: () => void
      onSwipeRight: () => void
    }
    swipe.onSwipeLeft()
    swipe.onSwipeRight()
    expect(scrollTo).toHaveBeenCalledTimes(2)
    expect(mocks.navigate).toHaveBeenNthCalledWith(1, {
      to: "/news/$id",
      params: { id: "news-2" },
    })
    expect(mocks.navigate).toHaveBeenNthCalledWith(2, {
      to: "/news/$id",
      params: { id: "news-0" },
    })

    const progress = document.querySelector<HTMLDivElement>(".news-reading-progress")
    expect(progress).not.toBeNull()
    window.dispatchEvent(new Event("scroll"))
    window.dispatchEvent(new Event("scroll"))
    expect(requestAnimationFrame).toHaveBeenCalledOnce()
    animationFrames[0]?.(0)
    expect(progress?.style.transform).toBe("scaleX(0.5)")

    requestAnimationFrame.mockRestore()
    scrollTo.mockRestore()
    scrollHeight.mockRestore()
    innerHeight.mockRestore()
    scrollY.mockRestore()
  })

  it("keeps the like state of the loaded article while the interactions are still loading", () => {
    mocks.interactions = undefined
    mocks.query = { isLoading: false, isError: false, data: { ...article, is_liked: true } }

    render(<NewsDetail />)

    expect(screen.getByRole("button", { name: "like" })).toHaveAttribute("aria-pressed", "true")
  })

  it("never shows an anonymous reader's like as set while the interactions are loading", () => {
    mocks.anonymous = true
    mocks.interactions = undefined
    mocks.query = { isLoading: false, isError: false, data: { ...article, is_liked: true } }

    render(<NewsDetail />)

    expect(screen.getByRole("button", { name: "like" })).toHaveAttribute("aria-pressed", "false")
  })

  it("treats a cached article without a like flag as not liked", () => {
    mocks.interactions = undefined
    mocks.query = { isLoading: false, isError: false, data: { ...article, is_liked: undefined } }

    render(<NewsDetail />)

    expect(screen.getByRole("button", { name: "like" })).toHaveAttribute("aria-pressed", "false")
  })

  it("re-targets the list hero when the route moves to another article", () => {
    const { rerender } = render(<NewsDetail />)
    expect(mocks.setNewsHeroId).toHaveBeenLastCalledWith("news-1")

    mocks.routeId = "news-2"
    try {
      rerender(<NewsDetail />)
    } finally {
      mocks.routeId = "news-1"
    }

    expect(mocks.setNewsHeroId).toHaveBeenLastCalledWith("news-2")
  })

  it.each([
    ["exactly fits the viewport", { scrollHeight: 100, innerHeight: 100, scrollY: 0 }],
    [
      "fits the viewport and bounces on overscroll",
      { scrollHeight: 100, innerHeight: 100, scrollY: 30 },
    ],
    [
      "is shorter than the viewport and bounces",
      { scrollHeight: 80, innerHeight: 100, scrollY: 30 },
    ],
  ])("keeps the reading progress at zero when the page %s", (_label, layout) => {
    const animationFrames: FrameRequestCallback[] = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      animationFrames.push(callback)
      return animationFrames.length
    })
    vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(layout.scrollHeight)
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(layout.innerHeight)
    vi.spyOn(window, "scrollY", "get").mockReturnValue(layout.scrollY)

    render(<NewsDetail />)
    const progress = document.querySelector<HTMLDivElement>(".news-reading-progress")
    window.dispatchEvent(new Event("scroll"))
    animationFrames[0]?.(0)

    expect(progress?.style.transform).toBe("scaleX(0)")
  })

  it("follows every scroll of the page, not only the first", () => {
    const animationFrames: FrameRequestCallback[] = []
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      animationFrames.push(callback)
      return animationFrames.length
    })
    vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(1000)
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(100)
    const scrollY = vi.spyOn(window, "scrollY", "get").mockReturnValue(450)

    render(<NewsDetail />)
    const progress = document.querySelector<HTMLDivElement>(".news-reading-progress")
    window.dispatchEvent(new Event("scroll"))
    animationFrames[0]?.(0)
    expect(progress?.style.transform).toBe("scaleX(0.5)")

    scrollY.mockReturnValue(900)
    window.dispatchEvent(new Event("scroll"))
    expect(animationFrames).toHaveLength(2)
    animationFrames[1]?.(0)
    expect(progress?.style.transform).toBe("scaleX(1)")
  })

  it("keeps the reading progress at zero when the document has no scrollable range", () => {
    const animationFrames: FrameRequestCallback[] = []
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        animationFrames.push(callback)
        return animationFrames.length
      })

    render(<NewsDetail />)
    const progress = document.querySelector<HTMLDivElement>(".news-reading-progress")
    window.dispatchEvent(new Event("scroll"))
    animationFrames[0]?.(0)

    expect(progress?.style.transform).toBe("scaleX(0)")
    requestAnimationFrame.mockRestore()
  })

  it("ignores a queued progress callback after the page unmounts", () => {
    const animationFrames: FrameRequestCallback[] = []
    const requestAnimationFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        animationFrames.push(callback)
        return animationFrames.length
      })
    const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame")

    const view = render(<NewsDetail />)
    window.dispatchEvent(new Event("scroll"))
    view.unmount()

    expect(requestAnimationFrame).toHaveBeenCalledOnce()
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1)
    requestAnimationFrame.mockRestore()
    cancelAnimationFrame.mockRestore()
  })

  it("dismisses transient notifications after the toast timeout", () => {
    vi.useFakeTimers()
    render(<NewsDetail />)

    act(() => mocks.shareNotify("temporary notification"))
    expect(screen.getByRole("alert")).toHaveTextContent("temporary notification")
    act(() => vi.runOnlyPendingTimers())

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    vi.useRealTimers()
  })

  it("mounts the toast before any notification so its live region is in place", () => {
    render(<NewsDetail />)
    // Some screen readers skip a live region inserted already holding its text,
    // so the Snackbar, and the region it renders, is there before a message.
    const snackbar = screen.getByTestId("news-snackbar")
    expect(snackbar).toHaveAttribute("data-open", "false")
    expect(snackbar).toHaveAttribute("data-message", "")
    // Toasts rise from the bottom edge, centred on the page.
    expect(snackbar).toHaveAttribute("data-anchor-vertical", "bottom")
    expect(snackbar).toHaveAttribute("data-anchor-horizontal", "center")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    act(() => mocks.shareNotify("news:notifications.shareSuccess"))
    expect(screen.getByTestId("news-snackbar")).toBe(snackbar)
    expect(snackbar).toHaveAttribute("data-open", "true")
    expect(snackbar).toHaveAttribute("data-message", "news:notifications.shareSuccess")
    expect(snackbar).toHaveAttribute("data-severity", "success")

    act(() => mocks.shareNotify("news:notifications.shareError"))
    expect(snackbar).toHaveAttribute("data-message", "news:notifications.shareError")
    expect(snackbar).toHaveAttribute("data-severity", "error")
  })

  it("classifies share errors as errors and share confirmations as successes", () => {
    render(<NewsDetail />)

    act(() => mocks.shareNotify("news:notifications.shareError"))
    expect(screen.getByRole("alert")).toHaveAttribute("data-severity", "error")

    act(() => mocks.shareNotify("news:notifications.shareSuccess"))
    expect(screen.getByRole("alert")).toHaveAttribute("data-severity", "success")
  })

  it("localizes article content and wires interaction, edit, and delete flows", async () => {
    const historyLength = vi.spyOn(window.history, "length", "get").mockReturnValue(1)
    render(<NewsDetail />)

    expect(screen.getByRole("heading", { name: "English title" })).toBeInTheDocument()
    expect(screen.getByText("body:English content")).toBeInTheDocument()
    expect(document.title).toBe("English title | brandName")
    expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
      "content",
      "English content"
    )
    expect(document.head.querySelector('meta[property="og:image"]')).toHaveAttribute(
      "content",
      article.image_url
    )
    expect(mocks.setNewsHeroId).toHaveBeenCalledWith("news-1")

    fireEvent.click(screen.getByRole("button", { name: "like" }))
    fireEvent.click(screen.getByRole("button", { name: "bookmark" }))
    fireEvent.click(screen.getByRole("button", { name: "share" }))
    expect(mocks.toggleLike).toHaveBeenCalledOnce()
    expect(mocks.toggleBookmark).toHaveBeenCalledWith("news-1")

    fireEvent.click(screen.getByRole("button", { name: "edit" }))
    expect(screen.getByText("edit-dialog")).toBeInTheDocument()
    expect(screen.getByTestId("edit-version")).toHaveTextContent("v1")
    fireEvent.click(screen.getByRole("button", { name: "edit-success" }))
    expect(screen.getByRole("alert")).toHaveTextContent("edit-success")
    expect(screen.getByRole("alert")).toHaveAttribute("data-severity", "success")
    fireEvent.click(screen.getByRole("button", { name: "edit-error" }))
    expect(screen.getByRole("alert")).toHaveTextContent("edit-error")
    expect(screen.getByRole("alert")).toHaveAttribute("data-severity", "error")
    fireEvent.click(screen.getByRole("button", { name: "edit-close" }))

    act(() => mocks.shareNotify("share-notification"))
    expect(screen.getByRole("alert")).toHaveTextContent("share-notification")

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))

    await waitFor(() => {
      expect(mocks.deleteNews).toHaveBeenCalledWith("news-1")
      expect(mocks.removeQueries).toHaveBeenCalledWith({ queryKey: ["news", "news-1"] })
      expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["news", "list"] })
      expect(mocks.navigate).toHaveBeenCalledWith({ to: "/news" })
    })
    expect(screen.getByRole("alert")).toHaveAttribute("data-severity", "success")
    historyLength.mockRestore()
  })

  it("offers a load-more control for comments only while later comment pages remain", () => {
    mocks.hasMoreComments = true
    try {
      const { rerender } = render(<NewsDetail />)
      fireEvent.click(screen.getByRole("button", { name: "news:actions.loadMoreComments" }))
      expect(mocks.loadMoreComments).toHaveBeenCalledOnce()

      mocks.hasMoreComments = false
      rerender(<NewsDetail />)
      expect(
        screen.queryByRole("button", { name: "news:actions.loadMoreComments" })
      ).not.toBeInTheDocument()
    } finally {
      mocks.hasMoreComments = false
      mocks.loadMoreComments.mockReset()
    }
  })

  it("shares the URL of the article on screen after navigating to another article", () => {
    const { rerender } = render(<NewsDetail />)
    expect(mocks.shareUrl).toBe(`${window.location.origin}/news/news-1`)

    mocks.routeId = "news-2"
    try {
      rerender(<NewsDetail />)
    } finally {
      mocks.routeId = "news-1"
    }
    expect(mocks.shareUrl).toBe(`${window.location.origin}/news/news-2`)
  })

  it("renders share options and invokes copy/link-close actions", async () => {
    const setShareDialogOpen = vi.fn()
    const handleCopyLink = vi.fn()
    mocks.share = {
      sharing: false,
      shareDialogOpen: true,
      setShareDialogOpen,
      copyingLink: false,
      copiedLink: false,
      shareOptions: [
        {
          id: "telegram",
          href: "https://t.me/share",
          label: "Telegram",
          accent: "text-brand",
          icon: () => <span data-testid="telegram-icon" />,
        },
      ],
      handleShare: vi.fn(),
      handleCopyLink,
    }

    render(<NewsDetail />)

    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Telegram" })).toHaveAttribute(
      "href",
      "https://t.me/share"
    )
    fireEvent.click(screen.getByRole("link", { name: "Telegram" }))
    expect(setShareDialogOpen).toHaveBeenCalledWith(false)

    fireEvent.click(screen.getByRole("button", { name: "news:shareDialog.copy" }))
    expect(handleCopyLink).toHaveBeenCalledOnce()
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    expect(setShareDialogOpen).toHaveBeenCalledWith(false)
  })

  it("names the web share fallback with its visible title", async () => {
    mocks.share = undefined
    const nativeShare = Object.getOwnPropertyDescriptor(navigator, "share")
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true })
    try {
      render(<NewsDetail />)
      fireEvent.click(screen.getByRole("button", { name: "share" }))

      const dialog = await screen.findByRole("dialog")
      expect(dialog).toHaveAccessibleName("news:shareDialog.title")
      const heading = within(dialog).getByRole("heading", { name: "news:shareDialog.title" })
      expect(dialog).toHaveAttribute("aria-labelledby", heading.id)
    } finally {
      if (nativeShare) Object.defineProperty(navigator, "share", nativeShare)
      else Reflect.deleteProperty(navigator, "share")
    }
  })

  it("renders related articles, shows copied-link state, and ignores missing neighbors", () => {
    mocks.articleNavigation = {
      prevId: null,
      nextId: null,
      prevTitle: null,
      nextTitle: null,
    }
    mocks.relatedArticles = [{ id: "related-1" }]
    const handleCopyLink = vi.fn()
    mocks.share = {
      sharing: false,
      shareDialogOpen: true,
      setShareDialogOpen: vi.fn(),
      copyingLink: false,
      copiedLink: true,
      shareOptions: [],
      handleShare: vi.fn(),
      handleCopyLink,
    }

    render(<NewsDetail />)

    expect(screen.getByTestId("related-news")).toHaveTextContent("1")
    expect(screen.getByRole("button", { name: "news:shareDialog.copySuccess" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "news:shareDialog.copySuccess" }))
    expect(handleCopyLink).toHaveBeenCalledOnce()

    const swipe = mocks.swipe as {
      onSwipeLeft: () => void
      onSwipeRight: () => void
    }
    swipe.onSwipeLeft()
    swipe.onSwipeRight()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("shows a snackbar when deleting the article fails", async () => {
    mocks.deleteNews.mockRejectedValueOnce(new Error("delete failed"))

    render(<NewsDetail />)

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))

    await waitFor(() => {
      expect(screen.getByText("news:notifications.deleteError")).toBeInTheDocument()
    })
    expect(screen.getByRole("alert")).toHaveAttribute("data-severity", "error")
    fireEvent.click(screen.getByRole("button", { name: "alert-close" }))
    expect(screen.queryByText("news:notifications.deleteError")).not.toBeInTheDocument()
  })

  it("does not delete when the article disappears before confirmation", () => {
    render(<NewsDetail />)

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    mocks.query.data = undefined
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))

    expect(mocks.deleteNews).not.toHaveBeenCalled()
    expect(mocks.removeQueries).not.toHaveBeenCalled()
  })

  it("closes a notification through the snackbar callback", () => {
    render(<NewsDetail />)

    act(() => mocks.shareNotify("snackbar-notification"))
    fireEvent.click(screen.getByRole("button", { name: "snackbar-close" }))

    expect(screen.queryByText("snackbar-notification")).not.toBeInTheDocument()
  })

  it("uses router history after a successful delete when a previous page exists", async () => {
    mocks.historyCanGoBack.mockReturnValue(true)

    render(<NewsDetail />)

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))

    await waitFor(() => expect(mocks.historyBack).toHaveBeenCalledOnce())
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("falls back to empty interaction values when the interaction snapshot is absent", () => {
    mocks.interactions = undefined

    render(<NewsDetail />)

    expect(screen.getByRole("button", { name: "like" })).toBeInTheDocument()
  })

  it.each([
    ["an Axios error without a response", { isAxiosError: true }],
    ["a generic error", new Error("Network Error")],
    ["an Axios 429", { isAxiosError: true, response: { status: 429 } }],
    ["a NewsRequestError(429)", new NewsRequestError(429)],
  ])("offers a query retry for %s", (_label, error) => {
    const refetch = vi.fn()
    mocks.query = {
      isLoading: false,
      isError: true,
      isFetching: false,
      data: undefined,
      error,
      refetch,
    }

    render(<NewsDetail />)

    fireEvent.click(screen.getByRole("button", { name: "common:errorBoundary.retry" }))
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false })
  })

  it("navigates to /news from the error screen when router history cannot go back despite window history length", () => {
    const windowBack = vi.spyOn(window.history, "back").mockImplementation(() => undefined)
    vi.spyOn(window.history, "length", "get").mockReturnValue(2)
    mocks.historyCanGoBack.mockReturnValue(false)
    mocks.query = { isLoading: false, isError: true, data: undefined }

    render(<NewsDetail />)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.back" }))

    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/news" })
    expect(windowBack).not.toHaveBeenCalled()
    expect(mocks.historyBack).not.toHaveBeenCalled()
  })

  it("uses router history back from the error screen when router history can go back", () => {
    mocks.historyCanGoBack.mockReturnValue(true)
    mocks.query = { isLoading: false, isError: true, data: undefined }

    render(<NewsDetail />)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.back" }))

    expect(mocks.historyBack).toHaveBeenCalledOnce()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("navigates to /news from the loaded article when router history cannot go back despite window history length", () => {
    const windowBack = vi.spyOn(window.history, "back").mockImplementation(() => undefined)
    vi.spyOn(window.history, "length", "get").mockReturnValue(2)
    mocks.historyCanGoBack.mockReturnValue(false)

    render(<NewsDetail />)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.back" }))

    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/news" })
    expect(windowBack).not.toHaveBeenCalled()
    expect(mocks.historyBack).not.toHaveBeenCalled()
  })

  it("navigates to /news after delete when router history cannot go back despite window history length", async () => {
    const windowBack = vi.spyOn(window.history, "back").mockImplementation(() => undefined)
    vi.spyOn(window.history, "length", "get").mockReturnValue(2)
    mocks.historyCanGoBack.mockReturnValue(false)

    render(<NewsDetail />)

    fireEvent.click(screen.getByRole("button", { name: "delete" }))
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.delete" }))

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: "/news" }))
    expect(windowBack).not.toHaveBeenCalled()
    expect(mocks.historyBack).not.toHaveBeenCalled()
  })

  it("calls useRouter directly without suppressing missing-router warnings", () => {
    render(<NewsDetail />)
    expect(mocks.useRouter).toHaveBeenCalledWith()
  })
})
