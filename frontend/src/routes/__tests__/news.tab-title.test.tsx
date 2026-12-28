import { act, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  HeadContent,
  Outlet,
  RouterProvider,
  type AnyRoute,
} from "@tanstack/react-router"
import type { ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"
import { SEO, SeoReadinessProvider } from "@/components/ui/SEO"
import { createI18nInstance } from "@/i18n/config"
import enNavigation from "@/i18n/locales/en/navigation.json"
import enNews from "@/i18n/locales/en/news.json"
import { RootSeoGapFallback, Route as ProductionRootRoute } from "../__root"
import { Route as NewsFileRoute } from "../_auth/news.index"

// The list query answers after the page is on screen, as it does whenever the
// loader could not warm the cache (it swallows its own failures, and on a full
// load of /news it does not run in the browser at all).
const feed = vi.hoisted(() => {
  let items: unknown[] | undefined
  const listeners = new Set<() => void>()
  return {
    read: () => items,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    deliver: (next: unknown[]) => {
      items = next
      listeners.forEach((listener) => listener())
    },
  }
})

// The card view is its own chunk; holding it keeps the download in flight.
const cardViewChunk = vi.hoisted(() => {
  let release!: () => void
  const arrived = new Promise<void>((resolve) => {
    release = resolve
  })
  return { arrived, release }
})

vi.mock("@/api/hooks/news", async () => {
  const { useSyncExternalStore } = await import("react")
  return {
    NEWS_PAGE_SIZE: 12,
    prefetchNewsListQuery: async () => undefined,
    useNewsListQuery: () => {
      const items = useSyncExternalStore(feed.subscribe, feed.read)
      return {
        news: items ?? [],
        queryKey: ["news", "list", { language: "en", limit: 12 }],
        isPending: items === undefined,
        isLoading: items === undefined,
        isError: false,
        isFetching: items === undefined,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: () => undefined,
      }
    },
  }
})
vi.mock("@/components/news/NewsCardView", async () => {
  await cardViewChunk.arrived
  return { NewsCardView: ({ title }: { title: string }) => <h3>{title}</h3> }
})
vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { role: "student" } }) }))
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ language: "en" }) }))
vi.mock("@/hooks/useNewsInteraction", () => ({
  useNewsInteraction: () => ({ interactions: undefined, toggleLikeAsync: async () => undefined }),
}))

const BRAND_TITLE = enNavigation.brandName
const DASHBOARD_TITLE = "Dashboard | University Ecosystem"
const NEWS_TITLE = `${enNews.pageTitle} | University Ecosystem`
const ARTICLE: NewsItem = {
  id: "article-chemistry",
  title: "Chemistry lecture",
  content: "Room 201 update",
  title_en: null,
  content_en: null,
  created_at: "2026-03-10T09:00:00Z",
}

function createApp() {
  const rootRoute = createRootRoute({
    head: (options) => ProductionRootRoute.options.head!(options as never),
    component: () => (
      <>
        <HeadContent />
        <RootSeoGapFallback />
        <Outlet />
      </>
    ),
  })
  const authRoute = createRoute({
    getParentRoute: () => rootRoute as never,
    id: "_auth",
    component: () => <Outlet />,
  })
  const dashboardRoute = createRoute({
    getParentRoute: () => authRoute as never,
    path: "/dashboard",
    component: () => <SEO title="Dashboard" />,
  })
  const newsRoute = createRoute({
    getParentRoute: () => authRoute as never,
    path: "/news",
    loader: NewsFileRoute.options.loader as never,
    shouldReload: NewsFileRoute.options.shouldReload,
    validateSearch: NewsFileRoute.options.validateSearch as never,
    component: NewsFileRoute.options.component,
  })
  return createRouter({
    routeTree: rootRoute.addChildren([
      authRoute.addChildren([
        dashboardRoute as unknown as AnyRoute,
        newsRoute as unknown as AnyRoute,
      ]) as unknown as AnyRoute,
    ]),
    history: createMemoryHistory({ initialEntries: ["/dashboard"] }),
    context: { queryClient: new QueryClient() },
    // As in router.ts, the pending state replaces the page as soon as it can; the
    // 500 ms minimum is left out, so that no case here waits for real time.
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
    defaultPendingComponent: () => <div data-testid="route-pending" />,
  })
}

// Every value the browser tab shows, in order, without repeats.
function recordTabTitles() {
  const titles = [document.title]
  const observer = new MutationObserver(() => {
    if (document.title !== titles[titles.length - 1]) titles.push(document.title)
  })
  observer.observe(document.head, { childList: true, subtree: true, characterData: true })
  return { titles, stop: () => observer.disconnect() }
}

describe("the News tab title", () => {
  const previousLanguage = window.__UE_SELECTED_LANG__
  let stopRecording: (() => void) | undefined

  afterEach(() => {
    stopRecording?.()
    window.__UE_SELECTED_LANG__ = previousLanguage
  })

  it("stays put while the first news card is still downloading", async () => {
    window.__UE_SELECTED_LANG__ = "en"
    const router = createApp()
    await act(async () => {
      await router.load()
      render(
        <I18nextProvider i18n={createI18nInstance("en")}>
          <QueryClientProvider client={new QueryClient()}>
            <SeoReadinessProvider>
              <RouterProvider router={router as never} />
            </SeoReadinessProvider>
          </QueryClientProvider>
        </I18nextProvider>
      )
    })
    expect(document.title).toBe(DASHBOARD_TITLE)
    const recording = recordTabTitles()
    stopRecording = recording.stop

    await act(async () => {
      await router.navigate({ to: "/news" as never })
    })
    const heading = await screen.findByRole("heading", { name: enNews.pageTitle })
    expect(document.title).toBe(NEWS_TITLE)

    await act(async () => feed.deliver([ARTICLE]))

    expect(document.title).toBe(NEWS_TITLE)
    expect(screen.queryByTestId("route-pending")).not.toBeInTheDocument()
    expect(heading).toBeVisible()

    await act(async () => cardViewChunk.release())
    expect(await screen.findByRole("heading", { name: ARTICLE.title })).toBeVisible()

    // The brand title belongs to the route's own loading state. After the page
    // has named the tab, nothing may rename it again.
    expect(recording.titles).toEqual([DASHBOARD_TITLE, BRAND_TITLE, NEWS_TITLE])
  })
})
