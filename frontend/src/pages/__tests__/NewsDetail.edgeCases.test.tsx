type BookmarksModule = typeof import("@/hooks/useBookmarks")

import { Suspense, type ReactNode } from "react"
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createInstance } from "i18next"
import { http, HttpResponse } from "msw"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"

import type { NewsItem } from "@/api/news"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import type { NewsComment } from "@/hooks/useNewsInteraction"
import { createI18nInstance } from "@/i18n/config"
import enCommon from "@/i18n/locales/en/common.json"
import enNavigation from "@/i18n/locales/en/navigation.json"
import enNews from "@/i18n/locales/en/news.json"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { server } from "@/tests/mocks/server"
import { withExpectedConsole } from "@/tests/strictConsole"
import type { User } from "@/types/User"
import NewsDetail from "../NewsDetail"
import { deferred } from "@/tests/helpers/testHarness"

const ARTICLE_ID = "019961d3-bb00-7000-8000-000000000101"
const PREV_ARTICLE_ID = "019961d3-bb00-7000-8000-000000000100"
const NEXT_ARTICLE_ID = "019961d3-bb00-7000-8000-000000000102"

const ADMIN_USER: User = {
  id: "019961d3-bb00-7000-8000-000000000001",
  email: "admin@example.test",
  is_active: true,
  full_name: "Admin Reader",
  role: "admin",
}

const SECOND_ADMIN_USER: User = {
  id: "019961d3-bb00-7000-8000-000000000004",
  email: "admin2@example.test",
  is_active: true,
  full_name: "Second Admin",
  role: "admin",
}

const STUDENT_USER: User = {
  id: "019961d3-bb00-7000-8000-000000000002",
  email: "student@example.test",
  is_active: true,
  full_name: "Student Reader",
  role: "student",
}

const SECOND_STUDENT_USER: User = {
  id: "019961d3-bb00-7000-8000-000000000003",
  email: "student2@example.test",
  is_active: true,
  full_name: "Second Student",
  role: "student",
}

const fixture = vi.hoisted(() => ({
  params: { id: "019961d3-bb00-7000-8000-000000000101" } as { id?: string },
  navigate: vi.fn(),
  user: null as User | null,
  language: "en" as "en" | "ru",
  toggleBookmarkOverride: null as ((id: string) => void) | null,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => fixture.navigate,
  useParams: () => fixture.params,
  useRouter: () => ({
    history: { canGoBack: () => false, back: vi.fn(), block: vi.fn(() => vi.fn()) },
  }),
  Link: ({ children, params }: { children?: ReactNode; to?: string; params?: { id?: string } }) => (
    <a href={params?.id ? `/news/${params.id}` : "/news"}>{children}</a>
  ),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: fixture.user }),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: fixture.language }),
}))

vi.mock("@/hooks/useBookmarks", async (importOriginal) => {
  const actual = await importOriginal<BookmarksModule>()
  return {
    ...actual,
    useBookmarks: () => {
      const live = actual.useBookmarks()
      if (fixture.toggleBookmarkOverride) {
        return { ...live, toggleBookmark: fixture.toggleBookmarkOverride }
      }
      return live
    },
  }
})

function makeArticle(overrides: Partial<NewsItem> = {}): NewsItem {
  return {
    id: ARTICLE_ID,
    title: "Заголовок статьи",
    title_en: "Article Heading",
    content: "Текст статьи на русском языке.",
    content_en: "English article body text.",
    image_url: "https://example.test/cover.jpg",
    image_url_optimized: null,
    created_at: "2026-08-01T10:00:00.000Z",
    likes_count: 4,
    comments_count: 1,
    is_liked: false,
    ...overrides,
  }
}

function makeComment(overrides: Partial<NewsComment> = {}): NewsComment {
  return {
    id: "019961d3-bb00-7000-8000-000000000201",
    user_id: STUDENT_USER.id,
    user_name: "Student Reader",
    content: "First comment",
    created_at: "2026-08-01T10:00:00.000Z",
    ...overrides,
  }
}

function createTestClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retryDelay: 0 },
    },
  })
}

function seedArticle(
  client: QueryClient,
  item: NewsItem,
  options: { language?: "en" | "ru"; anonymous?: boolean } = {}
) {
  const language = options.language ?? fixture.language
  const key = options.anonymous
    ? ["news", "anonymous-detail", item.id, language]
    : ["news", item.id, language]
  client.setQueryData(key, item)
}

function seedInteractions(
  client: QueryClient,
  articleId: string,
  options: {
    anonymous?: boolean
    likes_count?: number
    is_liked?: boolean
    comments?: NewsComment[]
    comments_count?: number
  } = {}
) {
  const comments = options.comments ?? []
  const key = options.anonymous
    ? ["news", articleId, "anonymous-interactions"]
    : ["news", articleId, "interactions"]
  client.setQueryData(key, {
    pages: [
      {
        likes_count: options.likes_count ?? 4,
        is_liked: options.is_liked ?? false,
        comments,
        comments_count: options.comments_count ?? comments.length,
        serverCommentsLength: comments.length,
        isSummarySeed: false,
      },
    ],
    pageParams: [{ cursor: "start", requiresCursor: false }],
  })
}

function renderNewsDetail(
  client: QueryClient,
  options: {
    i18nInstance?: ReturnType<typeof createI18nInstance>
    timeZone?: string
  } = {}
) {
  const i18nInstance = options.i18nInstance ?? createI18nInstance(fixture.language)
  const timeZone = options.timeZone ?? "UTC"
  const buildTree = (nextTimeZone = timeZone) => (
    <I18nextProvider i18n={i18nInstance}>
      <CampusTimezoneProvider timeZone={nextTimeZone}>
        <QueryClientProvider client={client}>
          <Suspense fallback={null}>
            <NewsDetail />
          </Suspense>
        </QueryClientProvider>
      </CampusTimezoneProvider>
    </I18nextProvider>
  )
  const view = render(buildTree())
  return {
    ...view,
    rerenderWith: (nextTimeZone = timeZone) => view.rerender(buildTree(nextTimeZone)),
  }
}

beforeAll(() => {
  notifyManager.setNotifyFunction((callback) => act(callback))
})

afterAll(() => {
  notifyManager.setNotifyFunction((callback) => callback())
})

beforeEach(() => {
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  fixture.params = { id: ARTICLE_ID }
  fixture.navigate = vi.fn()
  fixture.user = ADMIN_USER
  fixture.language = "en"
  fixture.toggleBookmarkOverride = null
  useAuthStore.setState({ user: ADMIN_USER, loading: false })
  vi.spyOn(window.history, "length", "get").mockReturnValue(1)
  server.use(
    http.get("*/news/*/interactions", () =>
      HttpResponse.json({
        likes_count: 4,
        is_liked: false,
        comments: [],
        comments_count: 0,
      })
    ),
    http.get("*/news//interactions", () =>
      HttpResponse.json({
        likes_count: 4,
        is_liked: false,
        comments: [],
        comments_count: 0,
      })
    )
  )
})

afterEach(() => {
  try {
    cleanup()
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
    fixture.user = null
    fixture.toggleBookmarkOverride = null
    useAuthStore.setState({ user: null, loading: true })
  }
})

describe("NewsDetail edge cases", () => {
  it("shows the load error immediately without fetching when the route id param is absent", () => {
    fixture.params = {}
    const requestedUrls: string[] = []
    server.use(
      http.get("*/news/*", ({ request }) => {
        requestedUrls.push(request.url)
        return HttpResponse.json(makeArticle())
      })
    )

    const client = createTestClient()
    const view = renderNewsDetail(client)
    try {
      expect(screen.getByRole("alert")).toHaveTextContent("Failed to load the news.")
      expect(requestedUrls).toEqual([])
      fireEvent.click(screen.getByRole("button", { name: "Back" }))
      expect(fixture.navigate).toHaveBeenCalledWith({ to: "/news" })
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("loads both the news and common translation namespaces on demand", async () => {
    fixture.params = {}
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        news: enNews,
        common: enCommon,
        navigation: enNavigation,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    const client = createTestClient()
    const view = renderNewsDetail(client, { i18nInstance: lazyI18n })
    try {
      expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load the news.")
      expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument()
      expect(failedNamespaces).toEqual([])
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("invokes the latest bookmark toggle callback after rerender", () => {
    const firstToggle = vi.fn()
    const secondToggle = vi.fn()
    fixture.toggleBookmarkOverride = firstToggle

    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const view = renderNewsDetail(client)
    try {
      fixture.toggleBookmarkOverride = secondToggle
      view.rerenderWith()

      fireEvent.click(screen.getByRole("button", { name: "Save" }))
      expect(secondToggle).toHaveBeenCalledWith(ARTICLE_ID)
      expect(firstToggle).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("scrolls to top instantly and uses the latest navigate function on swipe navigation", () => {
    const scrollToSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined)
    const firstNavigate = vi.fn()
    const secondNavigate = vi.fn()
    fixture.navigate = firstNavigate

    const client = createTestClient()
    const current = makeArticle()
    const previous = makeArticle({ id: PREV_ARTICLE_ID, title: "Prev", title_en: "Prev" })
    const next = makeArticle({ id: NEXT_ARTICLE_ID, title: "Next", title_en: "Next" })
    seedArticle(client, current)
    seedInteractions(client, ARTICLE_ID)
    client.setQueryData(["news", "list", { language: "en", limit: 12 }], {
      pages: [{ items: [previous, current, next] }],
      pageParams: [null],
    })

    const view = renderNewsDetail(client)
    try {
      fixture.navigate = secondNavigate
      view.rerenderWith()

      const articleEl = screen.getByRole("article")
      fireEvent.pointerDown(articleEl, { clientX: 240, clientY: 100, pointerId: 1 })
      fireEvent.pointerUp(articleEl, { clientX: 120, clientY: 100, pointerId: 1 })

      expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "instant" })
      expect(secondNavigate).toHaveBeenCalledWith({
        to: "/news/$id",
        params: { id: NEXT_ARTICLE_ID },
      })
      expect(firstNavigate).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("renders enabled admin controls without an open edit dialog and labels the Back button", () => {
    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const view = renderNewsDetail(client)
    try {
      expect(screen.queryByRole("dialog", { name: "Edit news" })).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Edit news" })).toBeEnabled()
      expect(screen.getByRole("button", { name: "Delete news" })).toBeEnabled()

      const backButton = screen.getByRole("button", { name: "Back" })
      fireEvent.click(backButton)
      expect(fixture.navigate).toHaveBeenCalledWith({ to: "/news" })
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("hides admin edit and delete controls for non-admin readers", () => {
    fixture.user = STUDENT_USER
    useAuthStore.setState({ user: STUDENT_USER, loading: false })
    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const view = renderNewsDetail(client)
    try {
      expect(screen.queryByRole("button", { name: "Edit news" })).not.toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Delete news" })).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("updates title, body, English date, ISO timestamp, reading time, and related category when article data arrives asynchronously", async () => {
    const articleDeferred = deferred<void>()
    const scienceArticle = makeArticle({
      title: "Квантовая лаборатория",
      title_en: "Quantum Research Breakthrough",
      content: "Исследовательская публикация.",
      content_en: "Research publication details from the university laboratory.",
      created_at: "2026-08-01T10:00:00.000Z",
    })
    server.use(
      http.get(`*/news/${ARTICLE_ID}`, async () => {
        await articleDeferred.promise
        return HttpResponse.json(scienceArticle)
      }),
      http.get(`*/news/${ARTICLE_ID}/interactions`, () =>
        HttpResponse.json({
          likes_count: 4,
          is_liked: false,
          comments: [],
          comments_count: 0,
        })
      )
    )

    const client = createTestClient()
    const generalItems: NewsItem[] = [1, 2, 3].map((index) =>
      makeArticle({
        id: `019961d3-bb00-7000-8000-00000000030${index}`,
        title: `Общая заметка ${index}`,
        title_en: `General Notice ${index}`,
        content: "Обычное сообщение.",
        content_en: "Plain update without category keywords.",
      })
    )
    const scienceItems: NewsItem[] = [1, 2, 3].map((index) =>
      makeArticle({
        id: `019961d3-bb00-7000-8000-00000000040${index}`,
        title: `Научная статья ${index}`,
        title_en: `Science Study ${index}`,
        content: "Новые исследования в лаборатории.",
        content_en: "Laboratory research findings published this week.",
      })
    )
    client.setQueryData(["news", "list", { language: "en", limit: 12 }], {
      pages: [{ items: [...generalItems, ...scienceItems] }],
      pageParams: [null],
    })

    const view = renderNewsDetail(client, { timeZone: "UTC" })
    try {
      expect(screen.queryByRole("heading", { name: "Quantum Research Breakthrough" })).toBeNull()

      await act(async () => articleDeferred.resolve())

      expect(
        await screen.findByRole("heading", { name: "Quantum Research Breakthrough" })
      ).toBeInTheDocument()
      expect(document.title).toBe("Quantum Research Breakthrough | GUU Ecosystem")
      expect(
        screen.getByText("Research publication details from the university laboratory.")
      ).toBeInTheDocument()

      const timeEl = screen.getByText(/August 1, 2026/u, { selector: "time" })
      expect(timeEl).toHaveAttribute("datetime", "2026-08-01T10:00:00.000Z")
      expect(screen.getByText("1 min read")).toBeInTheDocument()

      const relatedSection = screen.getByRole("region", { name: "Related articles" })
      expect(
        within(relatedSection).getByRole("link", { name: /Science Study 1/u })
      ).toBeInTheDocument()
      expect(
        within(relatedSection).getByRole("link", { name: /Science Study 2/u })
      ).toBeInTheDocument()
      expect(
        within(relatedSection).getByRole("link", { name: /Science Study 3/u })
      ).toBeInTheDocument()
      expect(
        within(relatedSection).queryByRole("link", { name: /General Notice 1/u })
      ).not.toBeInTheDocument()
    } finally {
      await act(async () => articleDeferred.resolve())
      view.unmount()
      client.clear()
    }
  })

  it("reformats comment timestamps when the campus display timezone changes", () => {
    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID, {
      comments: [makeComment({ created_at: "2026-08-01T10:00:00.000Z" })],
      comments_count: 1,
    })

    const view = renderNewsDetail(client, { timeZone: "UTC" })
    try {
      const commentsSection = screen.getByRole("region", { name: "Comments" })
      // The English version reads the 24-hour clock too (owner decision 174).
      expect(within(commentsSection).getByText(/at 10:00$/u)).toBeInTheDocument()

      view.rerenderWith("Europe/Moscow")
      expect(within(commentsSection).getByText(/at 13:00$/u)).toBeInTheDocument()
      expect(within(commentsSection).queryByText(/at 10:00$/u)).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("strips markdown, collapses whitespace, trims before slicing SEO description to 160 chars, and uses default og:image when image_url is absent", () => {
    const client = createTestClient()
    const paddedMarkdown = `   ## **Campus**   update! ${"a".repeat(160)}`
    seedArticle(
      client,
      makeArticle({
        content: paddedMarkdown,
        content_en: paddedMarkdown,
        image_url: null,
      })
    )
    seedInteractions(client, ARTICLE_ID)

    const view = renderNewsDetail(client)
    try {
      const expectedDescription = `Campus update ${"a".repeat(146)}`
      expect(expectedDescription).toHaveLength(160)
      expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
        "content",
        expectedDescription
      )
      expect(document.head.querySelector('meta[property="og:image"]')).toHaveAttribute(
        "content",
        "/icon-512.png"
      )
      expect(screen.queryByRole("button", { name: "View full image" })).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("shows translated native share confirmation and error notifications", async () => {
    const originalShare = Object.getOwnPropertyDescriptor(navigator, "share")
    const shareMock = vi.fn<NonNullable<typeof navigator.share>>()
    Object.defineProperty(navigator, "share", { value: shareMock, configurable: true })

    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    try {
      shareMock.mockResolvedValueOnce(undefined)
      await user.click(screen.getByRole("button", { name: "Share this news" }))
      expect(await screen.findByRole("status")).toHaveTextContent("Share sheet opened")

      shareMock.mockRejectedValueOnce(new Error("Share rejected"))
      await withExpectedConsole(
        "error",
        (args) => args[0] instanceof Error && args[0].message === "Share rejected",
        async () => {
          await user.click(screen.getByRole("button", { name: "Share this news" }))
          expect(await screen.findByRole("alert")).toHaveTextContent("Failed to share the news")
        }
      )
    } finally {
      view.unmount()
      client.clear()
      if (originalShare) Object.defineProperty(navigator, "share", originalShare)
      else Reflect.deleteProperty(navigator, "share")
    }
  })

  it("wires share fallback title, accessible description, copy notification, and Escape close", async () => {
    const originalShare = Object.getOwnPropertyDescriptor(navigator, "share")
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true })
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    })

    const client = createTestClient()
    seedArticle(client, makeArticle({ title: "", title_en: "" }))
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    try {
      await user.click(screen.getByRole("button", { name: "Share this news" }))

      const dialog = await screen.findByRole("dialog", { name: "Share this news" })
      expect(dialog).toHaveAccessibleDescription("Choose how you'd like to share this link.")

      const telegramLink = within(dialog).getByRole("link", { name: "Telegram" })
      expect(telegramLink.getAttribute("href")).toContain(
        `text=${encodeURIComponent("University news")}`
      )

      await user.click(within(dialog).getByRole("button", { name: "Copy link" }))
      expect(await screen.findByRole("status")).toHaveTextContent("Link copied to clipboard")

      await user.keyboard("{Escape}")
      expect(screen.queryByRole("dialog", { name: "Share this news" })).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
      if (originalShare) Object.defineProperty(navigator, "share", originalShare)
      else Reflect.deleteProperty(navigator, "share")
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard)
      else Reflect.deleteProperty(navigator, "clipboard")
    }
  })

  it("renders translated share channel labels from i18n in the share dialog", async () => {
    const originalShare = Object.getOwnPropertyDescriptor(navigator, "share")
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true })

    const customNews = structuredClone(enNews)
    customNews.shareDialog.options = {
      ...customNews.shareDialog.options,
      telegram: "Share on Telegram",
      whatsapp: "Share on WhatsApp",
      email: "Share via Email",
    }
    const customI18n = createInstance()
    await customI18n.use(initReactI18next).init({
      lng: "en",
      fallbackLng: "en",
      ns: ["common", "navigation", "news"],
      defaultNS: "common",
      interpolation: { escapeValue: false },
      initAsync: false,
      react: { useSuspense: false },
      resources: {
        en: {
          common: structuredClone(enCommon),
          navigation: structuredClone(enNavigation),
          news: customNews,
        },
      },
    })

    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client, { i18nInstance: customI18n })
    try {
      await user.click(screen.getByRole("button", { name: "Share this news" }))

      const dialog = await screen.findByRole("dialog", { name: "Share this news" })
      expect(within(dialog).getByRole("link", { name: "Share on Telegram" })).toBeInTheDocument()
      expect(within(dialog).getByRole("link", { name: "Share on WhatsApp" })).toBeInTheDocument()
      expect(within(dialog).getByRole("link", { name: "Share via Email" })).toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
      if (originalShare) Object.defineProperty(navigator, "share", originalShare)
      else Reflect.deleteProperty(navigator, "share")
    }
  })

  it("forwards the active language to anonymous interaction requests", async () => {
    fixture.user = null
    fixture.language = "ru"
    useAuthStore.setState({ user: null, loading: false })

    let capturedAcceptLanguage: string | null = null
    server.use(
      http.get(`*/news/${ARTICLE_ID}/interactions`, ({ request }) => {
        capturedAcceptLanguage = request.headers.get("accept-language")
        return HttpResponse.json({
          likes_count: 4,
          is_liked: false,
          comments: [],
          comments_count: 0,
        })
      })
    )

    const client = createTestClient()
    seedArticle(client, makeArticle(), { language: "ru", anonymous: true })
    const view = renderNewsDetail(client, { i18nInstance: createI18nInstance("ru") })
    try {
      await waitFor(() => expect(capturedAcceptLanguage).toBe("ru"))
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("cancels the previous toast timer when a new notification replaces it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const originalShare = Object.getOwnPropertyDescriptor(navigator, "share")
    const shareMock = vi.fn<NonNullable<typeof navigator.share>>()
    Object.defineProperty(navigator, "share", { value: shareMock, configurable: true })

    const client = new QueryClient({
      defaultOptions: {
        queries: { retryDelay: 0, gcTime: Number.POSITIVE_INFINITY },
      },
    })
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const view = renderNewsDetail(client)
    try {
      shareMock.mockRejectedValueOnce(new Error("Share rejected"))
      await withExpectedConsole(
        "error",
        (args) => args[0] instanceof Error && args[0].message === "Share rejected",
        async () => {
          await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Share this news" }))
          })
        }
      )
      expect(screen.getByRole("alert")).toHaveTextContent("Failed to share the news")

      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(screen.getByRole("alert")).toHaveTextContent("Failed to share the news")

      shareMock.mockResolvedValueOnce(undefined)
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Share this news" }))
      })
      expect(screen.getByRole("status")).toHaveTextContent("Share sheet opened")

      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByRole("status")).toHaveTextContent("Share sheet opened")

      act(() => {
        vi.advanceTimersByTime(1500)
      })
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
      vi.useRealTimers()
      if (originalShare) Object.defineProperty(navigator, "share", originalShare)
      else Reflect.deleteProperty(navigator, "share")
    }
  })

  it("shows delete confirmation copy, disables controls while deletion is pending, and resets them after failure", async () => {
    document.cookie = "csrf_token=example-csrf-value; path=/"
    const deleteDeferred = deferred<void>()
    server.use(
      http.delete(`*/news/${ARTICLE_ID}`, async () => {
        await deleteDeferred.promise
        return new HttpResponse(null, { status: 500 })
      })
    )

    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    try {
      await user.click(screen.getByRole("button", { name: "Delete news" }))

      const dialog = screen.getByRole("alertdialog", { name: "Delete news?" })
      expect(dialog).toHaveAccessibleDescription("This action cannot be undone. Confirm deletion.")

      const confirmButton = within(dialog).getByRole("button", { name: "Delete" })
      const cancelButton = within(dialog).getByRole("button", { name: "Cancel" })
      expect(confirmButton).toBeEnabled()
      expect(confirmButton).toHaveAttribute("aria-busy", "false")

      await user.click(confirmButton)

      await waitFor(() => {
        expect(confirmButton).toBeDisabled()
        expect(confirmButton).toHaveAttribute("aria-busy", "true")
        expect(cancelButton).toBeDisabled()
        expect(screen.getByRole("button", { name: "Delete news" })).toBeDisabled()
        expect(screen.getByRole("button", { name: "Edit news" })).toBeDisabled()
      })

      await act(async () => deleteDeferred.resolve())

      await waitFor(() => {
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      })
      expect(screen.getByRole("button", { name: "Delete news" })).toBeEnabled()
      expect(screen.getByRole("button", { name: "Edit news" })).toBeEnabled()
      expect(screen.getByRole("alert")).toHaveTextContent("Failed to delete the news")
    } finally {
      await act(async () => deleteDeferred.resolve())
      view.unmount()
      client.clear()
    }
  })

  it("announces deletion success after deleting an article", async () => {
    document.cookie = "csrf_token=example-csrf-value; path=/"
    server.use(http.delete(`*/news/${ARTICLE_ID}`, () => HttpResponse.json({ ok: true })))

    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    try {
      await user.click(screen.getByRole("button", { name: "Delete news" }))
      const dialog = screen.getByRole("alertdialog", { name: "Delete news?" })
      await user.click(within(dialog).getByRole("button", { name: "Delete" }))

      expect(await screen.findByRole("status")).toHaveTextContent("News deleted")
      expect(fixture.navigate).toHaveBeenCalledWith({ to: "/news" })
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("populates empty edit form fallbacks cleanly and closes the edit dialog on cancel", async () => {
    fixture.language = "ru"
    const client = createTestClient()
    seedArticle(
      client,
      makeArticle({
        title: "",
        content: "",
        title_en: "",
        content_en: "",
        image_url: "",
      }),
      { language: "ru" }
    )
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client, { i18nInstance: createI18nInstance("ru") })
    try {
      await user.click(screen.getByRole("button", { name: "Редактировать новость" }))

      const dialog = screen.getByRole("dialog", { name: "Редактировать новость" })
      expect(within(dialog).getByLabelText(/^Заголовок\s*\*?$/u)).toHaveValue("")
      expect(within(dialog).getByLabelText(/^Текст новости\s*\*?$/u)).toHaveValue("")
      expect(within(dialog).getByLabelText("Заголовок (английский)")).toHaveValue("")
      expect(within(dialog).getByLabelText("Текст новости (английский)")).toHaveValue("")
      expect(
        within(dialog).queryByRole("img", { name: "Предпросмотр изменённого изображения новости" })
      ).not.toBeInTheDocument()

      await user.click(within(dialog).getByRole("button", { name: "Отмена" }))
      expect(
        screen.queryByRole("dialog", { name: "Редактировать новость" })
      ).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("refreshes edit dialog initial values once async article data finishes loading", async () => {
    fixture.language = "ru"
    const articleDeferred = deferred<void>()
    server.use(
      http.get(`*/news/${ARTICLE_ID}`, async () => {
        await articleDeferred.promise
        return HttpResponse.json(
          makeArticle({
            title: "Загруженный заголовок",
            content: "Загруженный текст статьи",
            title_en: "Loaded English Title",
            content_en: "Loaded English Content",
          })
        )
      }),
      http.get(`*/news/${ARTICLE_ID}/interactions`, () =>
        HttpResponse.json({
          likes_count: 1,
          is_liked: false,
          comments: [],
          comments_count: 0,
        })
      )
    )

    const client = createTestClient()
    const user = userEvent.setup()
    const view = renderNewsDetail(client, { i18nInstance: createI18nInstance("ru") })
    try {
      await act(async () => articleDeferred.resolve())
      await screen.findByRole("heading", { name: "Загруженный заголовок" })

      await user.click(screen.getByRole("button", { name: "Редактировать новость" }))
      const dialog = screen.getByRole("dialog", { name: "Редактировать новость" })
      expect(within(dialog).getByLabelText(/^Заголовок\s*\*?$/u)).toHaveValue(
        "Загруженный заголовок"
      )
      expect(within(dialog).getByLabelText(/^Текст новости\s*\*?$/u)).toHaveValue(
        "Загруженный текст статьи"
      )
    } finally {
      await act(async () => articleDeferred.resolve())
      view.unmount()
      client.clear()
    }
  })

  it("resets comment editor draft when switching between authenticated users", async () => {
    fixture.user = STUDENT_USER
    useAuthStore.setState({ user: STUDENT_USER, loading: false })

    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    try {
      const commentBox = screen.getByRole("textbox", { name: "Write a new comment" })
      await user.type(commentBox, "Private draft for first user")
      expect(commentBox).toHaveValue("Private draft for first user")

      fixture.user = SECOND_STUDENT_USER
      act(() => {
        useAuthStore.setState({ user: SECOND_STUDENT_USER, loading: false })
      })
      view.rerenderWith()

      expect(screen.getByRole("textbox", { name: "Write a new comment" })).toHaveValue("")
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("resets comments error state when signing out from an empty-id user to anonymous", async () => {
    document.cookie = "csrf_token=example-csrf-value; path=/"
    const emptyIdUser: User = { ...STUDENT_USER, id: "" }
    fixture.user = emptyIdUser
    useAuthStore.setState({ user: null, loading: false })
    server.use(
      http.post(`*/news/${ARTICLE_ID}/comment`, () => new HttpResponse(null, { status: 500 }))
    )

    const client = createTestClient()
    seedArticle(client, makeArticle(), { anonymous: true })
    seedInteractions(client, ARTICLE_ID, { anonymous: true })
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    try {
      const commentsSection = screen.getByRole("region", { name: "Comments" })
      await user.type(
        within(commentsSection).getByRole("textbox", { name: "Write a new comment" }),
        "Draft before sign out"
      )
      await user.click(within(commentsSection).getByRole("button", { name: "Submit" }))

      expect(await within(commentsSection).findByRole("alert")).toHaveTextContent(
        "The action could not be confirmed."
      )

      fixture.user = null
      view.rerenderWith()

      const updatedCommentsSection = screen.getByRole("region", { name: "Comments" })
      expect(within(updatedCommentsSection).queryByRole("alert")).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("displays the live interactions comments count ahead of the article summary count", () => {
    const client = createTestClient()
    seedArticle(client, makeArticle({ comments_count: 0 }))
    seedInteractions(client, ARTICLE_ID, {
      comments: [makeComment()],
      comments_count: 3,
    })

    const view = renderNewsDetail(client)
    try {
      const commentsSection = screen.getByRole("region", { name: "Comments" })
      expect(within(commentsSection).getByRole("heading").parentElement).toHaveTextContent("3")
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("falls back to an empty title and hero fallback caption when a cached article omits title fields", () => {
    const client = createTestClient()
    client.setQueryData(["news", ARTICLE_ID, "en"], {
      id: ARTICLE_ID,
      content: "Article body",
      created_at: "2026-08-01T10:00:00.000Z",
      image_url: "https://example.test/cover.jpg",
      image_url_optimized: null,
      likes_count: 0,
      comments_count: 0,
      is_liked: false,
    })
    seedInteractions(client, ARTICLE_ID)

    const view = renderNewsDetail(client)
    try {
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("")
      expect(document.title).toBe("| GUU Ecosystem")
      expect(screen.getByText(enNews.alt.heroFallback)).toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("falls back to empty body content, omits reading time, and uses brand SEO description when a cached article omits content fields", () => {
    const client = createTestClient()
    client.setQueryData(["news", ARTICLE_ID, "en"], {
      id: ARTICLE_ID,
      title: "Cached title",
      created_at: "2026-08-01T10:00:00.000Z",
      image_url: null,
      image_url_optimized: null,
      likes_count: 0,
      comments_count: 0,
      is_liked: false,
    })
    seedInteractions(client, ARTICLE_ID)

    const view = renderNewsDetail(client)
    try {
      expect(screen.getByRole("heading", { level: 1, name: "Cached title" })).toBeInTheDocument()
      expect(screen.queryByText(/min read/i)).not.toBeInTheDocument()
      expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
        "content",
        enNavigation.brandDescription
      )
      const commentsSection = screen.getByRole("region", { name: "Comments" })
      const bodyParagraphs = Array.from(screen.getByRole("article").querySelectorAll("p")).filter(
        (paragraph) => !commentsSection.contains(paragraph)
      )
      expect(bodyParagraphs).toEqual([])
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("closes the edit dialog and discards its draft when switching from admin to student", async () => {
    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    try {
      await user.click(screen.getByRole("button", { name: "Edit news" }))
      const dialog = screen.getByRole("dialog", { name: "Edit news" })
      const titleInput = within(dialog).getByLabelText(/^Title\s*\*?$/u)
      await user.clear(titleInput)
      await user.type(titleInput, "Admin private draft")
      expect(titleInput).toHaveValue("Admin private draft")

      fixture.user = STUDENT_USER
      act(() => {
        useAuthStore.setState({ user: STUDENT_USER, loading: false })
      })
      view.rerenderWith()

      expect(screen.queryByRole("dialog", { name: "Edit news" })).not.toBeInTheDocument()
      expect(screen.queryByDisplayValue("Admin private draft")).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("closes the edit dialog and discards its draft when switching from one admin to another", async () => {
    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    try {
      await user.click(screen.getByRole("button", { name: "Edit news" }))
      const dialog = screen.getByRole("dialog", { name: "Edit news" })
      const titleInput = within(dialog).getByLabelText(/^Title\s*\*?$/u)
      await user.clear(titleInput)
      await user.type(titleInput, "Admin private draft")
      expect(titleInput).toHaveValue("Admin private draft")

      fixture.user = SECOND_ADMIN_USER
      act(() => {
        useAuthStore.setState({ user: SECOND_ADMIN_USER, loading: false })
      })
      view.rerenderWith()

      expect(screen.queryByRole("dialog", { name: "Edit news" })).not.toBeInTheDocument()
      expect(screen.queryByDisplayValue("Admin private draft")).not.toBeInTheDocument()

      await user.click(screen.getByRole("button", { name: "Edit news" }))
      const reopenedDialog = screen.getByRole("dialog", { name: "Edit news" })
      expect(within(reopenedDialog).getByLabelText(/^Title\s*\*?$/u)).toHaveValue("News item 1")
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("closes the delete confirmation dialog when switching from admin to student", async () => {
    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    try {
      await user.click(screen.getByRole("button", { name: "Delete news" }))
      expect(screen.getByRole("alertdialog", { name: "Delete news?" })).toBeInTheDocument()

      fixture.user = STUDENT_USER
      act(() => {
        useAuthStore.setState({ user: STUDENT_USER, loading: false })
      })
      view.rerenderWith()

      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("never mounts the previous admin's unsaved draft when a second admin reopens edit", async () => {
    fixture.user = ADMIN_USER
    const client = createTestClient()
    seedArticle(client, makeArticle())
    seedInteractions(client, ARTICLE_ID)
    const user = userEvent.setup()
    const view = renderNewsDetail(client)
    const holdReload = deferred<void>()
    const seenTitleValues: string[] = []
    const record = (nodes: NodeList) => {
      for (const node of nodes) {
        if (node instanceof HTMLInputElement && node.id === "edit-title") {
          seenTitleValues.push(node.value)
        }
        if (node instanceof Element) {
          for (const el of node.querySelectorAll<HTMLInputElement>("#edit-title")) {
            seenTitleValues.push(el.value)
          }
        }
      }
    }
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        record(mutation.addedNodes)
        record(mutation.removedNodes)
      }
    })
    try {
      await user.click(screen.getByRole("button", { name: "Edit news" }))
      const dialog = screen.getByRole("dialog", { name: "Edit news" })
      const titleInput = within(dialog).getByLabelText(/^Title\s*\*?$/u)
      await user.clear(titleInput)
      await user.type(titleInput, "Admin private draft")
      expect(titleInput).toHaveValue("Admin private draft")

      fixture.user = SECOND_ADMIN_USER
      act(() => {
        useAuthStore.setState({ user: SECOND_ADMIN_USER, loading: false })
      })
      view.rerenderWith()

      server.use(
        http.get(`*/news/${ARTICLE_ID}`, async () => {
          await holdReload.promise
          return HttpResponse.json(makeArticle())
        })
      )

      observer.observe(document.body, { childList: true, subtree: true })

      await user.click(screen.getByRole("button", { name: "Edit news" }))
      for (const mutation of observer.takeRecords()) {
        record(mutation.addedNodes)
        record(mutation.removedNodes)
      }
      observer.disconnect()

      expect(seenTitleValues).not.toContain("Admin private draft")
      expect(screen.getByRole("status")).toBeInTheDocument()
    } finally {
      observer.disconnect()
      holdReload.resolve()
      view.unmount()
      client.clear()
    }
  })
})
