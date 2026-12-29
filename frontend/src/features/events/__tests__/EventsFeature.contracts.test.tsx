import type { ReactElement, ReactNode } from "react"
import { fireEvent, render as rtlRender, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))

type NavigateCall = {
  to: string
  search: (prev: Record<string, unknown>) => Record<string, unknown>
  replace?: boolean
  resetScroll?: boolean
  viewTransition?: boolean
}

const routerState = vi.hoisted(() => ({
  search: {} as Record<string, string | undefined>,
  navigate: vi.fn<(options: NavigateCall) => void>(),
}))
const listQuery = vi.hoisted(() => ({
  events: [] as unknown[],
  isPending: false,
  isFetching: false,
  isFetchingNextPage: false,
  hasNextPage: false,
  fetchNextPage: vi.fn(),
  isError: false,
  total: 0,
}))
const myQuery = vi.hoisted(() => ({
  data: { items: [], total: null, limit: 12, cursor: null, next_cursor: null, has_more: false },
  isPending: false,
  isFetching: false,
  isError: false,
  refetch: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "user-1", role: "student" } }),
}))
vi.mock("@/contexts/LanguageContext", () => ({ useLanguage: () => ({ language: "en" }) }))
vi.mock("@/contexts/CampusTimezoneContext", () => ({ useCampusTimezone: () => "UTC" }))
vi.mock("@/hooks/useOnlineStatus", () => ({ useOnlineStatus: () => true }))
vi.mock("@/hooks/useDebounced", () => ({ useDebounced: (value: string) => value }))
vi.mock("@/hooks/useMinuteClock", () => ({
  useMinuteClock: () => Date.parse("2026-08-09T12:00:00.000Z"),
}))
vi.mock("@/hooks/ui/useStableListHeight", () => ({ useStableListHeight: () => undefined }))
vi.mock("@/hooks/useEventsKeyboardNav", () => ({
  useEventsKeyboardNav: () => ({ activeIndex: -1, registerRef: vi.fn() }),
}))
vi.mock("@tanstack/react-router", () => ({
  useSearch: () => routerState.search,
  useNavigate: () => routerState.navigate,
}))
vi.mock("@/api/hooks/events", () => ({
  EVENTS_PAGE_SIZE: 12,
  useEventsListQuery: () => listQuery,
  useMyEventsPageQuery: () => myQuery,
}))
vi.mock("@/api/client", () => ({ resetEtagCache: vi.fn() }))
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}))
vi.mock("@/components/events/EventCard/EventCard", () => ({ default: () => null }))
vi.mock("../components/EventFormDialog", () => ({ EventFormDialog: () => null }))
vi.mock("../components/EventsShortcutsOverlay", () => ({ EventsShortcutsOverlay: () => null }))

import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { EventsFeature } from "../EventsFeature"

function render(ui: ReactElement) {
  const i18n = createLazyI18n({ events: enEvents, common: enCommon, schedule: enSchedule })
  return rtlRender(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
    ),
  })
}

describe("EventsFeature contracts", () => {
  beforeEach(() => {
    acceptBrowserSessionGeneration()
    invalidateSessionEpoch()
    routerState.search = {}
    routerState.navigate = vi.fn<(options: NavigateCall) => void>()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it("passes replace navigation flags without scroll or transition and keeps popular sort on My", () => {
    const initial = {
      tab: "my",
      q: "ai",
      loc: "Room 1",
      cat: "lecture",
      dr: "today",
      sort: "popular",
    }
    routerState.search = initial
    render(<EventsFeature />)

    fireEvent.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(routerState.navigate).toHaveBeenCalledTimes(1)
    const call = routerState.navigate.mock.calls[0]?.[0]
    expect(call?.to).toBe(".")
    expect(call?.replace).toBe(true)
    expect(call?.resetScroll).toBe(false)
    expect(call?.viewTransition).toBe(false)
    expect(call?.search(initial)).toEqual({
      tab: "my",
      q: "ai",
      loc: "Room 1",
      sort: "popular",
    })
  })

  it("rebinds resetFilters when tab changes and when navigate changes", () => {
    const firstNavigate = vi.fn<(options: NavigateCall) => void>()
    const secondNavigate = vi.fn<(options: NavigateCall) => void>()
    const initial = { tab: "active", q: "ai", loc: "Room 1", cat: "lecture" }
    routerState.search = initial
    routerState.navigate = firstNavigate

    const { rerender } = render(<EventsFeature />)
    routerState.search = { ...initial, tab: "my" }
    rerender(<EventsFeature />)

    fireEvent.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(firstNavigate).toHaveBeenCalledTimes(1)
    expect(firstNavigate.mock.calls[0]?.[0].search(initial)).toEqual({
      tab: "active",
      q: "ai",
      loc: "Room 1",
    })

    routerState.navigate = secondNavigate
    rerender(<EventsFeature />)

    fireEvent.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(firstNavigate).toHaveBeenCalledTimes(1)
    expect(secondNavigate).toHaveBeenCalledTimes(1)
    expect(secondNavigate.mock.calls[0]?.[0].search(initial)).toEqual({
      tab: "active",
      q: "ai",
      loc: "Room 1",
    })

    routerState.search = initial
    rerender(<EventsFeature />)

    fireEvent.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(secondNavigate).toHaveBeenCalledTimes(2)
    expect(secondNavigate.mock.calls[1]?.[0].search(initial)).toEqual({
      tab: "active",
    })
  })

  it("does not treat popular sort alone as an active narrowing filter", () => {
    routerState.search = { tab: "active", sort: "popular" }
    render(<EventsFeature />)

    expect(screen.getByRole("heading", { name: enEvents.states.none })).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enSchedule.empty.resetFilters })
    ).not.toBeInTheDocument()
  })

  it("treats search and location as active narrowing filters on the archive tab", () => {
    routerState.search = { tab: "archive", q: "chess" }
    const { rerender } = render(<EventsFeature />)

    expect(screen.getByRole("heading", { name: enEvents.states.empty })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enSchedule.empty.resetFilters })).toBeInTheDocument()

    routerState.search = { tab: "archive", loc: "Hall B" }
    rerender(<EventsFeature />)

    expect(screen.getByRole("heading", { name: enEvents.states.empty })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enSchedule.empty.resetFilters })).toBeInTheDocument()
  })
})
