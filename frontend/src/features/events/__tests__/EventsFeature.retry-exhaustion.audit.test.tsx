import { act, fireEvent, render, screen } from "@testing-library/react"
import {
  notifyManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router"
import { http, HttpResponse } from "msw"
import { expect, it, vi } from "vitest"
import * as v from "valibot"

// This test is about paging, not about typing. The real debounce timers would
// end outside act() on a loaded machine, and the strict console fails the run.
vi.mock("@/hooks/useDebounced", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useDebounced")>()),
  useDebounced: (value: unknown) => value,
}))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/features/events/components/EventsHeader", () => ({
  EventsHeader: () => null,
}))
vi.mock("@/features/events/components/EventFormDialog", () => ({
  EventFormDialog: () => null,
}))
vi.mock("@/features/events/components/EventsShortcutsOverlay", () => ({
  EventsShortcutsOverlay: () => null,
}))
vi.mock("@/components/events/EventCard/EventCard", () => ({
  default: ({ title }: { title: string }) => <article>{title}</article>,
}))

import { resetEtagCache } from "@/api/client"
import { eventsListQueryKey, type EventsListFilters } from "@/api/hooks/events"
import { LanguageProvider } from "@/contexts/LanguageContext"
import { EventsFeature } from "@/features/events/EventsFeature"
import i18n from "@/i18n/config"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"

const searchSchema = v.object({
  sort: v.optional(v.picklist(["newest", "popular", "upcoming"])),
})

type RetryExhaustionScenario = {
  initialEntry: string
  filters: EventsListFilters
  expectedOrder: string | null
  fireSentinel: boolean
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function installIntersectionObserverStub(fireSentinel: boolean) {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      readonly root: Element | Document | null
      readonly rootMargin: string
      readonly scrollMargin = "0px"
      readonly thresholds: ReadonlyArray<number>
      private readonly callback: IntersectionObserverCallback
      private disconnected = false

      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.callback = callback
        this.root = options?.root ?? null
        this.rootMargin = options?.rootMargin ?? "0px"
        const threshold = options?.threshold ?? 0
        this.thresholds = Array.isArray(threshold) ? threshold : [threshold]
      }

      observe(target: Element) {
        if (!fireSentinel) return
        queueMicrotask(() => {
          if (this.disconnected) return
          const rect = target.getBoundingClientRect()
          const entry: IntersectionObserverEntry = {
            boundingClientRect: rect,
            intersectionRatio: 1,
            intersectionRect: rect,
            isIntersecting: true,
            rootBounds: null,
            target,
            time: 0,
          }
          this.callback([entry], this)
        })
      }

      unobserve(_target: Element) {}

      disconnect() {
        this.disconnected = true
      }

      takeRecords(): IntersectionObserverEntry[] {
        return []
      }
    }
  )
}

const makeEvent = (id: string, title: string, participantCount: number) => ({
  id,
  title,
  created_at: "2026-10-01T10:00:00Z",
  created_by: testUser.id,
  starts_at: "2026-10-10T10:00:00Z",
  ends_at: "2026-10-10T11:00:00Z",
  is_active: true,
  is_registered: false,
  participant_count: participantCount,
  my_qr_token: null,
})

async function verifyRetryExhaustion({
  initialEntry,
  filters,
  expectedOrder,
  fireSentinel,
}: RetryExhaustionScenario) {
  const oldOnline = onlineManager.isOnline()
  const oldAuth = useAuthStore.getState()
  const oldLanguage = i18n.language
  const oldSelectedLanguage = window.__UE_SELECTED_LANG__
  const notifications: Array<() => void> = []
  const pendingWaits = new Set<() => void>()
  const unexpectedResponseGate = deferred()
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        retryDelay: 0,
        gcTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  })
  const queryKey = eventsListQueryKey(filters)
  const state = () => client.getQueryState(queryKey)
  let view: ReturnType<typeof render> | undefined
  let unsubscribe = () => {}
  let manualRetry = false
  let terminalErrorObserved = false
  let restartedAfterExhaustion = false
  let firstPageRequests = 0
  let cursorRequests = 0
  let unexpectedCursorRequests = 0

  // The timeout diagnoses absent transitions, never proves request quiescence.
  function awaitCacheCondition(label: string, predicate: () => boolean): Promise<void> {
    if (predicate()) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      let remove = () => {}
      const dispose = () => {
        clearTimeout(timeout)
        remove()
        pendingWaits.delete(dispose)
      }
      const timeout = setTimeout(() => {
        const current = state()
        const pagesLength = client.getQueryData<{ pages: unknown[] }>(queryKey)?.pages.length ?? 0
        dispose()
        reject(
          new Error(
            `Expected events query transition did not occur (${label}): first=${firstPageRequests} cursor=${cursorRequests} unexpected=${unexpectedCursorRequests} pages=${pagesLength} status=${current?.status} fetchStatus=${current?.fetchStatus} terminal=${terminalErrorObserved} manual=${manualRetry}`
          )
        )
      }, 5000)
      remove = client.getQueryCache().subscribe(() => {
        if (!predicate()) return
        dispose()
        resolve()
      })
      pendingWaits.add(dispose)
    })
  }

  async function flushNotifications() {
    for (let round = 0; round < 50; round += 1) {
      const batch = notifications.splice(0)
      await act(async () => {
        for (const callback of batch) callback()
      })
      if (notifications.length === 0) return
    }
    throw new Error("Events notification queue did not settle")
  }

  const first = makeEvent("550e8400-e29b-41d4-a716-446655440101", "First event", 10)
  const second = makeEvent("550e8400-e29b-41d4-a716-446655440102", "Recovered event", 20)
  const third = makeEvent("550e8400-e29b-41d4-a716-446655440103", "Continued event", 5)

  try {
    resetEtagCache()
    window.localStorage.clear()
    window.localStorage.setItem("ue:language", "en")
    window.__UE_SELECTED_LANG__ = "en"
    await i18n.changeLanguage("en")
    acceptBrowserSessionGeneration()
    useAuthStore.setState({
      user: { ...testUser },
      loading: false,
      pendingMfa: null,
    })
    acceptBrowserSessionGeneration()
    onlineManager.setOnline(true)
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(true)
    installIntersectionObserverStub(fireSentinel)
    notifyManager.setScheduler((callback) => {
      notifications.push(callback)
    })

    server.use(
      http.get("*/api/v1/events", async ({ request }) => {
        const url = new URL(request.url)
        expect(url.searchParams.get("limit")).toBe("12")
        expect(url.searchParams.get("is_active")).toBe("true")
        expect(url.searchParams.get("order")).toBe(expectedOrder)
        const cursor = url.searchParams.get("cursor")
        if (cursor === null) {
          firstPageRequests += 1
          return HttpResponse.json({
            items: [first],
            total: 3,
            limit: 12,
            cursor: null,
            next_cursor: "audit-next",
            has_more: true,
          })
        }

        cursorRequests += 1
        if (manualRetry) {
          if (cursor === "audit-next") {
            return HttpResponse.json({
              items: [second],
              total: 3,
              limit: 12,
              cursor: "audit-next",
              next_cursor: "audit-next-2",
              has_more: true,
            })
          }
          expect(cursor).toBe("audit-next-2")
          return HttpResponse.json({
            items: [third],
            total: 3,
            limit: 12,
            cursor: "audit-next-2",
            next_cursor: null,
            has_more: false,
          })
        }

        expect(cursor).toBe("audit-next")
        if (cursorRequests <= 2) {
          return HttpResponse.text("Controlled next-page failure", { status: 500 })
        }

        // Bound the faulty effect: a third request stays pending until cleanup.
        unexpectedCursorRequests += 1
        await unexpectedResponseGate.promise
        return HttpResponse.text("Released during cleanup", { status: 500 })
      })
    )

    unsubscribe = client.getQueryCache().subscribe(() => {
      const current = state()
      if (!current) return
      if (current.status === "error" && current.fetchStatus === "idle") {
        terminalErrorObserved = true
      }
      if (terminalErrorObserved && !manualRetry && current.fetchStatus === "fetching") {
        restartedAfterExhaustion = true
      }
    })

    const rootRoute = createRootRoute()
    const eventsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/events",
      validateSearch: (search: Record<string, unknown>) => v.parse(searchSchema, search),
      component: EventsFeature,
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([eventsRoute]),
      history: createMemoryHistory({ initialEntries: [initialEntry] }),
    })
    await router.load()
    view = render(
      <QueryClientProvider client={client}>
        <LanguageProvider>
          <RouterProvider<typeof router> router={router} />
        </LanguageProvider>
      </QueryClientProvider>
    )

    await awaitCacheCondition("initial-success", () => state()?.status === "success")
    await flushNotifications()
    await awaitCacheCondition("terminal-error", () => terminalErrorObserved)
    await flushNotifications()

    expect(firstPageRequests).toBe(1)
    expect(state()?.error).toMatchObject({ response: { status: 500 } })
    expect(restartedAfterExhaustion).toBe(false)
    expect(cursorRequests).toBe(2)
    expect(unexpectedCursorRequests).toBe(0)
    expect(state()).toMatchObject({ status: "error", fetchStatus: "idle" })
    expect(screen.getByText("First event")).toBeInTheDocument()
    expect(screen.getByRole("alert")).toBeInTheDocument()

    manualRetry = true
    fireEvent.click(screen.getByRole("button", { name: i18n.t("common:statuses.tryAgain") }))
    await awaitCacheCondition(
      "retry-first-page",
      () => firstPageRequests === 2 && state()?.status === "success"
    )
    await flushNotifications()
    await awaitCacheCondition("retry-second-page", () => {
      const data = client.getQueryData<{ pages: unknown[] }>(queryKey)
      return (data?.pages.length ?? 0) >= 2 && state()?.fetchStatus === "idle"
    })
    await flushNotifications()
    await awaitCacheCondition("retry-third-page", () => {
      const data = client.getQueryData<{ pages: unknown[] }>(queryKey)
      return data?.pages.length === 3 && state()?.fetchStatus === "idle"
    })
    await flushNotifications()

    expect(cursorRequests).toBe(4)
    expect(screen.getByText("First event")).toBeInTheDocument()
    expect(screen.getByText("Recovered event")).toBeInTheDocument()
    expect(screen.getByText("Continued event")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(state()).toMatchObject({ status: "success", fetchStatus: "idle" })
    expect(client.getQueryData(queryKey)).toMatchObject({
      pages: [
        { next_cursor: "audit-next" },
        { next_cursor: "audit-next-2", has_more: true },
        { next_cursor: null, has_more: false },
      ],
    })
  } finally {
    view?.unmount()
    unsubscribe()
    for (const dispose of pendingWaits) dispose()
    try {
      await client.cancelQueries()
    } finally {
      unexpectedResponseGate.resolve()
      client.clear()
      resetEtagCache()
      notifications.length = 0
      notifyManager.setScheduler((callback) => {
        setTimeout(callback, 0)
      })
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
      onlineManager.setOnline(oldOnline)
      useAuthStore.setState({
        user: oldAuth.user,
        loading: oldAuth.loading,
        pendingMfa: oldAuth.pendingMfa,
      })
      window.localStorage.clear()
      acceptBrowserSessionGeneration()
      await i18n.changeLanguage(oldLanguage)
      if (oldSelectedLanguage === undefined) delete window.__UE_SELECTED_LANG__
      else window.__UE_SELECTED_LANG__ = oldSelectedLanguage
    }
  }
}

it(
  "stops sentinel pagination after retry exhaustion on the default view and recovers on retry",
  () =>
    verifyRetryExhaustion({
      initialEntry: "/events",
      filters: {
        language: "en",
        is_active: true,
        search: "",
        location: "",
        limit: 12,
        order: "starts_at_desc",
      },
      expectedOrder: "starts_at_desc",
      fireSentinel: true,
    }),
  20000
)

it(
  "stops automatic pagination after retry exhaustion on the popular sort view and recovers on retry",
  () =>
    verifyRetryExhaustion({
      initialEntry: "/events?sort=popular",
      filters: {
        language: "en",
        is_active: true,
        search: "",
        location: "",
        limit: 12,
      },
      expectedOrder: null,
      fireSentinel: false,
    }),
  20000
)
