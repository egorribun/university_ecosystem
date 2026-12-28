import { render, screen, fireEvent, act } from "@testing-library/react"
import type { ComponentType } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/* ──────────────────────────────────────────────────────────────────────────
 * EventsFeature.branches.test.tsx — drives the uncovered orchestration logic
 * the feature has no primary test for:
 *   - getDateRangeBounds today/week/month/null (28-57)
 *   - handleURLChange set + delete branches (86-88)
 *   - eventsListFilters is_active mapping per tab (121)
 *   - rawEvents / loading flags per tab (156, 159-160)
 *   - client-side category filter (167-171)
 *   - client-side date-range filter (175-182)
 *   - sort modes popular / upcoming (185-192)
 *   - refreshEvents resetEtagCache + invalidateQueries (201-202)
 *
 * EventsFeature is a pure orchestrator (no primary test existed). The heavy
 * child components are stubbed so their props (onTabChange, onSortChange,
 * fetchNextPage, refreshEvents, eventsCount, …) become observable buttons /
 * data attributes. `useSearch` / `useNavigate` / the two events query hooks
 * are module-mocked — NEVER MSW.
 * ────────────────────────────────────────────────────────────────────────── */

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
  withTranslation: () => (Component: ComponentType) => Component,
  Trans: ({ children }: { children?: React.ReactNode }) => children,
}))

vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))

const auth = vi.hoisted(() => ({
  user: { id: "u1", role: "student" } as { id: string; role: string } | null,
}))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: auth.user }) }))
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ language: "en" }) }))
const campusTimezone = vi.hoisted(() => ({ current: "Europe/Istanbul" as string | null }))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => campusTimezone.current,
}))
const online = vi.hoisted(() => ({ value: true }))
vi.mock("@/hooks/useOnlineStatus", () => ({ useOnlineStatus: () => online.value }))
/* Debounce → identity so client-side filters run synchronously off searchQuery. */
vi.mock("@/hooks/useDebounced", () => ({ useDebounced: (v: string) => v }))

/* Router search params + navigate. */
const search = vi.hoisted(() => ({ params: {} as Record<string, string | undefined> }))
const navigateSpy = vi.hoisted(() => ({ fn: vi.fn((..._a: unknown[]) => undefined) }))
vi.mock("@tanstack/react-router", () => ({
  useSearch: () => search.params,
  useNavigate: () => navigateSpy.fn,
}))

/* Events query hooks — module-mocked, the orchestrator reads their fields. */
const listQuery = vi.hoisted(() => ({
  events: [] as unknown[],
  isPending: false,
  isFetching: false,
  isFetchingNextPage: false,
  hasNextPage: false,
  fetchNextPage: vi.fn(),
  isError: false,
  total: null as number | null,
}))
const myQuery = vi.hoisted(() => ({
  data: undefined as ReturnType<typeof myPage> | undefined,
  isPending: false,
  isFetching: false,
  isError: false,
  refetch: vi.fn(),
}))
const queryCalls = vi.hoisted(() => ({
  list: [] as unknown[][],
  mine: [] as unknown[][],
}))
type MyPagingProbe = { onPrevious: () => void; onNext: () => void }
const pagingProbe = vi.hoisted(() => ({ value: undefined as MyPagingProbe | undefined }))
vi.mock("@/api/hooks/events", () => ({
  EVENTS_PAGE_SIZE: 12,
  useEventsListQuery: (...args: unknown[]) => {
    queryCalls.list.push(args)
    return listQuery
  },
  useMyEventsPageQuery: (...args: unknown[]) => {
    queryCalls.mine.push(args)
    return myQuery
  },
}))

const resetEtagSpy = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock("@/api/client", () => ({ resetEtagCache: () => resetEtagSpy.fn() }))

const invalidateSpy = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: invalidateSpy.fn }),
}))

const stableHeight = vi.hoisted(() => ({
  value: undefined as number | undefined,
  calls: [] as unknown[][],
}))
vi.mock("@/hooks/ui/useStableListHeight", () => ({
  useStableListHeight: (...args: unknown[]) => {
    stableHeight.calls.push(args)
    return stableHeight.value
  },
}))

vi.mock("@/hooks/useEventsKeyboardNav", () => ({
  useEventsKeyboardNav: () => ({ activeIndex: -1, registerRef: vi.fn() }),
}))

/* Lightweight child stubs that surface props as observable DOM. */
vi.mock("../components/EventsHeader", () => ({
  EventsHeader: (props: Record<string, unknown>) => (
    <div data-testid="header">
      <span data-testid="events-count">{String(props.eventsCount)}</span>
      <span data-testid="events-total">{String(props.eventsTotal)}</span>
      <span data-testid="header-admin">{String(props.isAdmin)}</span>
      <button onClick={() => (props.onTabChange as (v: string) => void)("my")}>tab-my</button>
      <button onClick={() => (props.onTabChange as (v: string) => void)("active")}>
        tab-active
      </button>
      <button onClick={() => (props.onTabChange as (v: string) => void)("archive")}>
        tab-archive
      </button>
      <button onClick={() => (props.onSortChange as (v: string) => void)("popular")}>
        sort-popular
      </button>
      <button onClick={() => (props.onSortChange as (v: string) => void)("upcoming")}>
        sort-upcoming
      </button>
      <button onClick={() => (props.onSortChange as (v: string) => void)("newest")}>
        sort-newest
      </button>
      <button onClick={() => (props.onCategoryChange as (v: string) => void)("lecture")}>
        cat-lecture
      </button>
      <button onClick={() => (props.onCategoryChange as (v: string) => void)("all")}>
        cat-all
      </button>
      <button onClick={() => (props.onSearchChange as (v: string) => void)("hack")}>
        search-set
      </button>
      <button onClick={() => (props.onSearchChange as (v: string) => void)("")}>
        search-clear
      </button>
      <button onClick={() => (props.onDateRangeChange as (v: string) => void)("today")}>
        dr-today
      </button>
      <button onClick={() => (props.onLocationChange as (v: string) => void)("hall")}>
        loc-set
      </button>
      <button onClick={() => (props.onAddClick as () => void)()}>header-add</button>
    </div>
  ),
}))
vi.mock("../components/EventsList", () => ({
  EventsList: (props: Record<string, unknown>) => {
    // Keeps the latest My Events callbacks reachable so a test can invoke a
    // Previous callback directly, including one captured before a scope change.
    pagingProbe.value = props.myPagination as MyPagingProbe | undefined
    return (
      <div data-testid="list">
        <span data-testid="list-count">{(props.eventsList as unknown[]).length}</span>
        <span data-testid="list-order">
          {(props.eventsList as Array<{ id: string }>).map(({ id }) => id).join(",")}
        </span>
        <span data-testid="list-initial-loading">{String(props.isInitialLoading)}</span>
        <span data-testid="list-fetching">{String(props.isFetching)}</span>
        <span data-testid="list-has-next">{String(props.hasNextPage)}</span>
        <button onClick={() => (props.onResetFilters as () => void)()}>list-reset-filters</button>
        <MyPaginationControls value={props.myPagination} />
        <button onClick={() => (props.fetchNextPage as () => void)()}>fetch-next</button>
        <button onClick={() => (props.refreshEvents as () => void)()}>refresh</button>
        <button onClick={() => (props.onAddClick as () => void)()}>list-add</button>
        <button onClick={() => (props.onRetry as (() => void) | undefined)?.()}>list-retry</button>
      </div>
    )
  },
}))
vi.mock("../components/EventFormDialog", () => ({
  EventFormDialog: (props: Record<string, unknown>) => (
    <div data-testid="dialog" data-open={String(props.open)}>
      <button onClick={() => (props.onClose as () => void)()}>dialog-close</button>
      <button onClick={() => (props.onSuccess as () => void)()}>dialog-success</button>
    </div>
  ),
}))
vi.mock("../components/EventsShortcutsOverlay", () => ({
  EventsShortcutsOverlay: () => <div data-testid="shortcuts" />,
}))

import { EventsFeature } from "@/features/events/EventsFeature"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"

function evt(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: over.id ?? "e1",
    title: "T",
    created_at: "2026-01-01T00:00:00.000Z",
    ends_at: "2026-01-15T12:00:00.000Z",
    created_by: "u1",
    is_active: true,
    starts_at: "2026-01-15T10:00:00.000Z",
    event_type: "lecture",
    participant_count: 5,
    ...over,
  }
}

function myPage(items: unknown[], cursor: string | null = null, nextCursor: string | null = null) {
  return {
    items,
    total: null,
    limit: 12,
    cursor,
    next_cursor: nextCursor,
    has_more: nextCursor !== null,
  }
}

function MyPaginationControls({ value }: { value: unknown }) {
  if (!value) return null
  const pagination = value as {
    atFirst: boolean
    hasPrevious: boolean
    hasNext: boolean
    onPrevious: () => void
    onNext: () => void
  }
  return (
    <div>
      <span data-testid="my-at-first">{String(pagination.atFirst)}</span>
      <button disabled={!pagination.hasPrevious} onClick={pagination.onPrevious}>
        my-previous
      </button>
      <button disabled={!pagination.hasNext} onClick={pagination.onNext}>
        my-next
      </button>
      <button
        disabled={!pagination.hasNext}
        onClick={() => {
          pagination.onNext()
          pagination.onNext()
        }}
      >
        my-next-twice
      </button>
    </div>
  )
}

beforeEach(() => {
  campusTimezone.current = "Europe/Istanbul"
  search.params = {}
  navigateSpy.fn = vi.fn((..._a: unknown[]) => undefined)
  listQuery.events = []
  listQuery.isPending = false
  listQuery.isFetching = false
  listQuery.isFetchingNextPage = false
  listQuery.hasNextPage = false
  listQuery.fetchNextPage = vi.fn()
  listQuery.isError = false
  listQuery.total = null
  myQuery.data = undefined
  myQuery.isPending = false
  myQuery.isFetching = false
  myQuery.isError = false
  myQuery.refetch = vi.fn()
  online.value = true
  queryCalls.list = []
  queryCalls.mine = []
  resetEtagSpy.fn = vi.fn()
  invalidateSpy.fn = vi.fn()
  auth.user = { id: "u1", role: "student" }
  stableHeight.value = undefined
  stableHeight.calls = []
})

afterEach(() => {
  vi.clearAllMocks()
})

describe("EventsFeature — URL change handlers (set + delete branches)", () => {
  it("writes a value via navigate when a setter receives a non-empty value (86)", () => {
    render(<EventsFeature />)
    act(() => fireEvent.click(screen.getByText("loc-set")))
    expect(navigateSpy.fn).toHaveBeenCalled()
    const call = navigateSpy.fn.mock.calls[0]![0] as {
      search: (p: Record<string, unknown>) => unknown
      resetScroll?: boolean
    }
    expect(call.search({})).toEqual({ loc: "hall" })
    expect(call.resetScroll).toBe(false)
  })

  it("deletes a key via navigate when a setter receives an empty value (87-88)", () => {
    render(<EventsFeature />)
    act(() => fireEvent.click(screen.getByText("search-clear")))
    const call = navigateSpy.fn.mock.calls[0]![0] as {
      search: (p: Record<string, unknown>) => unknown
    }
    expect(call.search({ q: "old", tab: "active" })).toEqual({ tab: "active" })
  })

  it("maps sort 'newest' to an empty value (delete) and 'popular' to a value", () => {
    render(<EventsFeature />)
    // Two clicks append to the SAME spy (the component closes over the stable
    // navigate ref captured at render time — re-assigning the spy mid-test
    // would leave the component calling the original function).
    act(() => fireEvent.click(screen.getByText("sort-newest")))
    act(() => fireEvent.click(screen.getByText("sort-popular")))
    const newestCall = navigateSpy.fn.mock.calls[0]![0] as {
      search: (p: Record<string, unknown>) => unknown
    }
    const popularCall = navigateSpy.fn.mock.calls[1]![0] as {
      search: (p: Record<string, unknown>) => unknown
    }
    expect(newestCall.search({ sort: "popular" })).toEqual({})
    expect(popularCall.search({})).toEqual({ sort: "popular" })
  })

  it("maps category 'all' to an empty value (delete) and 'lecture' to a value", () => {
    render(<EventsFeature />)
    act(() => fireEvent.click(screen.getByText("cat-all")))
    act(() => fireEvent.click(screen.getByText("cat-lecture")))
    const allCall = navigateSpy.fn.mock.calls[0]![0] as {
      search: (p: Record<string, unknown>) => unknown
    }
    const lectureCall = navigateSpy.fn.mock.calls[1]![0] as {
      search: (p: Record<string, unknown>) => unknown
    }
    expect(allCall.search({ cat: "lecture" })).toEqual({})
    expect(lectureCall.search({})).toEqual({ cat: "lecture" })
  })

  it("routes the tab + date-range setters through navigate", () => {
    render(<EventsFeature />)
    act(() => fireEvent.click(screen.getByText("tab-archive")))
    act(() => fireEvent.click(screen.getByText("dr-today")))
    const tabCall = navigateSpy.fn.mock.calls[0]![0] as {
      search: (p: Record<string, unknown>) => unknown
    }
    const drCall = navigateSpy.fn.mock.calls[1]![0] as {
      search: (p: Record<string, unknown>) => unknown
    }
    expect(tabCall.search({})).toEqual({ tab: "archive" })
    expect(drCall.search({})).toEqual({ dr: "today" })
  })

  it.each([
    ["upcoming", { tab: "archive" }],
    ["popular", { tab: "archive", sort: "popular" }],
  ])(
    "resets every filter in one navigation, keeping the %s order only if it narrows nothing",
    (sort, rest) => {
      render(<EventsFeature />)
      act(() => fireEvent.click(screen.getByText("list-reset-filters")))

      expect(navigateSpy.fn).toHaveBeenCalledOnce()
      const call = navigateSpy.fn.mock.calls[0]![0] as {
        search: (p: Record<string, unknown>) => unknown
        replace?: boolean
      }
      const narrowed = { q: "hack", loc: "hall", cat: "lecture", dr: "today", sort, tab: "archive" }
      expect(call.search(narrowed)).toEqual(rest)
      expect(call.replace).toBe(true)
    }
  )

  it("removes the default active tab while preserving other search params", () => {
    render(<EventsFeature />)
    act(() => fireEvent.click(screen.getByText("tab-active")))
    const call = navigateSpy.fn.mock.calls[0]![0] as {
      search: (p: Record<string, unknown>) => unknown
    }

    expect(call.search({ tab: "archive", q: "keep", sort: "popular" })).toEqual({
      q: "keep",
      sort: "popular",
    })
  })
})

describe("EventsFeature — tab-driven data + loading flags", () => {
  it("uses the list query for the active tab (121 active branch)", () => {
    listQuery.events = [evt({ id: "a" }), evt({ id: "b" })]
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("2")
    expect(queryCalls.list.at(-1)).toEqual([
      {
        language: "en",
        is_active: true,
        search: "",
        location: "",
        limit: 12,
        order: "starts_at_desc",
      },
      { enabled: true },
    ])
    expect(queryCalls.mine.at(-1)).toEqual([
      { language: "en", sort: "newest_desc", cursor: null },
      { enabled: false },
    ])
  })

  it("uses myEvents data + loading flags when tab is 'my' (156, 159-160)", () => {
    search.params = { tab: "my" }
    myQuery.data = myPage([evt({ id: "m1" })])
    myQuery.isPending = true
    myQuery.isFetching = true
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("1")
    expect(screen.getByTestId("list-initial-loading")).toHaveTextContent("true")
    expect(screen.getByTestId("list-fetching")).toHaveTextContent("true")
    expect(queryCalls.list.at(-1)?.[1]).toEqual({ enabled: false })
    expect(queryCalls.mine.at(-1)).toEqual([
      { language: "en", sort: "newest_desc", cursor: null },
      { enabled: true },
    ])
  })

  it("falls back to an empty array when myEvents data is undefined", () => {
    search.params = { tab: "my" }
    myQuery.data = undefined
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("0")
  })

  it("reflects list loading flags on the active tab (159-160 active side)", () => {
    listQuery.isPending = true
    listQuery.isFetching = true
    render(<EventsFeature />)
    expect(screen.getByTestId("list-initial-loading")).toHaveTextContent("true")
    expect(screen.getByTestId("list-fetching")).toHaveTextContent("true")
  })

  it("keeps the offline fallback available while an uncached feed is pending", () => {
    online.value = false
    listQuery.isPending = true
    listQuery.isFetching = false
    render(<EventsFeature />)
    expect(screen.getByTestId("list-initial-loading")).toHaveTextContent("false")
  })

  it("maps tab 'archive' to is_active=false without error (121 archive branch)", () => {
    search.params = { tab: "archive" }
    listQuery.events = [evt()]
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("1")
    expect(queryCalls.list.at(-1)?.[0]).toMatchObject({ is_active: false })
  })
})

describe("EventsFeature — client-side category + date filters", () => {
  it("filters by category when activeCategory !== 'all' (167-171)", () => {
    search.params = { cat: "lecture" }
    listQuery.events = [
      evt({ id: "lec", event_type: "lecture" }),
      evt({ id: "sport", event_type: "football match" }),
    ]
    render(<EventsFeature />)
    // Only the lecture event survives the category filter.
    expect(screen.getByTestId("list-count")).toHaveTextContent("1")
    expect(screen.getByTestId("events-count")).toHaveTextContent("1")
  })

  it("uses event_type_en fallback in category inference", () => {
    search.params = { cat: "lecture" }
    listQuery.events = [evt({ id: "x", event_type: null, event_type_en: "lecture series" })]
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("1")
  })

  it("filters by the 'today' date range and drops out-of-range / start-less events (175-182)", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))
    search.params = { dr: "today" }
    listQuery.events = [
      evt({ id: "today", starts_at: "2026-08-08T21:00:00.000Z" }),
      evt({ id: "before-campus-day", starts_at: "2026-08-08T20:59:00.000Z" }),
      evt({ id: "next-campus-day", starts_at: "2026-08-09T21:00:00.000Z" }),
      evt({ id: "past", starts_at: "2000-01-01T00:00:00.000Z" }),
      evt({ id: "missing-start", starts_at: null }),
    ]
    try {
      render(<EventsFeature />)
      expect(screen.getByTestId("list-count")).toHaveTextContent("1")
      expect(screen.getByTestId("list-order")).toHaveTextContent("today")
    } finally {
      vi.useRealTimers()
    }
  })

  it("filters the half-open Monday week in the configured campus calendar", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))
    search.params = { dr: "week" }
    listQuery.events = [
      evt({ id: "last-week", starts_at: "2026-08-02T20:59:00.000Z" }),
      evt({ id: "first-campus-day", starts_at: "2026-08-02T21:00:00.000Z" }),
      evt({ id: "last-campus-day", starts_at: "2026-08-09T20:59:00.000Z" }),
      evt({ id: "next-week", starts_at: "2026-08-09T21:00:00.000Z" }),
    ]
    try {
      render(<EventsFeature />)
      expect(screen.getByTestId("list-count")).toHaveTextContent("2")
      expect(screen.getByTestId("list-order")).toHaveTextContent("first-campus-day,last-campus-day")
    } finally {
      vi.useRealTimers()
    }
  })

  it("filters the configured campus month using calendar-date boundaries", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-03-08T12:00:00.000Z"))
    search.params = { dr: "month" }
    listQuery.events = [
      evt({ id: "campus-month", starts_at: "2026-03-08T07:00:00.000Z" }),
      evt({ id: "prev-month", starts_at: "2026-02-28T20:59:00.000Z" }),
      evt({ id: "next-month", starts_at: "2026-03-31T21:00:00.000Z" }),
    ]

    try {
      render(<EventsFeature />)
      expect(screen.getByTestId("list-count")).toHaveTextContent("1")
      expect(screen.getByTestId("list-order")).toHaveTextContent("campus-month")
    } finally {
      vi.useRealTimers()
    }
  })

  it("ignores an unknown date-range value", () => {
    search.params = { dr: "unsupported" }
    listQuery.events = [evt({ id: "kept" })]
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("1")
  })

  it("applies no date filter when dr is empty (getDateRangeBounds null — branch 28)", () => {
    search.params = {}
    listQuery.events = [evt({ id: "a" }), evt({ id: "b" })]
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("2")
  })
})

describe("EventsFeature — sort modes", () => {
  it("requests newest My pages and preserves their server order without mutating them", () => {
    search.params = { tab: "my", sort: "newest" }
    const source = [
      evt({ id: "00000000-0000-0000-0000-000000000001", starts_at: "2027-01-01T00:00:00Z" }),
      evt({ id: "00000000-0000-0000-0000-000000000002", starts_at: "2027-01-02T00:00:00Z" }),
      evt({ id: "00000000-0000-0000-0000-000000000003", starts_at: "2027-01-02T00:00:00Z" }),
      evt({ id: "00000000-0000-0000-0000-000000000004", starts_at: "2027-01-03T00:00:00Z" }),
    ]
    const originalIds = source.map((event) => event.id)
    const serverPage = [...source].reverse()
    myQuery.data = myPage(serverPage)
    listQuery.events = []

    render(<EventsFeature />)

    expect(screen.getByTestId("list-order").textContent).toBe([...originalIds].reverse().join(","))
    expect(source.map((event) => event.id)).toEqual(originalIds)
    expect(serverPage.map((event) => event.id)).toEqual([...originalIds].reverse())
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ sort: "newest_desc" })
    expect(queryCalls.mine.at(-1)?.[1]).toMatchObject({ enabled: true })
    expect(queryCalls.list.at(-1)?.[1]).toMatchObject({ enabled: false })
    expect(listQuery.fetchNextPage).not.toHaveBeenCalled()
  })

  it("maps the existing newest token to server-side descending start dates", () => {
    search.params = { sort: "newest" }
    render(<EventsFeature />)
    expect(queryCalls.list.at(-1)?.[0]).toMatchObject({ order: "starts_at_desc" })
  })

  it("sorts by participant_count desc when sort='popular' (185-186)", () => {
    search.params = { sort: "popular" }
    listQuery.events = [
      evt({ id: "low", participant_count: 1 }),
      evt({ id: "high", participant_count: 99 }),
    ]
    render(<EventsFeature />)
    expect(screen.getByTestId("list-order")).toHaveTextContent("high,low")
    expect(queryCalls.list.at(-1)?.[0]).not.toHaveProperty("order")
  })

  it("filters to future events + sorts ascending when sort='upcoming' (187-192)", () => {
    const sooner = new Date(Date.now() + 86_400_000).toISOString()
    const later = new Date(Date.now() + 172_800_000).toISOString()
    search.params = { sort: "upcoming" }
    listQuery.events = [
      evt({ id: "later", starts_at: later }),
      evt({ id: "past", starts_at: "2000-01-01T00:00:00.000Z" }),
      evt({ id: "sooner", starts_at: sooner }),
    ]
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("2")
    expect(screen.getByTestId("list-order")).toHaveTextContent("sooner,later")
    expect(queryCalls.list.at(-1)?.[0]).toMatchObject({ order: "starts_at_asc" })
  })

  it("drops an event from the upcoming sort once its start time passes", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))
    search.params = { sort: "upcoming" }
    listQuery.events = [
      evt({ id: "soon", starts_at: "2026-08-09T12:01:00.000Z" }),
      evt({ id: "later", starts_at: "2026-08-10T12:00:00.000Z" }),
    ]
    try {
      render(<EventsFeature />)
      expect(screen.getByTestId("list-order").textContent).toBe("soon,later")

      act(() => {
        vi.advanceTimersByTime(2 * 60_000)
      })

      expect(screen.getByTestId("list-count").textContent).toBe("1")
      expect(screen.getByTestId("list-order").textContent).toBe("later")
    } finally {
      vi.useRealTimers()
    }
  })

  it("handles missing participant_count in popular sort (?? 0 fallback)", () => {
    search.params = { sort: "popular" }
    listQuery.events = [evt({ id: "a", participant_count: undefined }), evt({ id: "b" })]
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("2")
  })

  it("handles a missing participant count in the second sort operand", () => {
    search.params = { sort: "popular" }
    listQuery.events = [
      evt({ id: "defined-first", participant_count: 5 }),
      evt({ id: "missing-second", participant_count: undefined }),
    ]
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("2")
  })
})

describe("EventsFeature — refresh + dialog + derived flags", () => {
  it("refreshEvents resets the etag cache + invalidates the events query (201-202)", () => {
    render(<EventsFeature />)
    act(() => fireEvent.click(screen.getByText("refresh")))
    expect(resetEtagSpy.fn).toHaveBeenCalled()
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["events"] })
    // The dashboard's events widget lists events under its own key.
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["dashboard", "events"] })
  })

  it("opens the create dialog from the header add button + closes it", () => {
    render(<EventsFeature />)
    expect(screen.getByTestId("dialog")).toHaveAttribute("data-open", "false")
    act(() => fireEvent.click(screen.getByText("header-add")))
    expect(screen.getByTestId("dialog")).toHaveAttribute("data-open", "true")
    act(() => fireEvent.click(screen.getByText("dialog-close")))
    expect(screen.getByTestId("dialog")).toHaveAttribute("data-open", "false")
  })

  it("opens the create dialog from the empty-list add action", () => {
    render(<EventsFeature />)
    expect(screen.getByTestId("dialog")).toHaveAttribute("data-open", "false")
    act(() => fireEvent.click(screen.getByText("list-add")))
    expect(screen.getByTestId("dialog")).toHaveAttribute("data-open", "true")
  })

  it("dialog success triggers refreshEvents", () => {
    render(<EventsFeature />)
    act(() => fireEvent.click(screen.getByText("dialog-success")))
    expect(resetEtagSpy.fn).toHaveBeenCalled()
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["events"] })
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["dashboard", "events"] })
  })

  it("enables fetch-more only on a non-my tab with no search + 'all' category (206-207)", () => {
    listQuery.hasNextPage = true
    render(<EventsFeature />)
    expect(screen.getByTestId("list-has-next")).toHaveTextContent("true")
    act(() => fireEvent.click(screen.getByText("fetch-next")))
    expect(listQuery.fetchNextPage).toHaveBeenCalled()
  })

  it("does not prefetch an incomplete filtered dataset while loading, fetching, or offline", () => {
    search.params = { cat: "lecture" }
    listQuery.hasNextPage = true
    listQuery.isPending = true
    render(<EventsFeature />)
    expect(listQuery.fetchNextPage).not.toHaveBeenCalled()

    listQuery.isPending = false
    listQuery.isFetchingNextPage = true
    render(<EventsFeature />)
    expect(listQuery.fetchNextPage).not.toHaveBeenCalled()

    listQuery.isFetchingNextPage = false
    online.value = false
    render(<EventsFeature />)
    expect(listQuery.fetchNextPage).not.toHaveBeenCalled()
  })

  it("passes the listed count and the server total while pages remain unloaded", () => {
    listQuery.events = [evt({ id: "a" }), evt({ id: "b" })]
    listQuery.hasNextPage = true
    listQuery.total = 50
    render(<EventsFeature />)
    expect(screen.getByTestId("list-count")).toHaveTextContent("2")
    expect(screen.getByTestId("events-count")).toHaveTextContent("2")
    expect(screen.getByTestId("events-total")).toHaveTextContent("50")
  })

  it("withholds the total until client-side filters have every page to count", () => {
    search.params = { cat: "lecture" }
    listQuery.events = [evt({ id: "lec", event_type: "lecture" })]
    listQuery.hasNextPage = true
    listQuery.total = 50
    const { unmount } = render(<EventsFeature />)
    expect(screen.getByTestId("events-count")).toHaveTextContent("1")
    expect(screen.getByTestId("events-total")).toHaveTextContent("undefined")
    unmount()

    listQuery.hasNextPage = false
    render(<EventsFeature />)
    expect(screen.getByTestId("events-total")).toHaveTextContent("1")
  })

  it("withholds the total while the first page loads, after a failed load and on My events", () => {
    listQuery.isPending = true
    const { unmount } = render(<EventsFeature />)
    expect(screen.getByTestId("events-total")).toHaveTextContent("undefined")
    unmount()

    listQuery.isPending = false
    listQuery.isError = true
    const errored = render(<EventsFeature />)
    expect(screen.getByTestId("events-total")).toHaveTextContent("undefined")
    errored.unmount()

    listQuery.isError = false
    search.params = { tab: "my" }
    myQuery.data = myPage([evt({ id: "mine" })])
    render(<EventsFeature />)
    expect(screen.getByTestId("events-count")).toHaveTextContent("undefined")
    expect(screen.getByTestId("events-total")).toHaveTextContent("undefined")
  })

  it("keeps pagination available and completes the dataset for a category filter", () => {
    search.params = { cat: "lecture" }
    listQuery.hasNextPage = true
    render(<EventsFeature />)
    expect(screen.getByTestId("list-has-next")).toHaveTextContent("true")
    expect(listQuery.fetchNextPage).toHaveBeenCalledOnce()
  })

  it("treats teacher + admin roles as admins (isAdmin derivation)", () => {
    auth.user = { id: "u2", role: "admin" }
    const { unmount } = render(<EventsFeature />)
    expect(screen.getByTestId("header-admin")).toHaveTextContent("true")
    unmount()
    auth.user = { id: "u3", role: "teacher" }
    render(<EventsFeature />)
    expect(screen.getByTestId("header-admin")).toHaveTextContent("true")
  })

  it("handles a null user (user?.id ?? null + isAdmin false)", () => {
    auth.user = null
    render(<EventsFeature />)
    expect(screen.getByTestId("header-admin")).toHaveTextContent("false")
    expect(queryCalls.mine.at(-1)).toEqual([
      { language: "en", sort: "newest_desc", cursor: null },
      { enabled: false },
    ])
  })
})

describe("EventsFeature — list height hold across filter changes", () => {
  const lastHoldCall = () => stableHeight.calls.at(-1) as [{ current: unknown }, string, boolean]

  it("keys the hold by tab, category, date range and sort around the list", () => {
    search.params = { tab: "archive", cat: "lecture", dr: "today", sort: "popular" }
    render(<EventsFeature />)

    const [ref, resetKey] = lastHoldCall()
    expect(resetKey).toBe("archive|lecture|today|popular")
    expect(ref.current).toBe(screen.getByTestId("list").parentElement)
  })

  it("uses the default filters in the key", () => {
    render(<EventsFeature />)
    expect(lastHoldCall()[1]).toBe("active|all||newest")
  })

  it.each([
    ["a refetch", { isFetching: true }, {}, true],
    ["a narrowed list with more pages", { hasNextPage: true }, { cat: "lecture" }, true],
    ["an unfiltered list with more pages", { hasNextPage: true }, {}, false],
    ["a narrowed complete list", { hasNextPage: false }, { cat: "lecture" }, false],
  ])("settles during %s: %s", (_label, flags, params, settling) => {
    Object.assign(listQuery, flags)
    search.params = params
    render(<EventsFeature />)
    expect(lastHoldCall()[2]).toBe(settling)
  })

  it("follows the my-events fetch on the my tab", () => {
    search.params = { tab: "my" }
    listQuery.isFetching = true
    render(<EventsFeature />)
    expect(lastHoldCall()[2]).toBe(false)

    myQuery.isFetching = true
    render(<EventsFeature />)
    expect(lastHoldCall()[2]).toBe(true)
  })

  it("applies the held floor to the list container only while one is returned", () => {
    stableHeight.value = 321
    const { unmount } = render(<EventsFeature />)
    expect(screen.getByTestId("list").parentElement).toHaveStyle({ minHeight: "321px" })
    unmount()

    stableHeight.value = undefined
    render(<EventsFeature />)
    expect(screen.getByTestId("list").parentElement?.style.minHeight).toBe("")
  })

  it("clears supported date-filter results when campus timezone is unavailable", () => {
    campusTimezone.current = null
    search.params = { dr: "today" }
    listQuery.events = [evt({ id: "unfiltered" })]

    render(<EventsFeature />)

    expect(screen.getByTestId("list-count")).toHaveTextContent("0")
    expect(screen.getByTestId("events-count")).toHaveTextContent("0")
  })
})

describe("EventsFeature — My Events cursor transitions", () => {
  it("requests the first My page refresh with invalidation refetches disabled", () => {
    search.params = { tab: "my" }
    myQuery.data = myPage([evt({ id: "first" })], null, "cursor-1")
    render(<EventsFeature />)

    fireEvent.click(screen.getByText("refresh"))

    expect(resetEtagSpy.fn).toHaveBeenCalledOnce()
    expect(invalidateSpy.fn).toHaveBeenCalledTimes(2)
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["events"], refetchType: "none" })
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["dashboard", "events"] })
    expect(myQuery.refetch).toHaveBeenCalledOnce()
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null })
    expect(screen.getByTestId("my-at-first")).toHaveTextContent("true")
  })

  it("walks back to the prior cursor and resets a later page when refreshing", () => {
    search.params = { tab: "my" }
    myQuery.data = myPage([evt({ id: "first" })], null, "cursor-1")
    const { rerender } = render(<EventsFeature />)

    fireEvent.click(screen.getByText("my-next"))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })
    myQuery.data = myPage([evt({ id: "second" })], "cursor-1", "cursor-2")
    rerender(<EventsFeature />)
    fireEvent.click(screen.getByText("my-next"))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-2" })
    myQuery.data = myPage([evt({ id: "third" })], "cursor-2")
    rerender(<EventsFeature />)

    fireEvent.click(screen.getByText("my-previous"))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })
    myQuery.data = myPage([evt({ id: "second" })], "cursor-1", "cursor-2")
    rerender(<EventsFeature />)
    fireEvent.click(screen.getByText("refresh"))

    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null })
    expect(screen.getByTestId("my-at-first")).toHaveTextContent("true")
    expect(screen.getByText("my-previous")).toBeDisabled()
    expect(myQuery.refetch).not.toHaveBeenCalled()
    expect(invalidateSpy.fn).toHaveBeenCalledTimes(2)
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["events"], refetchType: "none" })
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["dashboard", "events"] })
  })

  it("coalesces two next callbacks in one event without adding a duplicate history entry", () => {
    search.params = { tab: "my" }
    myQuery.data = myPage([evt({ id: "first" })], null, "cursor-1")
    const { rerender } = render(<EventsFeature />)

    fireEvent.click(screen.getByText("my-next-twice"))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })
    myQuery.data = myPage([evt({ id: "second" })], "cursor-1")
    rerender(<EventsFeature />)
    fireEvent.click(screen.getByText("my-previous"))

    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null })
    expect(screen.getByTestId("my-at-first")).toHaveTextContent("true")
    expect(screen.getByText("my-previous")).toBeDisabled()
  })

  it("leaves the first My Events page unchanged when a Previous callback has no history", () => {
    search.params = { tab: "my" }
    myQuery.data = myPage([evt({ id: "first" })], null, "cursor-1")
    render(<EventsFeature />)

    act(() => pagingProbe.value?.onPrevious())

    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null })
    expect(screen.getByTestId("my-at-first")).toHaveTextContent("true")
  })

  it("ignores a Previous callback captured before the browser session scope changed", () => {
    search.params = { tab: "my" }
    myQuery.data = myPage([evt({ id: "first" })], null, "cursor-1")
    const { rerender } = render(<EventsFeature />)
    fireEvent.click(screen.getByText("my-next"))
    myQuery.data = myPage([evt({ id: "second" })], "cursor-1", "cursor-2")
    rerender(<EventsFeature />)
    const stalePrevious = pagingProbe.value!.onPrevious

    act(() => invalidateSessionEpoch())
    rerender(<EventsFeature />)
    myQuery.data = myPage([evt({ id: "fresh-first" })], null, "cursor-1")
    rerender(<EventsFeature />)
    fireEvent.click(screen.getByText("my-next"))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })

    act(() => stalePrevious())

    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })
    expect(screen.getByTestId("my-at-first")).toHaveTextContent("false")
  })

  it("keeps only the nineteen most recent cursors in the My Events back stack", () => {
    search.params = { tab: "my" }
    myQuery.data = myPage([evt({ id: "page-0" })], null, "cursor-1")
    const { rerender } = render(<EventsFeature />)
    for (let page = 1; page <= 21; page += 1) {
      fireEvent.click(screen.getByText("my-next"))
      myQuery.data = myPage([evt({ id: `page-${page}` })], `cursor-${page}`, `cursor-${page + 1}`)
      rerender(<EventsFeature />)
    }
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-21" })

    const visited: unknown[] = []
    for (let back = 0; back < 19; back += 1) {
      fireEvent.click(screen.getByText("my-previous"))
      visited.push((queryCalls.mine.at(-1)?.[0] as { cursor: unknown }).cursor)
    }

    expect(visited).toEqual(Array.from({ length: 19 }, (_, index) => `cursor-${20 - index}`))
    expect(screen.getByText("my-previous")).toBeDisabled()
  })

  it("retries the My Events query from the list error action", () => {
    search.params = { tab: "my" }
    myQuery.data = myPage([evt({ id: "first" })], null, null)
    render(<EventsFeature />)

    fireEvent.click(screen.getByText("list-retry"))

    expect(myQuery.refetch).toHaveBeenCalledOnce()
  })
})
