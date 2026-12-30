import type { ComponentProps, ReactElement, ReactNode } from "react"
import { act, fireEvent, render as rtlRender, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))

type MockEvent = {
  id: string
  title: string
  created_at: string
  ends_at: string
  created_by: string
  is_active: boolean
  starts_at: string | null
  event_type: string | null
  event_type_en?: string | null
  participant_count?: number
}

type MockMyEventsPage = {
  items: MockEvent[]
  total: null
  limit: number
  cursor: string | null
  next_cursor: string | null
  has_more: boolean
}

type NavigateCall = {
  to: string
  search: (prev: Record<string, unknown>) => Record<string, unknown>
  replace?: boolean
  resetScroll?: boolean
  viewTransition?: boolean
}

type ListQueryCall = [
  {
    language: string
    is_active: boolean | null
    search: string
    location: string
    limit: number
    order?: string
  },
  { enabled: boolean },
]

type MyQueryCall = [
  {
    language: string
    sort: string
    cursor: string | null
    category?: string
    dateRange?: string
    dateAnchor?: string
    upcomingAfter?: string
  },
  { enabled: boolean },
]

type CapturedMyPagination = {
  atFirst: boolean
  hasPrevious: boolean
  hasNext: boolean
  onFirst: () => void
  onPrevious: () => void
  onNext: () => void
}

const authState = vi.hoisted(() => ({
  user: { id: "user-1", role: "student" } as { id: string; role: string } | null,
}))
const langState = vi.hoisted(() => ({ language: "en" as "en" | "ru" }))
const tzState = vi.hoisted(() => ({ current: "UTC" as string | null }))
const onlineState = vi.hoisted(() => ({ value: true }))
const clockState = vi.hoisted(() => ({ value: Date.parse("2026-08-09T12:00:00.000Z") }))

const routerState = vi.hoisted(() => ({
  search: {} as Record<string, string | undefined>,
  navigate: vi.fn<(options: NavigateCall) => void>(),
}))

const listQuery = vi.hoisted(() => ({
  events: [] as MockEvent[],
  isPending: false,
  isFetching: false,
  isFetchingNextPage: false,
  hasNextPage: false,
  fetchNextPage: vi.fn<() => void>(),
  isError: false,
  total: null as number | null,
}))

const myQuery = vi.hoisted(() => ({
  data: undefined as MockMyEventsPage | undefined,
  isPending: false,
  isFetching: false,
  isError: false,
  refetch: vi.fn<() => void>(),
}))

const queryCalls = vi.hoisted(() => ({
  list: [] as ListQueryCall[],
  mine: [] as MyQueryCall[],
}))

const resetEtagSpy = vi.hoisted(() => ({ fn: vi.fn<() => void>() }))
const invalidateSpy = vi.hoisted(() => ({
  fn: vi.fn<(arg: { queryKey: readonly unknown[]; refetchType?: string }) => void>(),
}))
const paginationCapture = vi.hoisted(() => ({
  current: undefined as CapturedMyPagination | undefined,
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: authState.user }) }))
vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: langState.language }),
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => tzState.current,
}))
vi.mock("@/hooks/useOnlineStatus", () => ({ useOnlineStatus: () => onlineState.value }))
vi.mock("@/hooks/useDebounced", () => ({ useDebounced: (value: string) => value }))
vi.mock("@/hooks/useMinuteClock", () => ({ useMinuteClock: () => clockState.value }))
vi.mock("@/hooks/ui/useStableListHeight", () => ({ useStableListHeight: () => undefined }))
vi.mock("@/hooks/useEventsKeyboardNav", () => ({
  useEventsKeyboardNav: () => ({ activeIndex: -1, registerRef: vi.fn() }),
}))

vi.mock("@tanstack/react-router", () => ({
  useSearch: () => routerState.search,
  useNavigate: () => routerState.navigate,
  useRouter: () => ({ history: { block: vi.fn(() => vi.fn()) } }),
}))

vi.mock("@/api/hooks/events", () => ({
  EVENTS_PAGE_SIZE: 12,
  useEventsListQuery: (...args: ListQueryCall) => {
    queryCalls.list.push(args)
    return listQuery
  },
  useMyEventsPageQuery: (...args: MyQueryCall) => {
    queryCalls.mine.push(args)
    return myQuery
  },
}))

vi.mock("@/api/client", () => ({ resetEtagCache: () => resetEtagSpy.fn() }))
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: invalidateSpy.fn }),
}))

vi.mock("@/components/events/EventCard/EventCard", () => ({
  default: ({ id, title }: { id: string; title: string }) => (
    <article aria-label={title}>{id}</article>
  ),
}))
vi.mock("../components/EventsShortcutsOverlay", () => ({ EventsShortcutsOverlay: () => null }))
type EventsListModule = typeof import("../components/EventsList")

vi.mock("../components/EventsList", async (importOriginal) => {
  const actual = await importOriginal<EventsListModule>()
  return {
    ...actual,
    EventsList: (props: ComponentProps<typeof actual.EventsList>) => {
      paginationCapture.current = props.myPagination
      return <actual.EventsList {...props} />
    },
  }
})

import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import enNews from "@/i18n/locales/en/news.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { EventsFeature } from "../EventsFeature"

function render(ui: ReactElement) {
  const i18n = createLazyI18n({
    events: enEvents,
    common: enCommon,
    schedule: enSchedule,
    news: enNews,
  })
  return rtlRender(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
    ),
  })
}

function makeEvent(overrides: Partial<MockEvent> = {}): MockEvent {
  const id = overrides.id ?? "evt-1"
  return {
    id,
    title: overrides.title ?? `Title ${id}`,
    created_at: "2026-01-01T00:00:00.000Z",
    ends_at: "2026-08-10T12:00:00.000Z",
    created_by: "owner-1",
    is_active: true,
    starts_at: "2026-08-09T14:00:00.000Z",
    event_type: "lecture",
    participant_count: 5,
    ...overrides,
  }
}

function makeMyPage(
  items: MockEvent[],
  cursor: string | null = null,
  nextCursor: string | null = null,
  hasMore = nextCursor !== null
): MockMyEventsPage {
  return {
    items,
    total: null,
    limit: 12,
    cursor,
    next_cursor: nextCursor,
    has_more: hasMore,
  }
}

beforeEach(() => {
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  authState.user = { id: "user-1", role: "student" }
  langState.language = "en"
  tzState.current = "UTC"
  onlineState.value = true
  clockState.value = Date.parse("2026-08-09T12:00:00.000Z")
  routerState.search = {}
  routerState.navigate = vi.fn<(options: NavigateCall) => void>()
  listQuery.events = []
  listQuery.isPending = false
  listQuery.isFetching = false
  listQuery.isFetchingNextPage = false
  listQuery.hasNextPage = false
  listQuery.fetchNextPage = vi.fn<() => void>()
  listQuery.isError = false
  listQuery.total = null
  myQuery.data = undefined
  myQuery.isPending = false
  myQuery.isFetching = false
  myQuery.isError = false
  myQuery.refetch = vi.fn<() => void>()
  queryCalls.list = []
  queryCalls.mine = []
  resetEtagSpy.fn = vi.fn<() => void>()
  invalidateSpy.fn = vi.fn<(arg: { queryKey: readonly unknown[]; refetchType?: string }) => void>()
  paginationCapture.current = undefined
})

afterEach(() => {
  vi.clearAllMocks()
})

describe("EventsFeature URL navigation contracts", () => {
  it("replaces history without view transitions or scroll reset when updating URL filters", async () => {
    const user = userEvent.setup()
    render(<EventsFeature />)

    await user.click(screen.getByRole("tab", { name: enEvents.tabs.archive }))

    expect(routerState.navigate).toHaveBeenCalledTimes(1)
    const call = routerState.navigate.mock.calls[0]?.[0]
    expect(call).toBeDefined()
    expect(call?.to).toBe(".")
    expect(call?.replace).toBe(true)
    expect(call?.resetScroll).toBe(false)
    expect(call?.viewTransition).toBe(false)
    expect(call?.search({})).toEqual({ tab: "archive" })
  })

  it("rebinds tab, search, sort, category, and date-range callbacks when navigate changes across renders", async () => {
    const firstNavigate = vi.fn<(options: NavigateCall) => void>()
    const secondNavigate = vi.fn<(options: NavigateCall) => void>()
    routerState.navigate = firstNavigate

    const user = userEvent.setup()
    const { rerender } = render(<EventsFeature />)

    routerState.navigate = secondNavigate
    rerender(<EventsFeature />)

    await user.click(screen.getByRole("tab", { name: enEvents.tabs.archive }))
    fireEvent.change(screen.getByRole("textbox", { name: enEvents.filters.search }), {
      target: { value: "robotics" },
    })
    await user.click(
      screen.getByRole("button", { name: `${enEvents.sort.label}: ${enEvents.sort.newest}` })
    )
    await user.click(screen.getByRole("button", { name: enEvents.categories.lecture }))
    await user.click(screen.getByRole("button", { name: enEvents.aria.openFilters }))
    await user.click(await screen.findByRole("button", { name: enEvents.filters.today }))

    expect(firstNavigate).not.toHaveBeenCalled()
    expect(secondNavigate).toHaveBeenCalledTimes(5)
    expect(secondNavigate.mock.calls[0]?.[0].search({})).toEqual({ tab: "archive" })
    expect(secondNavigate.mock.calls[1]?.[0].search({})).toEqual({ q: "robotics" })
    expect(secondNavigate.mock.calls[2]?.[0].search({})).toEqual({ sort: "popular" })
    expect(secondNavigate.mock.calls[3]?.[0].search({})).toEqual({ cat: "lecture" })
    expect(secondNavigate.mock.calls[4]?.[0].search({})).toEqual({ dr: "today" })
  })
})

describe("EventsFeature date range, timezone, and tab filter contracts", () => {
  it.each(["today", "week", "month"] as const)(
    "forwards %s dateRange and campus dateAnchor to My Events query",
    (range) => {
      routerState.search = { tab: "my", dr: range }
      myQuery.data = makeMyPage([makeEvent({ id: "m1" })])

      render(<EventsFeature />)

      expect(queryCalls.mine.at(-1)).toEqual([
        {
          language: "en",
          sort: "newest_desc",
          cursor: null,
          dateRange: range,
          dateAnchor: "2026-08-09",
        },
        { enabled: true },
      ])
    }
  )

  it("omits dateRange and dateAnchor for unsupported date range tokens on My Events", () => {
    routerState.search = { tab: "my", dr: "unsupported" }
    myQuery.data = makeMyPage([makeEvent({ id: "m1" })])

    render(<EventsFeature />)

    const lastCall = queryCalls.mine.at(-1)
    expect(lastCall?.[0]).toStrictEqual({
      language: "en",
      sort: "newest_desc",
      cursor: null,
    })
    expect(lastCall?.[1]).toEqual({ enabled: true })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("keeps My Events enabled without a date filter even when the campus timezone is unavailable", () => {
    routerState.search = { tab: "my" }
    tzState.current = null
    myQuery.data = makeMyPage([makeEvent({ id: "m1", title: "My Campus Talk" })])

    render(<EventsFeature />)

    expect(queryCalls.mine.at(-1)).toEqual([
      { language: "en", sort: "newest_desc", cursor: null },
      { enabled: true },
    ])
    expect(screen.getByRole("article", { name: "My Campus Talk" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("omits dateRange from My Events query params and disables fetching when timezone is missing for a date filter", () => {
    routerState.search = { tab: "my", dr: "today" }
    tzState.current = null

    render(<EventsFeature />)

    const lastCall = queryCalls.mine.at(-1)
    expect(lastCall?.[0]).toStrictEqual({
      language: "en",
      sort: "newest_desc",
      cursor: null,
    })
    expect(lastCall?.[1]).toEqual({ enabled: false })
    expect(screen.getByRole("alert")).toHaveTextContent(enEvents.filters.timezoneUnavailable)
  })

  it.each(["today", "week", "month"] as const)(
    "clears active-tab events for %s date filter when campus timezone is unavailable without showing the My Events unavailable alert",
    (range) => {
      routerState.search = { tab: "active", dr: range }
      tzState.current = null
      listQuery.events = [makeEvent({ id: "a1", title: "Hidden Event" })]

      render(<EventsFeature />)

      expect(screen.queryByRole("article", { name: "Hidden Event" })).not.toBeInTheDocument()
      expect(screen.getByRole("heading", { name: enEvents.states.empty })).toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    }
  )

  it("passes is_active=null to the list query on My Events and unrecognized tab parameters", () => {
    routerState.search = { tab: "my" }
    const { rerender } = render(<EventsFeature />)

    expect(queryCalls.list.at(-1)).toEqual([
      {
        language: "en",
        is_active: null,
        search: "",
        location: "",
        limit: 12,
        order: "starts_at_desc",
      },
      { enabled: false },
    ])

    routerState.search = { tab: "all" }
    rerender(<EventsFeature />)

    expect(queryCalls.list.at(-1)).toEqual([
      {
        language: "en",
        is_active: null,
        search: "",
        location: "",
        limit: 12,
        order: "starts_at_desc",
      },
      { enabled: true },
    ])
  })

  it("drops events with a null starts_at during date-range filtering even on the Unix epoch day", () => {
    clockState.value = Date.parse("1970-01-01T12:00:00.000Z")
    routerState.search = { tab: "active", dr: "today" }
    listQuery.events = [
      makeEvent({ id: "missing-start", title: "Missing Start", starts_at: null }),
      makeEvent({
        id: "epoch-event",
        title: "Epoch Day Event",
        starts_at: "1970-01-01T10:00:00.000Z",
      }),
    ]

    render(<EventsFeature />)

    expect(screen.getByRole("article", { name: "Epoch Day Event" })).toBeInTheDocument()
    expect(screen.queryByRole("article", { name: "Missing Start" })).not.toBeInTheDocument()
  })

  it("excludes events starting at or before the current clock instant in upcoming sort on active and My tabs", () => {
    const events = [
      makeEvent({ id: "past", title: "Past Event", starts_at: "2026-08-09T11:59:00.000Z" }),
      makeEvent({ id: "exact", title: "Exact Clock Event", starts_at: "2026-08-09T12:00:00.000Z" }),
      makeEvent({ id: "future", title: "Future Event", starts_at: "2026-08-09T12:01:00.000Z" }),
    ]

    routerState.search = { tab: "active", sort: "upcoming" }
    listQuery.events = events
    const { rerender } = render(<EventsFeature />)

    expect(screen.getByRole("article", { name: "Future Event" })).toBeInTheDocument()
    expect(screen.queryByRole("article", { name: "Exact Clock Event" })).not.toBeInTheDocument()
    expect(screen.queryByRole("article", { name: "Past Event" })).not.toBeInTheDocument()

    routerState.search = { tab: "my", sort: "upcoming" }
    myQuery.data = makeMyPage(events)
    rerender(<EventsFeature />)

    expect(screen.getByRole("article", { name: "Future Event" })).toBeInTheDocument()
    expect(screen.queryByRole("article", { name: "Exact Clock Event" })).not.toBeInTheDocument()
    expect(screen.queryByRole("article", { name: "Past Event" })).not.toBeInTheDocument()
  })

  it("hides search and location filters on My Events without blaming them for an empty list", async () => {
    routerState.search = { tab: "my", q: "robotics", loc: "Hall A" }
    myQuery.data = makeMyPage([])
    const user = userEvent.setup()

    render(<EventsFeature />)

    expect(screen.queryByRole("textbox", { name: enEvents.filters.search })).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: enEvents.aria.openFilters }))
    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).queryByLabelText(enEvents.filters.location)).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enSchedule.empty.resetFilters })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("heading", { name: enEvents.states.none })).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: enEvents.states.empty })).not.toBeInTheDocument()
  })

  it("resets only My Events filters while keeping search and location params intact", async () => {
    const initialSearch = {
      tab: "my",
      q: "robotics",
      loc: "Hall A",
      cat: "lecture",
      dr: "today",
      sort: "upcoming",
    }
    routerState.search = initialSearch
    myQuery.data = makeMyPage([])
    const user = userEvent.setup()

    render(<EventsFeature />)

    const resetButton = screen.getByRole("button", { name: enSchedule.empty.resetFilters })
    await user.click(resetButton)

    expect(routerState.navigate).toHaveBeenCalledTimes(1)
    const call = routerState.navigate.mock.calls[0]?.[0]
    expect(call?.search(initialSearch)).toEqual({
      tab: "my",
      q: "robotics",
      loc: "Hall A",
    })
  })

  it("clears only date range on filter popover reset in My Events", async () => {
    const initialSearch = { tab: "my", q: "robotics", loc: "Hall A", dr: "today" }
    routerState.search = initialSearch
    myQuery.data = makeMyPage([])
    const user = userEvent.setup()

    render(<EventsFeature />)

    await user.click(screen.getByRole("button", { name: enEvents.aria.openFilters }))
    const dialog = await screen.findByRole("dialog")
    await user.click(within(dialog).getByRole("button", { name: enCommon.buttons.reset }))

    expect(routerState.navigate).toHaveBeenCalledTimes(1)
    const call = routerState.navigate.mock.calls[0]?.[0]
    expect(call?.search(initialSearch)).toEqual({
      tab: "my",
      q: "robotics",
      loc: "Hall A",
    })
  })

  it("resets active-tab filters and keeps popular sort", async () => {
    const initialSearch = {
      tab: "active",
      q: "robotics",
      loc: "Hall A",
      cat: "lecture",
      dr: "today",
      sort: "popular",
    }
    routerState.search = initialSearch
    listQuery.events = []
    listQuery.hasNextPage = false
    const user = userEvent.setup()

    render(<EventsFeature />)

    await user.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(routerState.navigate).toHaveBeenCalledTimes(1)
    const call = routerState.navigate.mock.calls[0]?.[0]
    expect(call?.search(initialSearch)).toEqual({
      tab: "active",
      sort: "popular",
    })
  })

  it("keeps search and location when switching active to My Events and back", async () => {
    const initialSearch = { tab: "active", q: "robotics", loc: "Hall A" }
    routerState.search = initialSearch
    listQuery.events = []
    myQuery.data = makeMyPage([])
    const user = userEvent.setup()

    const { rerender } = render(<EventsFeature />)

    expect(screen.getByRole("textbox", { name: enEvents.filters.search })).toHaveValue("robotics")
    await user.click(screen.getByRole("tab", { name: enEvents.tabs.my }))
    const toMyCall = routerState.navigate.mock.calls[0]?.[0]
    const mySearch = toMyCall?.search(initialSearch)
    expect(mySearch).toEqual({ tab: "my", q: "robotics", loc: "Hall A" })

    routerState.search = (mySearch ?? {}) as Record<string, string | undefined>
    rerender(<EventsFeature />)
    expect(screen.queryByRole("textbox", { name: enEvents.filters.search })).not.toBeInTheDocument()

    await user.click(screen.getByRole("tab", { name: enEvents.tabs.active }))
    const toActiveCall = routerState.navigate.mock.calls[1]?.[0]
    const activeSearch = toActiveCall?.search(mySearch ?? {})
    expect(activeSearch).toEqual({ q: "robotics", loc: "Hall A" })

    routerState.search = (activeSearch ?? {}) as Record<string, string | undefined>
    rerender(<EventsFeature />)
    expect(screen.getByRole("textbox", { name: enEvents.filters.search })).toHaveValue("robotics")
    await user.click(screen.getByRole("button", { name: enEvents.aria.openFilters }))
    expect(
      within(await screen.findByRole("dialog")).getByLabelText(enEvents.filters.location)
    ).toHaveValue("Hall A")
  })
})

describe("EventsFeature dataset prefetch, total badge, and cross-tab isolation", () => {
  it("prefetches remaining pages when popular sort is active, but not on My Events or unfiltered newest feeds", () => {
    routerState.search = { tab: "my", cat: "lecture" }
    listQuery.hasNextPage = true
    const { rerender } = render(<EventsFeature />)
    expect(listQuery.fetchNextPage).not.toHaveBeenCalled()

    routerState.search = { tab: "active" }
    rerender(<EventsFeature />)
    expect(listQuery.fetchNextPage).not.toHaveBeenCalled()

    routerState.search = { tab: "active", sort: "popular" }
    rerender(<EventsFeature />)
    expect(listQuery.fetchNextPage).toHaveBeenCalledTimes(1)

    listQuery.fetchNextPage.mockClear()
    listQuery.hasNextPage = false
    routerState.search = { tab: "active", cat: "lecture" }
    rerender(<EventsFeature />)
    expect(listQuery.fetchNextPage).not.toHaveBeenCalled()
  })

  it("withholds the header total badge while upcoming sort has unloaded pages and reveals it once complete", () => {
    routerState.search = { tab: "active", sort: "upcoming" }
    listQuery.events = [
      makeEvent({ id: "future", title: "Future Talk", starts_at: "2026-08-10T10:00:00.000Z" }),
    ]
    listQuery.hasNextPage = true
    listQuery.total = 50

    const { rerender } = render(<EventsFeature />)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    listQuery.hasNextPage = false
    rerender(<EventsFeature />)
    expect(screen.getByRole("status", { name: `${enEvents.pageTitle}: 1` })).toBeInTheDocument()
  })

  it("shows next-page skeletons on active tab only, never leaking list pagination or skeletons onto My Events", () => {
    routerState.search = { tab: "active" }
    listQuery.events = [makeEvent({ id: "a1", title: "Loaded Event" })]
    listQuery.isFetchingNextPage = false
    listQuery.hasNextPage = true

    const { rerender } = render(<EventsFeature />)
    expect(screen.getByRole("tabpanel").querySelectorAll('[aria-busy="true"]')).toHaveLength(0)

    listQuery.isFetchingNextPage = true
    rerender(<EventsFeature />)
    expect(
      screen.getByRole("tabpanel").querySelectorAll('[aria-busy="true"]').length
    ).toBeGreaterThan(0)

    routerState.search = { tab: "my" }
    myQuery.data = makeMyPage([])
    rerender(<EventsFeature />)

    expect(screen.getByRole("tabpanel").querySelectorAll('[aria-busy="true"]')).toHaveLength(0)
    expect(screen.getByRole("heading", { name: enEvents.states.none })).toBeInTheDocument()

    listQuery.isFetchingNextPage = false
    listQuery.hasNextPage = false
    rerender(<EventsFeature />)

    expect(screen.getByRole("tabpanel").querySelectorAll('[aria-busy="true"]')).toHaveLength(0)
    expect(screen.getByRole("heading", { name: enEvents.states.none })).toBeInTheDocument()
  })

  it("keeps the active-tab empty state visible even when cached My Events data reports another page", () => {
    routerState.search = { tab: "active" }
    listQuery.events = []
    listQuery.hasNextPage = false
    myQuery.data = makeMyPage([makeEvent({ id: "m1" })], null, "cursor-1", true)

    render(<EventsFeature />)

    expect(screen.getByRole("heading", { name: enEvents.states.none })).toBeInTheDocument()
  })

  it.each([
    ["a search", { q: "chess" }],
    ["a place", { loc: "Room 204" }],
    ["a category", { cat: "sport" }],
    ["a period", { dr: "today" }],
    ["the upcoming sort", { sort: "upcoming" }],
  ])("blames %s for an empty list", (_, search) => {
    routerState.search = { tab: "active", ...search }
    listQuery.events = []
    listQuery.hasNextPage = false

    render(<EventsFeature />)

    expect(screen.getByRole("heading", { name: enEvents.states.empty })).toBeInTheDocument()
  })

  it("retries the active-tab list error through cache invalidation rather than refetching My Events", async () => {
    routerState.search = { tab: "active" }
    listQuery.isError = true
    const user = userEvent.setup()

    render(<EventsFeature />)

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent(enCommon.statuses.error)
    await user.click(within(alert).getByRole("button", { name: enCommon.statuses.tryAgain }))

    expect(resetEtagSpy.fn).toHaveBeenCalledOnce()
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["events"] })
    expect(invalidateSpy.fn).toHaveBeenCalledWith({ queryKey: ["dashboard", "events"] })
    expect(myQuery.refetch).not.toHaveBeenCalled()
  })
})

describe("EventsFeature My Events pagination, scope resets, and error guards", () => {
  it("resets the My Events cursor to page 1 when the signed-in user or campus date anchor changes", async () => {
    routerState.search = { tab: "my", dr: "today" }
    clockState.value = Date.parse("2026-08-09T23:59:00.000Z")
    myQuery.data = makeMyPage([makeEvent({ id: "p1" })], null, "cursor-1")
    const user = userEvent.setup()

    const { rerender } = render(<EventsFeature />)

    await user.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({
      cursor: "cursor-1",
      dateAnchor: "2026-08-09",
    })

    authState.user = { id: "user-2", role: "student" }
    rerender(<EventsFeature />)
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null, dateAnchor: "2026-08-09" })
    expect(screen.getByRole("button", { name: enCommon.pagination.firstPage })).toBeDisabled()

    await user.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })

    clockState.value = Date.parse("2026-08-10T00:01:00.000Z")
    rerender(<EventsFeature />)
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null, dateAnchor: "2026-08-10" })
    expect(screen.getByRole("button", { name: enCommon.pagination.firstPage })).toBeDisabled()
  })

  it("clears previous history on First Page and ends cleanly on a normal last page without false cycle errors", async () => {
    routerState.search = { tab: "my" }
    myQuery.data = makeMyPage([makeEvent({ id: "p1" })], null, "cursor-1", true)
    const user = userEvent.setup()

    const { rerender } = render(<EventsFeature />)

    await user.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))
    myQuery.data = makeMyPage([makeEvent({ id: "p2" })], "cursor-1", null, false)
    rerender(<EventsFeature />)

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.pagination.nextPage })).toBeDisabled()
    expect(screen.getByRole("button", { name: enCommon.pagination.prevPage })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: enCommon.pagination.firstPage }))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null })
    expect(screen.getByRole("button", { name: enCommon.pagination.firstPage })).toBeDisabled()
    expect(screen.getByRole("button", { name: enCommon.pagination.prevPage })).toBeDisabled()
  })

  it("disables next page when has_more and next_cursor disagree or when a cursor cycle is detected", async () => {
    routerState.search = { tab: "my" }
    myQuery.data = makeMyPage([makeEvent({ id: "bad-no-cursor" })], null, null, true)
    const user = userEvent.setup()

    const { rerender } = render(<EventsFeature />)
    expect(screen.getByRole("button", { name: enCommon.pagination.nextPage })).toBeDisabled()

    myQuery.data = makeMyPage([makeEvent({ id: "bad-no-more" })], null, "cursor-1", false)
    rerender(<EventsFeature />)
    expect(screen.getByRole("button", { name: enCommon.pagination.nextPage })).toBeDisabled()

    myQuery.data = makeMyPage([makeEvent({ id: "p1" })], null, "cursor-1", true)
    rerender(<EventsFeature />)
    await user.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))

    myQuery.data = makeMyPage([makeEvent({ id: "p2" })], "cursor-1", "cursor-2", true)
    rerender(<EventsFeature />)
    await user.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))

    myQuery.data = makeMyPage([makeEvent({ id: "p3" })], "cursor-2", "cursor-1", true)
    rerender(<EventsFeature />)

    expect(screen.getByRole("alert")).toHaveTextContent(enCommon.statuses.error)
    expect(screen.getByRole("button", { name: enCommon.pagination.nextPage })).toBeDisabled()
  })

  it("shows an error alert when a paginated My Events query fails and retries via refetchMyEvents without resetting cursor", async () => {
    const user = userEvent.setup()
    routerState.search = { tab: "my" }
    myQuery.data = makeMyPage([makeEvent({ id: "p1" })], null, "cursor-1", true)
    listQuery.isError = false

    const { rerender } = render(<EventsFeature />)
    await user.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })

    myQuery.data = undefined
    myQuery.isError = true
    rerender(<EventsFeature />)

    expect(screen.getByRole("alert")).toHaveTextContent(enCommon.statuses.error)
    await user.click(screen.getByRole("button", { name: enCommon.statuses.tryAgain }))
    expect(myQuery.refetch).toHaveBeenCalledTimes(1)
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })
  })

  it("hides the empty-state create action from non-admins on My Events and shows it for admins", () => {
    routerState.search = { tab: "my" }
    myQuery.data = makeMyPage([])
    authState.user = { id: "student-1", role: "student" }

    const { rerender } = render(<EventsFeature />)
    expect(
      screen.queryByRole("button", { name: enEvents.actions.openCreate })
    ).not.toBeInTheDocument()

    authState.user = { id: "admin-1", role: "admin" }
    rerender(<EventsFeature />)
    expect(
      screen.getAllByRole("button", { name: enEvents.actions.openCreate }).length
    ).toBeGreaterThan(1)
  })

  it("resets My Events pagination cursor on browser session generation rotation and sort changes", async () => {
    const user = userEvent.setup()
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "gen-1", hash: null })
    )
    acceptBrowserSessionGeneration()
    routerState.search = { tab: "my", sort: "upcoming" }
    myQuery.data = makeMyPage([makeEvent({ id: "p1" })], null, "cursor-1", true)

    const { rerender } = render(<EventsFeature />)
    await user.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })

    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "gen-2", hash: null })
    )
    rerender(<EventsFeature />)
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null })

    await user.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-1" })

    routerState.search = { tab: "my", sort: "popular" }
    rerender(<EventsFeature />)
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null })
    localStorage.clear()
  })

  it("ranks events with missing participant_count as 0 rather than above populated events in popular sort", () => {
    routerState.search = { sort: "popular" }
    const populated = makeEvent({ id: "evt-pop", title: "Popular Talk", participant_count: 10 })
    const uncounted = makeEvent({
      id: "evt-zero",
      title: "Uncounted Talk",
      participant_count: undefined,
    })
    listQuery.events = [uncounted, populated]

    render(<EventsFeature />)

    const articles = screen.getAllByRole("article")
    expect(articles.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Popular Talk",
      "Uncounted Talk",
    ])
  })

  it("retains the initial page entry across 20 forward steps and does not jump to page 1 when previous stack is empty", () => {
    routerState.search = { tab: "my" }
    myQuery.data = makeMyPage([makeEvent({ id: "p0" })], null, "cursor-1", true)

    const { rerender } = render(<EventsFeature />)

    for (let step = 1; step <= 20; step += 1) {
      fireEvent.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))
      myQuery.data = makeMyPage(
        [makeEvent({ id: `p${step}` })],
        `cursor-${step}`,
        `cursor-${step + 1}`,
        true
      )
      rerender(<EventsFeature />)
    }
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-20" })

    const visitedTwentyBack: Array<string | null | undefined> = []
    for (let back = 0; back < 20; back += 1) {
      fireEvent.click(screen.getByRole("button", { name: enCommon.pagination.prevPage }))
      visitedTwentyBack.push(queryCalls.mine.at(-1)?.[0].cursor)
    }
    expect(visitedTwentyBack).toEqual([
      ...Array.from({ length: 19 }, (_, index) => `cursor-${19 - index}`),
      null,
    ])
    expect(screen.getByRole("button", { name: enCommon.pagination.firstPage })).toBeDisabled()
    expect(screen.getByRole("button", { name: enCommon.pagination.prevPage })).toBeDisabled()

    act(() => paginationCapture.current?.onPrevious())
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null })
  })

  it("stays on the oldest remembered page instead of jumping to page 1 once the capped back history is used up", () => {
    routerState.search = { tab: "my" }
    myQuery.data = makeMyPage([makeEvent({ id: "p0" })], null, "cursor-1", true)

    const { rerender } = render(<EventsFeature />)

    for (let step = 1; step <= 21; step += 1) {
      fireEvent.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))
      myQuery.data = makeMyPage(
        [makeEvent({ id: `p${step}` })],
        `cursor-${step}`,
        `cursor-${step + 1}`,
        true
      )
      rerender(<EventsFeature />)
    }
    for (let back = 0; back < 19; back += 1) {
      fireEvent.click(screen.getByRole("button", { name: enCommon.pagination.prevPage }))
    }
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-2" })
    expect(screen.getByRole("button", { name: enCommon.pagination.prevPage })).toBeDisabled()

    act(() => paginationCapture.current?.onPrevious())

    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: "cursor-2" })
    expect(screen.getByRole("button", { name: enCommon.pagination.firstPage })).toBeEnabled()
  })

  it("ignores a stale next-page callback captured before the browser session scope changed", () => {
    routerState.search = { tab: "my" }
    myQuery.data = makeMyPage([makeEvent({ id: "p0" })], null, "cursor-1", true)

    const { rerender } = render(<EventsFeature />)
    const staleNext = paginationCapture.current?.onNext
    expect(staleNext).toBeDefined()

    act(() => invalidateSessionEpoch())
    rerender(<EventsFeature />)

    act(() => staleNext?.())
    expect(queryCalls.mine.at(-1)?.[0]).toMatchObject({ cursor: null })
    expect(screen.getByRole("button", { name: enCommon.pagination.firstPage })).toBeDisabled()
    expect(screen.getByRole("button", { name: enCommon.pagination.prevPage })).toBeDisabled()
  })
})

describe("EventsFeature create dialog lifecycle", () => {
  it("closes the create dialog and discards its draft when switching from admin to student", () => {
    authState.user = { id: "admin-1", role: "admin" }
    const { rerender } = render(<EventsFeature />)

    fireEvent.click(screen.getByRole("button", { name: enEvents.actions.openCreate }))
    const dialog = screen.getByRole("dialog", { name: enEvents.dialogs.create.title })
    const titleInput = within(dialog).getByLabelText(/^Title \(English\)/u)
    fireEvent.change(titleInput, { target: { value: "Admin draft event" } })
    expect(titleInput).toHaveValue("Admin draft event")

    authState.user = { id: "student-1", role: "student" }
    rerender(<EventsFeature />)
    expect(
      screen.queryByRole("dialog", { name: enEvents.dialogs.create.title })
    ).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue("Admin draft event")).not.toBeInTheDocument()

    authState.user = { id: "admin-1", role: "admin" }
    rerender(<EventsFeature />)
    expect(
      screen.queryByRole("dialog", { name: enEvents.dialogs.create.title })
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: enEvents.actions.openCreate }))
    const reopenedDialog = screen.getByRole("dialog", { name: enEvents.dialogs.create.title })
    expect(within(reopenedDialog).getByLabelText(/^Title \(English\)/u)).toHaveValue("")
  })

  it("closes the create dialog and discards its draft when switching from teacher to another admin", () => {
    authState.user = { id: "teacher-1", role: "teacher" }
    const { rerender } = render(<EventsFeature />)

    fireEvent.click(screen.getByRole("button", { name: enEvents.actions.openCreate }))
    const dialog = screen.getByRole("dialog", { name: enEvents.dialogs.create.title })
    const titleInput = within(dialog).getByLabelText(/^Title \(English\)/u)
    fireEvent.change(titleInput, { target: { value: "Teacher draft event" } })
    expect(titleInput).toHaveValue("Teacher draft event")

    authState.user = { id: "admin-2", role: "admin" }
    rerender(<EventsFeature />)
    expect(
      screen.queryByRole("dialog", { name: enEvents.dialogs.create.title })
    ).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue("Teacher draft event")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: enEvents.actions.openCreate }))
    const reopenedDialog = screen.getByRole("dialog", { name: enEvents.dialogs.create.title })
    expect(within(reopenedDialog).getByLabelText(/^Title \(English\)/u)).toHaveValue("")
  })
})
