import type { ReactElement, ReactNode } from "react"
import { render as rtlRender, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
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
  fetchNextPage: vi.fn<() => void>(),
  isError: false,
  total: null as number | null,
}))

const myQuery = vi.hoisted(() => ({
  data: {
    items: [] as unknown[],
    total: null,
    limit: 12,
    cursor: null,
    next_cursor: null,
    has_more: false,
  },
  isPending: false,
  isFetching: false,
  isError: false,
  refetch: vi.fn<() => void>(),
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

beforeEach(() => {
  acceptBrowserSessionGeneration()
  invalidateSessionEpoch()
  routerState.search = {}
  routerState.navigate = vi.fn<(options: NavigateCall) => void>()
})

afterEach(() => {
  vi.clearAllMocks()
})

describe("EventsFeature resetFilters rebinding edges", () => {
  it("rebinds resetFilters when tab switches with the same navigate", async () => {
    const activeFilters = {
      tab: "active",
      q: "robotics",
      loc: "Hall A",
      cat: "lecture",
      dr: "today",
      sort: "upcoming",
    }
    const myFilters = { ...activeFilters, tab: "my" }
    const stableNavigate = vi.fn<(options: NavigateCall) => void>()
    routerState.search = activeFilters
    routerState.navigate = stableNavigate
    const user = userEvent.setup()

    const { rerender } = render(<EventsFeature />)

    routerState.search = myFilters
    rerender(<EventsFeature />)

    await user.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(stableNavigate).toHaveBeenCalledTimes(1)
    expect(stableNavigate.mock.calls[0]?.[0].search(myFilters)).toEqual({
      tab: "my",
      q: "robotics",
      loc: "Hall A",
    })

    routerState.search = activeFilters
    rerender(<EventsFeature />)

    await user.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(stableNavigate).toHaveBeenCalledTimes(2)
    expect(stableNavigate.mock.calls[1]?.[0].search(activeFilters)).toEqual({
      tab: "active",
    })
  })

  it("rebinds resetFilters when navigate changes across renders on the same tab", async () => {
    const firstNavigate = vi.fn<(options: NavigateCall) => void>()
    const secondNavigate = vi.fn<(options: NavigateCall) => void>()
    const search = { tab: "active", cat: "lecture" }
    routerState.search = search
    routerState.navigate = firstNavigate
    const user = userEvent.setup()

    const { rerender } = render(<EventsFeature />)

    routerState.navigate = secondNavigate
    rerender(<EventsFeature />)

    await user.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(firstNavigate).not.toHaveBeenCalled()
    expect(secondNavigate).toHaveBeenCalledTimes(1)
    expect(secondNavigate.mock.calls[0]?.[0].search(search)).toEqual({ tab: "active" })
  })
})
