// Integration tests verifying MapFeature highlighting and room occupancy stay anchored to today.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import { Suspense } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { pageScheduleQueryOptions, scheduleGroupsQueryOptions } from "@/api/hooks/schedule"
import { setQueryCacheIdentity } from "@/app/queryClient"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enCommon from "@/i18n/locales/en/common.json"
import enMap from "@/i18n/locales/en/map.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { createSyncI18n } from "@/tests/helpers/lazyI18n"
import type { User } from "@/types/User"

type ApiClientModule = typeof import("@/api/client")

const mapProps = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<ApiClientModule>()
  return {
    ...actual,
    default: {
      ...actual.default,
      get: vi.fn(() => new Promise(() => undefined)),
    },
  }
})

vi.mock("@/components/map/MapLibreMap", () => ({
  MapLibreMapComponent: (props: Record<string, unknown>) => {
    mapProps.current = props
    return null
  },
}))

vi.mock("@/features/map/loadMapLibre", () => ({
  loadMapLibre: () =>
    import("@/components/map/MapLibreMap").then((m) => ({ default: m.MapLibreMapComponent })),
}))

vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: {}, setParam: vi.fn(), setParams: vi.fn() }),
}))

vi.mock("@/hooks/useTimeOfDay", () => ({ useTimeOfDay: () => "afternoon" }))
vi.mock("@/hooks/useSeason", () => ({ useSeason: () => "spring" }))

vi.mock("@/hooks/useMapEvents", () => ({
  useMapEvents: () => ({
    events: [],
    hasMoreEvents: false,
    isLoadingMoreEvents: false,
    loadMoreEvents: vi.fn(),
  }),
}))

vi.mock("@/hooks/useMapWeather", () => ({
  useMapWeather: () => ({ data: undefined, isLoading: false }),
}))

vi.mock("@/hooks/useMapKeyboardShortcuts", () => ({
  useMapKeyboardShortcuts: () => undefined,
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => false,
}))

vi.mock("@/contexts/AppShellContext", () => ({
  useAppShell: () => ({
    setOverlayState: vi.fn(),
    scrollToTop: vi.fn(),
    markScrollSnapshot: vi.fn(),
    restoreScrollIfNeeded: vi.fn(),
  }),
}))

import { MapFeature } from "@/features/map/MapFeature"

const GROUP_ID = "group-a"

function makeUser(overrides: Partial<User> & { id: string }): User {
  return {
    email: `${overrides.id}@example.invalid`,
    is_active: true,
    role: "student",
    group_id: null,
    ...overrides,
  }
}

function makeLesson(overrides: Partial<Lesson> & { id: string }): Lesson {
  return {
    weekday: "monday",
    parity: "both",
    start_time: "09:00",
    end_time: "10:30",
    subject: "Course",
    teacher: "Instructor",
    room: "ГУК-101",
    lesson_type: "lecture",
    group_id: GROUP_ID,
    ...overrides,
  }
}

const WEEK_LESSONS: Lesson[] = [
  makeLesson({
    id: "odd-now",
    weekday: "monday",
    parity: "odd",
    start_time: "09:00",
    end_time: "10:30",
    room: "ГУК-101",
    subject: "Odd Linear Algebra",
  }),
  makeLesson({
    id: "odd-next",
    weekday: "monday",
    parity: "odd",
    start_time: "11:00",
    end_time: "12:30",
    room: "ПА-201",
    subject: "Odd Physics",
  }),
  makeLesson({
    id: "even-decoy",
    weekday: "monday",
    parity: "even",
    start_time: "09:00",
    end_time: "10:30",
    room: "ГУК-106",
    subject: "Even Decoy",
  }),
]

function makeI18n() {
  return createSyncI18n(
    {
      en: {
        map: enMap,
        common: enCommon,
        schedule: enSchedule,
      },
    },
    { language: "en", defaultNS: "map" }
  )
}

function renderMapFeature(client: QueryClient) {
  const i18n = makeI18n()
  return render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <CampusTimezoneProvider timeZone="UTC">
          <Suspense fallback={null}>
            <MapFeature />
          </Suspense>
        </CampusTimezoneProvider>
      </QueryClientProvider>
    </I18nextProvider>
  )
}

describe("MapFeature — week offset independence", () => {
  beforeEach(() => {
    mapProps.current = null
    window.localStorage.clear()
    useScheduleUIStore.getState().resetPreferences()
    acceptBrowserSessionGeneration()
    setQueryCacheIdentity(null)
    useAuthStore.setState({ user: null, loading: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
    useScheduleUIStore.getState().resetPreferences()
    useAuthStore.setState({ user: null, loading: true })
    setQueryCacheIdentity(null)
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.restoreAllMocks()
  })

  it.each([1, -1])(
    "keeps next-lesson highlight and room occupancy from the real week at offset %i",
    async (offset) => {
      vi.useFakeTimers({ toFake: ["Date"] })
      // Monday 2026-06-15 at 09:30 UTC is ISO week 25 (odd).
      vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))

      const owner = makeUser({ id: "student-map-offset", role: "student", group_id: GROUP_ID })
      useAuthStore.setState({ user: owner, loading: false })
      setQueryCacheIdentity(owner.id)
      const client = new QueryClient({
        defaultOptions: {
          queries: { gcTime: Infinity },
        },
      })
      client.setQueryData(scheduleGroupsQueryOptions(false, "en").queryKey, [
        { id: GROUP_ID, name: "Group A" },
      ])
      client.setQueryData(pageScheduleQueryOptions(GROUP_ID, false, "en").queryKey, WEEK_LESSONS)

      useScheduleUIStore.getState().setWeekOffset(offset)
      renderMapFeature(client)

      await waitFor(() => expect(mapProps.current).not.toBeNull())
      expect(mapProps.current!.highlightedBuilding).toBe("ПА")

      const onSelectBuilding = mapProps.current!.onSelectBuilding as (id: string) => void
      act(() => onSelectBuilding("ГУК"))

      const guk101Button = await screen.findByRole("button", {
        name: (name) => name.includes("ГУК-101"),
      })
      expect(within(guk101Button).getByText("Busy until 10:30")).toBeInTheDocument()

      const guk106Button = screen.getByRole("button", {
        name: (name) => name.includes("ГУК-106"),
      })
      expect(within(guk106Button).getByText("Free")).toBeInTheDocument()
    }
  )

  it("registers a single schedule clock interval when mounted", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
    vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"))
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")

    const owner = makeUser({ id: "student-map-single-clock", role: "student", group_id: GROUP_ID })
    useAuthStore.setState({ user: owner, loading: false })
    setQueryCacheIdentity(owner.id)
    const client = new QueryClient({
      defaultOptions: {
        queries: { gcTime: Infinity },
      },
    })
    client.setQueryData(scheduleGroupsQueryOptions(false, "en").queryKey, [
      { id: GROUP_ID, name: "Group A" },
    ])
    client.setQueryData(pageScheduleQueryOptions(GROUP_ID, false, "en").queryKey, WEEK_LESSONS)

    renderMapFeature(client)
    await waitFor(() => expect(mapProps.current).not.toBeNull())

    const scheduleClockCalls = setIntervalSpy.mock.calls.filter(([, delay]) => delay === 30_000)
    expect(scheduleClockCalls).toHaveLength(1)
  })
})
