import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { NewsRequestError } from "@/api/news"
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
  historyCanGoBack: vi.fn(() => false),
  historyBack: vi.fn(),
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => ({ id: "news-1" }),
  useRouter: () => ({
    history: {
      canGoBack: mocks.historyCanGoBack,
      back: mocks.historyBack,
    },
  }),
}))

vi.mock("@tanstack/react-query", () => ({
  useIsRestoring: () => false,
  useQuery: () => mocks.query,
  useQueryClient: () => ({ removeQueries: vi.fn(), invalidateQueries: vi.fn() }),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "reader-1", role: "student" } }),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: "en" }),
}))

vi.mock("@/api/hooks/news", () => ({
  newsDetailQueryOptions: () => ({ queryKey: ["news", "news-1"] }),
  useAnonymousReadMode: () => ({ owner: "reader-1", anonymous: false }),
}))

vi.mock("@/hooks/useNewsInteraction", () => ({
  useNewsInteraction: () => ({
    interactions: { is_liked: false, likes_count: 4, comments: [] },
    commentsStatus: "ready",
    isRetryingComments: false,
    retryComments: vi.fn(),
    toggleLikeAsync: vi.fn(),
    addComment: vi.fn(),
    isCommenting: false,
    updateCommentAsync: vi.fn(),
    deleteCommentAsync: vi.fn(),
    hasMoreComments: false,
    isLoadingMoreComments: false,
    isLoadingMoreCommentsError: false,
    loadMoreComments: vi.fn(),
  }),
}))

vi.mock("@/hooks/useShare", () => ({
  resolveSiteShareUrl: () => "https://example.test/news/news-1",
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

vi.mock("@/hooks/useBookmarks", () => ({
  useBookmarks: () => ({ isBookmarked: () => false, toggleBookmark: vi.fn() }),
}))
vi.mock("@/hooks/useRelatedNews", () => ({ useRelatedNews: () => [] }))
vi.mock("@/hooks/useArticleNavigation", () => ({
  useArticleNavigation: () => ({ prevId: null, nextId: null, prevTitle: null, nextTitle: null }),
}))
vi.mock("@/hooks/useSwipe", () => ({ useSwipe: () => ({}) }))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/utils/newsTransition", () => ({ setNewsHeroId: vi.fn() }))
vi.mock("@/components/ui/SEO", () => ({ SEO: () => null }))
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
    <button type="button" onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}))
vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }))
vi.mock("@/components/settings", () => ({
  Alert: () => null,
  Dialog: () => null,
  DialogActions: () => null,
  DialogContent: () => null,
  DialogTitle: () => null,
  Snackbar: () => null,
}))
vi.mock("@/components/news/NewsDetailSkeleton", () => ({ NewsDetailSkeleton: () => null }))
vi.mock("@/components/news/NewsDetailHeader", () => ({ NewsDetailHeader: () => null }))
vi.mock("@/components/news/NewsDetailHero", () => ({ NewsDetailHero: () => null }))
vi.mock("@/components/news/NewsDetailBody", () => ({ NewsDetailBody: () => null }))
vi.mock("@/components/news/NewsComments", () => ({ NewsComments: () => null }))
vi.mock("@/components/news/RelatedNews", () => ({ RelatedNews: () => null }))
vi.mock("@/components/news/NewsDetailNavigation", () => ({ NewsDetailNavigation: () => null }))
vi.mock("@/components/news/NewsDetailEditDialog", () => ({ NewsDetailEditDialog: () => null }))

describe("NewsDetail contracts", () => {
  beforeEach(() => {
    mocks.query = { isLoading: false, isError: false, isFetching: false, data: article }
    mocks.navigate.mockReset()
    mocks.historyCanGoBack.mockReset().mockReturnValue(false)
    mocks.historyBack.mockReset()
  })

  it("hides retry when article data is missing without a query error", () => {
    mocks.query = { isLoading: false, isError: false, isFetching: false, data: undefined }

    render(<NewsDetail />)

    expect(screen.getByRole("alert")).toHaveTextContent("news:states.loadError")
    expect(
      screen.queryByRole("button", { name: "common:errorBoundary.retry" })
    ).not.toBeInTheDocument()
  })

  it.each([
    ["HTTP 503", new NewsRequestError(503), true],
    ["HTTP 499", new NewsRequestError(499), false],
    ["NewsRequestError(404)", new NewsRequestError(404), false],
  ] as const)("sets retry visibility for %s to %s", (_label, error, expected) => {
    mocks.query = {
      isLoading: false,
      isError: true,
      isFetching: false,
      data: undefined,
      error,
      refetch: vi.fn(),
    }

    render(<NewsDetail />)

    const retry = screen.queryByRole("button", { name: "common:errorBoundary.retry" })
    if (expected) expect(retry).toBeInTheDocument()
    else expect(retry).not.toBeInTheDocument()
  })

  it("uses router history back from the loaded article when history can go back", () => {
    mocks.historyCanGoBack.mockReturnValue(true)

    render(<NewsDetail />)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.back" }))

    expect(mocks.historyBack).toHaveBeenCalledOnce()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
})
