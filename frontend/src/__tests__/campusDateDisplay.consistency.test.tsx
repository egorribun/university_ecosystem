import { cleanup, render, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { NewsItem } from "@/api/news"
import { NewsCardList } from "@/components/dashboard/NewsCardList"
import NewsCardHero from "@/components/news/NewsCardHero"
import { NewsQuickView } from "@/components/news/NewsQuickView"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { AdminAuditFeature } from "@/features/admin/AdminAuditFeature"
import type { NewsComment } from "@/hooks/useNewsInteraction"
import NewsDetail from "@/pages/NewsDetail"
import type { AuditLog } from "@/types/Admin"

/**
 * Stage-4 review: on a stand with campus zone UTC, a UTC+2 browser and news
 * seeded at 23:46Z, the news detail page said "2 декабря 2026 г. в 02:46"
 * (a hard-coded Europe/Moscow) while the dashboard and the news list said
 * 1 December (campus zone). Every absolute date now follows the campus zone,
 * so the dashboard list, the news card, its hover preview, the article, its
 * comments, the related articles and the admin audit log agree on one calendar
 * date, whichever side of midnight the browser is on.
 */

const fixture = vi.hoisted(() => ({
  article: undefined as unknown,
  comments: [] as unknown[],
  related: [] as unknown[],
  auditLogs: [] as unknown[],
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: { date?: string }) => (values?.date ? `${key}:${values.date}` : key),
    i18n: { language: "ru", changeLanguage: () => Promise.resolve() },
  }),
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ id: "news-1" }),
  useRouter: () => ({ history: { canGoBack: () => false, back: vi.fn() } }),
  Link: ({
    children,
    to: _to,
    params: _params,
    ...props
  }: {
    children?: ReactNode
    to?: unknown
    params?: unknown
  }) => (
    <a href="/news" {...props}>
      {children}
    </a>
  ),
}))

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@tanstack/react-query")),
  useIsRestoring: () => false,
  useQuery: () => ({ isLoading: false, isError: false, isPending: false, data: fixture.article }),
  useQueryClient: () => ({ removeQueries: vi.fn(), invalidateQueries: vi.fn() }),
}))

vi.mock("@/api/hooks/news", () => ({
  newsDetailQueryOptions: () => ({ queryKey: ["news", "news-1"] }),
  useAnonymousReadMode: () => ({ owner: "campus-date-reader", anonymous: false }),
}))

vi.mock("@/api/hooks/adminAudit", () => ({
  useAdminAuditLogsQuery: () => ({
    data: { items: fixture.auditLogs, total: fixture.auditLogs.length },
    isPending: false,
  }),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "reader-1", role: "student" } }),
}))
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ language: "ru" }) }))

vi.mock("@/hooks/useNewsInteraction", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/useNewsInteraction")),
  useNewsInteraction: () => ({
    interactions: {
      likes_count: 0,
      comments_count: fixture.comments.length,
      is_liked: false,
      comments: fixture.comments,
    },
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
vi.mock("@/hooks/useBookmarks", () => ({
  useBookmarks: () => ({ isBookmarked: () => false, toggleBookmark: vi.fn() }),
}))
vi.mock("@/hooks/useRelatedNews", () => ({ useRelatedNews: () => fixture.related }))
vi.mock("@/hooks/useArticleNavigation", () => ({
  useArticleNavigation: () => ({ prevId: null, nextId: null, prevTitle: null, nextTitle: null }),
}))
vi.mock("@/hooks/useSwipe", () => ({ useSwipe: () => ({}) }))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false, useMediaQuery: () => false }))
// Visual-only article parts (image, sanitized body, pager) carry no dates.
vi.mock("@/components/news/NewsDetailHero", () => ({ NewsDetailHero: () => null }))
vi.mock("@/components/news/NewsDetailBody", () => ({ NewsDetailBody: () => null }))
vi.mock("@/components/news/NewsDetailNavigation", () => ({ NewsDetailNavigation: () => null }))
vi.mock("@/components/news/NewsDetailEditDialog", () => ({ NewsDetailEditDialog: () => null }))

// The review seed: 23:46Z on 1 December, i.e. 02:46 on 2 December in Moscow
// and 01:46 on 2 December in the UTC+2 browser.
const SEEDED_AT = "2026-12-01T23:46:00.000Z"
// Europe/Helsinki is UTC+2 in December, like the browser of the review run.
const BROWSER_ZONE = "Europe/Helsinki"

const article = {
  id: "news-1",
  title: "Новости кампуса",
  title_en: "Campus news",
  content: "Текст статьи",
  content_en: "Article text",
  image_url: null,
  created_at: SEEDED_AT,
  likes_count: 0,
  comments_count: 1,
  is_liked: false,
} as unknown as NewsItem

const related = { ...article, id: "news-2", title: "Связанная новость" } as NewsItem

const comment: NewsComment = {
  id: "comment-1",
  content: "Комментарий у полуночи",
  user_id: "reader-2",
  user_name: "Читатель",
  created_at: SEEDED_AT,
}

const auditLog = {
  id: 1,
  actor_user_id: 10,
  actor_name: "Audit actor",
  subject_user_id: 20,
  subject_name: "Audit subject",
  resource_type: "news",
  resource_id: "news-1",
  action: "news.create",
  context: {},
  ip_address: "127.0.0.1",
  user_agent: "Test browser",
  created_at: SEEDED_AT,
  is_valid: false,
  signature_scheme: "unsigned",
  authenticated_fields: [],
  unauthenticated_fields: [],
} as unknown as AuditLog

/** The browser zone the display hook falls back to is the review run's UTC+2. */
function modelBrowserZone() {
  const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (
    this: Intl.DateTimeFormat
  ) {
    return { ...resolvedOptions.call(this), timeZone: BROWSER_ZONE }
  })
}

async function renderSurfaces(campusZone: string | null) {
  const view = render(
    <CampusTimezoneProvider timeZone={campusZone}>
      <section aria-label="dashboard news">
        <NewsCardList news={[article]} loading={false} locale="ru-RU" />
      </section>
      <section aria-label="news card">
        <NewsCardHero id="news-1" title={article.title} created_at={SEEDED_AT} />
      </section>
      <section aria-label="news quick view">
        <NewsQuickView createdAt={SEEDED_AT} lead="Превью" showLead />
      </section>
      <section aria-label="news detail">
        <NewsDetail />
      </section>
      <section aria-label="admin audit">
        <AdminAuditFeature />
      </section>
    </CampusTimezoneProvider>
  )
  // The dashboard excerpt arrives once the sanitizer settles.
  expect(
    await within(screen.getByRole("region", { name: "dashboard news" })).findByText(article.content)
  ).toBeInTheDocument()
  return view
}

const region = (name: string) => screen.getByRole("region", { name })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-12-01T23:50:00.000Z"))
  modelBrowserZone()
  fixture.article = article
  fixture.comments = [comment]
  fixture.related = [related]
  fixture.auditLogs = [auditLog]
  // A null campus zone makes the provider re-request it; keep that request pending.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<never>(() => undefined))
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("absolute dates across the dashboard, news and admin surfaces", () => {
  it.each([
    {
      case: "campus UTC keeps 1 December although the browser is past midnight",
      campusZone: "UTC",
      longDate: "1 декабря 2026 г. в 23:46",
      otherDate: "2 декабря 2026 г. в 02:46",
      bulletDay: "01",
      auditDate: "1 дек.",
      auditTime: "23:46:00",
    },
    {
      case: "campus Moscow is already on 2 December",
      campusZone: "Europe/Moscow",
      longDate: "2 декабря 2026 г. в 02:46",
      otherDate: "1 декабря 2026 г. в 23:46",
      bulletDay: "02",
      auditDate: "2 дек.",
      auditTime: "02:46:00",
    },
  ])("shows one calendar date: $case", async (expected) => {
    await renderSurfaces(expected.campusZone)

    // Dashboard news list (DateBullet): day, month and the full description.
    const dashboard = region("dashboard news")
    expect(within(dashboard).getByText(expected.bulletDay)).toBeInTheDocument()
    expect(within(dashboard).getByText("дек.")).toBeInTheDocument()
    expect(within(dashboard).getByRole("tooltip", { hidden: true })).toHaveTextContent(
      `ariaDatePublished:${expected.bulletDay} ${expected.longDate.replace(/^\d+ /u, "")}`
    )

    // News list card: the relative badge carries the absolute date as its title.
    expect(within(region("news card")).getByTitle(expected.longDate)).toBeInTheDocument()
    expect(within(region("news quick view")).getByText(expected.longDate)).toBeInTheDocument()

    // News detail: article header, the comment and the related article.
    const detail = within(region("news detail"))
    const headerDate = detail.getByText(expected.longDate, { selector: `time[datetime]` })
    expect(headerDate).toHaveAttribute("datetime", SEEDED_AT)
    expect(detail.getByText(expected.longDate, { selector: "time:not([datetime])" })).toBeVisible()
    expect(
      within(detail.getByRole("link", { name: /Связанная новость/u })).getByText(expected.longDate)
    ).toBeInTheDocument()

    // Admin audit log row.
    const audit = within(region("admin audit"))
    expect(audit.getByText(expected.auditDate)).toBeInTheDocument()
    expect(audit.getByText(expected.auditTime)).toBeInTheDocument()

    // No surface shows the instant on the other side of midnight.
    expect(screen.queryByText(expected.otherDate)).not.toBeInTheDocument()
    expect(screen.queryByTitle(expected.otherDate)).not.toBeInTheDocument()
  })

  it("follows the browser zone on every news surface while the campus zone is unknown", async () => {
    await renderSurfaces(null)

    // Nothing pretends to know the campus day; the browser (UTC+2) is the fallback.
    const browserDate = "2 декабря 2026 г. в 01:46"
    expect(within(region("news card")).getByTitle(browserDate)).toBeInTheDocument()
    expect(within(region("news quick view")).getByText(browserDate)).toBeInTheDocument()
    const detail = within(region("news detail"))
    expect(detail.getAllByText(browserDate)).toHaveLength(3)
    const audit = within(region("admin audit"))
    expect(audit.getByText("2 дек.")).toBeInTheDocument()
    expect(audit.getByText("01:46:00")).toBeInTheDocument()

    // The dashboard bullet follows the browser fallback like the other surfaces.
    const dashboard = region("dashboard news")
    expect(within(dashboard).getByText("02")).toBeInTheDocument()
    expect(within(dashboard).getByText("дек.")).toBeInTheDocument()
    expect(within(dashboard).getByRole("tooltip", { hidden: true })).toHaveTextContent(
      "ariaDatePublished:02 декабря 2026 г. в 01:46"
    )
  })
})
