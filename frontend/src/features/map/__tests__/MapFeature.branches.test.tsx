import { render, screen, fireEvent, act, waitFor, within } from "@testing-library/react"
import type { ComponentProps, ComponentType } from "react"
import { Suspense } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MapSearchBar as RealMapSearchBar } from "@/components/map/MapSearchBar"

type _MockedMapSidebarModule = typeof import("@/components/map/MapSidebar")

/* ──────────────────────────────────────────────────────────────────────────
 * MapFeature.branches.test.tsx — drives the uncovered orchestration handlers
 * that the primary MapFeature.test.tsx (mount-only) never exercises:
 *   - handleMapMoveEnd setTimeout body + debounce-cleanup (127-132, 137)
 *   - building / floor / room / close / navigate handlers (143-167)
 *   - Escape-key → close sidebar (173-176)
 *   - handleToggleFullscreen both branches (183-189)
 *   - MapSidebar render path + currentFloor lookup (206, 276-287)
 *   - weather / nextLesson / narrow-layout cold branches (213, 239, 260, 266)
 *   - getCampusBuildings locale fallback (80)
 *
 * Unlike the primary test which stubs MapLibreMap → null, this file uses a
 * richer mock that surfaces the orchestration props so the callbacks can be
 * fired from a real event. MapLibreMap is lazy-loaded behind <Suspense>, so
 * every test awaits `whenMapMounted()` before reading `mapProps.current`.
 * useMapKeyboardShortcuts is captured so its options can be invoked directly.
 * ────────────────────────────────────────────────────────────────────────── */

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const i18nMock = vi.hoisted(() => ({
  resolvedLanguage: "en" as string | undefined,
  language: "en" as string,
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      language: i18nMock.language,
      resolvedLanguage: i18nMock.resolvedLanguage,
      changeLanguage: () => Promise.resolve(),
    },
  }),
  withTranslation: () => (Component: ComponentType) => Component,
  Trans: ({ children }: { children?: React.ReactNode }) => children,
}))

const mq = vi.hoisted(() => ({ narrow: false, reduced: false }))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: (q: string) => (q.includes("reduce") ? mq.reduced : mq.narrow),
}))

/* Capture the props MapFeature passes into the lazy MapLibre child so the
   orchestration callbacks can be fired from the test. */
const mapProps = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}))
vi.mock("@/components/map/MapLibreMap", () => ({
  MapLibreMapComponent: (props: Record<string, unknown>) => {
    mapProps.current = props
    return null
  },
}))

/* Keep this orchestration test independent from MapLibre's worker and CSS
   side effects. MapFeature owns the lazy loader, so mocking only the child
   module still executes loadMapLibre's browser-only Promise.all path in a
   Stryker sandbox where those assets are unavailable. */
vi.mock("@/features/map/loadMapLibre", () => ({
  loadMapLibre: () =>
    import("@/components/map/MapLibreMap").then((m) => ({ default: m.MapLibreMapComponent })),
}))

/* Capture the keyboard-shortcut options so we can invoke them directly. */
// Named methods (not a string-index Record) so dot-access isn't widened to
// `| undefined` by noUncheckedIndexedAccess when we invoke them below.
type KsOpts = {
  onSelectBuilding: (arg?: unknown) => void
  onDeselectBuilding: (arg?: unknown) => void
  onToggleShortcuts: (arg?: unknown) => void
  onFocusSearch: (arg?: unknown) => void
  onToggleFullscreen: (arg?: unknown) => void
}
const ksOptions = vi.hoisted(() => ({
  current: null as KsOpts | null,
}))
vi.mock("@/hooks/useMapKeyboardShortcuts", () => ({
  useMapKeyboardShortcuts: (opts: Record<string, (arg?: unknown) => void>) => {
    ksOptions.current = opts as unknown as KsOpts
  },
}))

/* URL-state hook — varied per test for the latched-viewport branch. */
const urlState = vi.hoisted(() => ({
  params: {} as Record<string, unknown>,
  setParams: vi.fn((..._a: unknown[]) => undefined),
}))
vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: urlState.params, setParams: urlState.setParams }),
}))

vi.mock("@/hooks/useTimeOfDay", () => ({ useTimeOfDay: () => "afternoon" }))
vi.mock("@/hooks/useSeason", () => ({ useSeason: () => "spring" }))

const scheduleData = vi.hoisted(() => ({
  nextLesson: null as { room: string; subject: string } | null,
  timeLeftShort: "",
  todayLessons: [{ id: "lesson-1" }] as unknown[],
  isOwnGroupSelected: false,
}))
vi.mock("@/hooks/useScheduleData", () => ({
  useScheduleData: () => ({
    nextLesson: scheduleData.nextLesson,
    timeLeftShort: scheduleData.timeLeftShort,
    todayLessons: scheduleData.todayLessons,
    isOwnGroupSelected: scheduleData.isOwnGroupSelected,
  }),
}))
const sidebarProps = vi.hoisted(() => ({
  current: null as {
    building?: { letter?: string } | undefined
    selectedFloor?: number | undefined
    selectedRoom?: string | null | undefined
    todayLessons?: unknown
  } | null,
}))
vi.mock("@/components/map/MapSidebar", async (importOriginal) => {
  const actual = await importOriginal<_MockedMapSidebarModule>()
  return {
    ...actual,
    MapSidebar: (props: ComponentProps<typeof actual.MapSidebar>) => {
      sidebarProps.current = props
      return <actual.MapSidebar {...props} />
    },
  }
})
const mapEventsPagination = vi.hoisted(() => ({
  hasMoreEvents: false,
  isLoadingMoreEvents: false,
  loadMoreEvents: vi.fn(),
}))
vi.mock("@/hooks/useMapEvents", () => ({
  useMapEvents: () => ({
    events: [],
    isLoading: false,
    hasMoreEvents: mapEventsPagination.hasMoreEvents,
    isLoadingMoreEvents: mapEventsPagination.isLoadingMoreEvents,
    loadMoreEvents: mapEventsPagination.loadMoreEvents,
  }),
}))

const weather = vi.hoisted(() => ({
  value: undefined as { condition: string } | undefined,
}))
vi.mock("@/hooks/useMapWeather", () => ({ useMapWeather: () => ({ data: weather.value }) }))

/* Avoid AppShellProvider — MapSidebar reads useAppShell() only when rendered. */
vi.mock("@/contexts/AppShellContext", () => ({
  useAppShell: () => ({
    setOverlayState: vi.fn(),
    scrollToTop: vi.fn(),
    markScrollSnapshot: vi.fn(),
    restoreScrollIfNeeded: vi.fn(),
  }),
}))

/* Stub MapSearchBar so its onSelectRoom (→ navigateToRoom) is fireable. */
const searchProps = vi.hoisted(() => ({
  current: null as ComponentProps<typeof RealMapSearchBar> | null,
  renderActual: false,
}))
vi.mock(import("@/components/map/MapSearchBar"), async (importOriginal) => {
  const { MapSearchBar } = await importOriginal()
  return {
    MapSearchBar: (props: ComponentProps<typeof RealMapSearchBar>) => {
      searchProps.current = props
      if (searchProps.renderActual) return <MapSearchBar {...props} />
      return (
        <>
          <input data-testid="search-input" ref={props.searchInputRef} />
          <button data-testid="search-room" onClick={() => props.onSelectRoom("ГУК", 2, "ГУК-201")}>
            search-room
          </button>
        </>
      )
    },
  }
})

import { MapFeature } from "@/features/map/MapFeature"

function renderFeature() {
  return render(
    <Suspense fallback={null}>
      <MapFeature />
    </Suspense>
  )
}

/* The page loads its lazy MapLibre chunk on render; wait until it has mounted. */
async function whenMapMounted() {
  await waitFor(() => expect(mapProps.current).not.toBeNull())
}

function getSelectBuilding() {
  return mapProps.current!.onSelectBuilding as (id: string) => void
}

beforeEach(() => {
  searchProps.renderActual = false
  mapProps.current = null
  ksOptions.current = null
  searchProps.current = null
  urlState.params = {}
  urlState.setParams = vi.fn((..._a: unknown[]) => undefined)
  i18nMock.resolvedLanguage = "en"
  i18nMock.language = "en"
  scheduleData.nextLesson = null
  scheduleData.timeLeftShort = ""
  scheduleData.isOwnGroupSelected = false
  sidebarProps.current = null
  weather.value = undefined
  mapEventsPagination.hasMoreEvents = false
  mapEventsPagination.isLoadingMoreEvents = false
  mapEventsPagination.loadMoreEvents = vi.fn()
  mq.narrow = false
  mq.reduced = false
})

afterEach(() => {
  vi.useRealTimers()
})

describe("MapFeature — map event pagination", () => {
  it("loads another marker page and disables requests while it is pending", async () => {
    const loadMoreEvents = vi.fn()
    mapEventsPagination.hasMoreEvents = true
    mapEventsPagination.loadMoreEvents = loadMoreEvents
    const view = renderFeature()
    await whenMapMounted()

    const loadMoreButton = screen.getByRole("button", {
      name: "common:buttons.loadMore",
    })
    expect(loadMoreButton).toBeEnabled()
    fireEvent.click(loadMoreButton)
    expect(loadMoreEvents).toHaveBeenCalledOnce()

    mapEventsPagination.isLoadingMoreEvents = true
    view.rerender(
      <Suspense fallback={null}>
        <MapFeature />
      </Suspense>
    )
    const loadingButton = screen.getByRole("button", {
      name: "common:buttons.loadMore",
    })
    expect(loadingButton).toHaveAttribute("aria-disabled", "true")
    expect(loadingButton).toHaveAttribute("aria-busy", "true")
  })

  it("hides the map pagination control when no cursor page remains", async () => {
    renderFeature()
    await whenMapMounted()
    expect(
      screen.queryByRole("button", { name: "common:buttons.loadMore" })
    ).not.toBeInTheDocument()
  })
})

describe("MapFeature — orchestration handlers", () => {
  it("uses the deterministic server snapshot during SSR", () => {
    expect(renderToString(<MapFeature />)).toContain("map-theme")
  })

  it("opens the sidebar when a building is selected via MapLibre, then closes it", async () => {
    renderFeature()
    await whenMapMounted()

    // No sidebar before selecting a building (cold branch 276 false side).
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()

    // onSelectBuilding fires handleBuildingClick (143-145) → currentBuilding
    // becomes "ГУК" → currentFloor lookup (206) → MapSidebar renders (276-287).
    act(() => getSelectBuilding()("ГУК"))
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()

    // The visible close button exercises the callback passed at line 295 and
    // proves the user-facing close path unmounts the sidebar.
    act(() => fireEvent.click(screen.getByRole("button", { name: "sidebar.close" })))
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()

    // onDeselectBuilding → handleCloseSidebar (157-161) remains covered as a
    // separate map-originated close path.
    act(() => getSelectBuilding()("ГУК"))
    const onDeselect = mapProps.current!.onDeselectBuilding as () => void
    act(() => onDeselect())
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()
  })

  it.each([
    [true, [{ id: "lesson-1" }]],
    [false, undefined],
  ])(
    "gives the sidebar the day's lessons only for the user's own group (own group: %s)",
    async (isOwnGroupSelected, expected) => {
      scheduleData.isOwnGroupSelected = isOwnGroupSelected
      renderFeature()
      await whenMapMounted()

      act(() => getSelectBuilding()("ГУК"))

      expect(sidebarProps.current?.todayLessons).toEqual(expected)
    }
  )

  it("renders the flex-row layout when narrow=false and a building is selected (branch 239)", async () => {
    const { container } = renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))
    expect(container.querySelector(".flex.flex-row")).not.toBeNull()
  })

  it("stacks the map viewport in a column until a building opens the side-by-side layout", async () => {
    const { container } = renderFeature()
    await whenMapMounted()
    const layout = () => container.querySelector(".map-viewport")!.parentElement!

    expect(layout()).toHaveClass("flex", "gap-4", "flex-col")
    expect(layout()).not.toHaveClass("flex-row")

    act(() => getSelectBuilding()("ГУК"))
    expect(layout()).toHaveClass("flex", "gap-4", "flex-row")
    expect(layout()).not.toHaveClass("flex-col")

    const onDeselect = mapProps.current!.onDeselectBuilding as () => void
    act(() => onDeselect())
    expect(layout()).toHaveClass("flex-col")
    expect(layout()).not.toHaveClass("flex-row")
  })

  it("keeps the column layout on a narrow viewport with a building selected", async () => {
    mq.narrow = true
    const { container } = renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))

    const layout = container.querySelector(".map-viewport")!.parentElement!
    expect(layout).toHaveClass("flex", "gap-4", "flex-col")
    expect(layout).not.toHaveClass("flex-row")
  })

  it("keeps flex-col layout on narrow viewport even with a building selected", async () => {
    mq.narrow = true
    const { container } = renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))
    expect(container.querySelector(".flex.flex-row")).toBeNull()
    // Mobile sidebar renders as a bottom-sheet role="dialog" (no visible close
    // button — it uses a drag handle); presence proves the sidebar mounted.
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("drives floor + room handlers through the rendered sidebar", async () => {
    renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))

    // A room button (rendered as the room id text on floor 1) exercises
    // handleRoomClick (153-154) → setSelectedRoom.
    act(() => fireEvent.click(screen.getByText("ГУК-101")))

    // The floor selector lives in its own radiogroup inside the sidebar
    // (MapCategoryFilter also uses role="radio", so scope to the floor group).
    const floorGroup = screen.getByRole("radiogroup", { name: "floorPlan.selectFloor" })
    const floorRadios = within(floorGroup).getAllByRole("radio")
    expect(floorRadios.length).toBeGreaterThan(1)
    // Clicking floor 2 exercises handleFloorChange (148-150) → resets selectedRoom.
    act(() => fireEvent.click(floorRadios[1]!))

    // Sidebar still mounted; floor 2 rooms now visible.
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
    expect(screen.getByText("ГУК-201")).toBeInTheDocument()
  })

  it("navigates to a room via the search bar (navigateToRoom 164-167)", async () => {
    renderFeature()
    await whenMapMounted()
    // MapSearchBar fires onSelectRoom(letter, floor, roomId) → navigateToRoom,
    // which sets selectedBuilding + selectedFloor + selectedRoom and renders
    // the sidebar with the chosen floor.
    act(() => fireEvent.click(screen.getByTestId("search-room")))
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
    // selectedFloor=2 was applied → MapSidebar gets the building's floor-2 data.
    expect(searchProps.current).not.toBeNull()
  })

  it("debounces map move-end and writes serialized viewport via setUrlParams (127-132)", async () => {
    renderFeature()
    await whenMapMounted()
    vi.useFakeTimers()
    const onMoveEnd = mapProps.current!.onMapMoveEnd as (s: {
      zoom: number
      latitude: number
      longitude: number
      pitch: number
      bearing: number
    }) => void

    act(() => {
      onMoveEnd({ zoom: 16, latitude: 55.714, longitude: 37.818, pitch: 30, bearing: 90 })
      // Fire again before the debounce elapses → exercises the
      // `if (moveEndDebounceRef.current) clearTimeout(...)` true branch (128).
      onMoveEnd({ zoom: 17, latitude: 55.715, longitude: 37.819, pitch: 40, bearing: 120 })
    })
    expect(urlState.setParams).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(500)
    })
    // Only the second (last) move-end commits, with serialized numbers.
    expect(urlState.setParams).toHaveBeenCalledTimes(1)
    expect(urlState.setParams).toHaveBeenCalledWith({
      z: 17,
      lat: 55.715,
      lng: 37.819,
      p: 40,
      b: 120,
    })
  })

  it("keeps the map page from rerendering while move-end writes are debounced", async () => {
    renderFeature()
    await whenMapMounted()
    vi.useFakeTimers()
    const initialMapProps = mapProps.current
    const onMoveEnd = initialMapProps!.onMapMoveEnd as (state: {
      zoom: number
      latitude: number
      longitude: number
      pitch: number
      bearing: number
    }) => void

    act(() => {
      onMoveEnd({ zoom: 16, latitude: 55.714, longitude: 37.818, pitch: 30, bearing: 90 })
    })
    expect(mapProps.current).toBe(initialMapProps)
    act(() => vi.advanceTimersByTime(250))
    act(() => {
      onMoveEnd({ zoom: 17, latitude: 55.715, longitude: 37.819, pitch: 40, bearing: 120 })
    })
    expect(mapProps.current).toBe(initialMapProps)
    act(() => vi.advanceTimersByTime(499))
    expect(urlState.setParams).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(urlState.setParams).toHaveBeenCalledOnce()
    expect(urlState.setParams).toHaveBeenCalledWith({
      z: 17,
      lat: 55.715,
      lng: 37.819,
      p: 40,
      b: 120,
    })
  })

  it("clears the pending move-end timer on unmount (cleanup branch 137)", async () => {
    const { unmount } = renderFeature()
    await whenMapMounted()
    vi.useFakeTimers()
    const clearSpy = vi.spyOn(globalThis, "clearTimeout")
    const onMoveEnd = mapProps.current!.onMapMoveEnd as (s: {
      zoom: number
      latitude: number
      longitude: number
      pitch: number
      bearing: number
    }) => void
    act(() => {
      onMoveEnd({ zoom: 16, latitude: 55.714, longitude: 37.818, pitch: 30, bearing: 90 })
    })
    unmount()
    // Unmount cleanup clears the still-pending debounce timer.
    expect(clearSpy).toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(500))
    expect(urlState.setParams).not.toHaveBeenCalled()
    clearSpy.mockRestore()
  })

  it("uses the latest URL setter when it changes before the debounce fires", async () => {
    const { rerender } = renderFeature()
    await whenMapMounted()
    vi.useFakeTimers()
    const previousSetter = urlState.setParams
    const onMoveEnd = mapProps.current!.onMapMoveEnd as (state: {
      zoom: number
      latitude: number
      longitude: number
      pitch: number
      bearing: number
    }) => void
    act(() => {
      onMoveEnd({ zoom: 16, latitude: 55.714, longitude: 37.818, pitch: 30, bearing: 90 })
    })

    urlState.setParams = vi.fn((..._a: unknown[]) => undefined)
    rerender(
      <Suspense fallback={null}>
        <MapFeature />
      </Suspense>
    )
    act(() => vi.advanceTimersByTime(500))
    expect(previousSetter).not.toHaveBeenCalled()
    expect(urlState.setParams).toHaveBeenCalledOnce()
  })

  it("does not rewrite the viewport the URL already holds", async () => {
    // A same-location navigation runs as a router reload with a view
    // transition whose overlay swallows the next map gesture.
    urlState.params = { z: 17, lat: 55.7144, lng: 37.81478, p: 0, b: 0 }
    const { rerender } = renderFeature()
    await whenMapMounted()
    vi.useFakeTimers()
    const onMoveEnd = mapProps.current!.onMapMoveEnd as (state: {
      zoom: number
      latitude: number
      longitude: number
      pitch: number
      bearing: number
    }) => void

    act(() => {
      onMoveEnd({ zoom: 17, latitude: 55.7144, longitude: 37.81478, pitch: 0, bearing: 0 })
    })
    act(() => vi.advanceTimersByTime(500))
    expect(urlState.setParams).not.toHaveBeenCalled()

    act(() => {
      onMoveEnd({ zoom: 18.6, latitude: 55.7144, longitude: 37.81478, pitch: 0, bearing: 0 })
    })
    act(() => vi.advanceTimersByTime(500))
    expect(urlState.setParams).toHaveBeenCalledOnce()
    expect(urlState.setParams).toHaveBeenCalledWith({
      z: 18.6,
      lat: 55.7144,
      lng: 37.81478,
      p: 0,
      b: 0,
    })

    // Once the URL holds the written viewport, the same report is a no-op too.
    urlState.params = { z: 18.6, lat: 55.7144, lng: 37.81478, p: 0, b: 0 }
    rerender(
      <Suspense fallback={null}>
        <MapFeature />
      </Suspense>
    )
    act(() => {
      onMoveEnd({ zoom: 18.6, latitude: 55.7144, longitude: 37.81478, pitch: 0, bearing: 0 })
    })
    act(() => vi.advanceTimersByTime(500))
    expect(urlState.setParams).toHaveBeenCalledOnce()
  })

  it("latches the initial viewport from URL params and forwards it to MapLibre", async () => {
    urlState.params = { z: 16.5, lat: 55.714, lng: 37.818, p: 45, b: 120 }
    renderFeature()
    await whenMapMounted()
    expect(mapProps.current!.urlInitialViewport).toEqual({
      zoom: 16.5,
      latitude: 55.714,
      longitude: 37.818,
      pitch: 45,
      bearing: 120,
    })
  })

  it("forwards nextLesson building as the highlighted building (branch 260)", async () => {
    scheduleData.nextLesson = { room: "ПА-201", subject: "Physics" }
    scheduleData.timeLeftShort = "10m"
    scheduleData.isOwnGroupSelected = true
    renderFeature()
    await whenMapMounted()
    expect(mapProps.current!.highlightedBuilding).toBe("ПА")
  })

  it("forwards null highlighted building when there is no next lesson", async () => {
    scheduleData.nextLesson = null
    scheduleData.timeLeftShort = ""
    renderFeature()
    await whenMapMounted()
    expect(mapProps.current!.highlightedBuilding).toBeNull()
  })

  it("threads weather condition into data-weather + MapLibre prop (branches 213, 266)", async () => {
    weather.value = { condition: "rain" }
    const { container } = renderFeature()
    await whenMapMounted()
    expect(container.querySelector(".map-theme")).toHaveAttribute("data-weather", "rain")
    expect(mapProps.current!.weatherCondition).toBe("rain")
  })
})

describe("MapFeature — keyboard shortcut callbacks", () => {
  it("onSelectBuilding shortcut opens the sidebar", async () => {
    renderFeature()
    await whenMapMounted()
    expect(ksOptions.current).not.toBeNull()
    act(() => ksOptions.current!.onSelectBuilding("ГУК"))
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
  })

  it("onToggleShortcuts opens then closes the shortcuts overlay", async () => {
    renderFeature()
    await whenMapMounted()
    // Initially closed.
    expect(screen.queryByText("shortcuts.close")).not.toBeInTheDocument()
    act(() => ksOptions.current!.onToggleShortcuts())
    expect(screen.getByText("shortcuts.close")).toBeInTheDocument()
    act(() => fireEvent.click(screen.getByRole("button", { name: "sidebar.close" })))
    expect(screen.queryByText("shortcuts.close")).not.toBeInTheDocument()
  })

  it("onFocusSearch focuses the search input without throwing", async () => {
    renderFeature()
    await whenMapMounted()
    act(() => ksOptions.current!.onFocusSearch())
    expect(screen.getByTestId("search-input")).toHaveFocus()
  })

  it("ignores fullscreen shortcut after the map container is gone", async () => {
    renderFeature()
    await whenMapMounted()
    document.querySelector("[data-map-fullscreen-root]")?.remove()
    expect(() => act(() => ksOptions.current!.onToggleFullscreen())).not.toThrow()
  })

  it("onToggleFullscreen requests fullscreen when none is active (branch 185 true)", async () => {
    const reqSpy = vi.fn(() => Promise.resolve())
    Element.prototype.requestFullscreen =
      reqSpy as unknown as typeof Element.prototype.requestFullscreen
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => null,
    })
    renderFeature()
    await whenMapMounted()
    act(() => ksOptions.current!.onToggleFullscreen())
    expect(reqSpy).toHaveBeenCalled()
  })

  it("onToggleFullscreen exits fullscreen when one is active (branch 187 else)", async () => {
    const exitSpy = vi.fn(() => Promise.resolve())
    document.exitFullscreen = exitSpy as unknown as typeof document.exitFullscreen
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => document.body,
    })
    renderFeature()
    await whenMapMounted()
    act(() => ksOptions.current!.onToggleFullscreen())
    expect(exitSpy).toHaveBeenCalled()
  })
})

describe("MapFeature — Escape key + locale fallback", () => {
  it("closes the sidebar when Escape is pressed with a building selected (173-176)", async () => {
    renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()

    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()
  })

  it("dismisses real search suggestions without closing the selected building", async () => {
    searchProps.renderActual = true
    renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))

    const search = screen.getByRole("combobox", { name: "search.ariaLabel" })
    fireEvent.change(search, { target: { value: "ГУК" } })
    expect(screen.getByRole("listbox")).toBeInTheDocument()

    fireEvent.keyDown(search, { key: "Escape" })

    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
  })

  it("uses the next unhandled Escape to close the selected building", async () => {
    searchProps.renderActual = true
    renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))
    const search = screen.getByRole("combobox", { name: "search.ariaLabel" })
    search.focus()
    expect(search).toHaveFocus()
    fireEvent.change(search, { target: { value: "ГУК" } })
    fireEvent.keyDown(search, { key: "Escape" })
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
    fireEvent.keyDown(search, { key: "Escape" })
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()
  })

  it("dismisses weather without also clearing the selected building", async () => {
    weather.value = Object.assign(
      { condition: "clear" },
      {
        isDay: true,
        temperature: 20,
        feelsLike: 19,
        windSpeed: 1,
        humidity: 40,
        uvIndex: 2,
        hourlyForecast: [],
      }
    )
    renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))
    fireEvent.click(screen.getByRole("button", { name: "weather.ariaLabel" }))
    const panel = screen.getByRole("dialog", { name: "weather.detailsTitle" })
    const close = within(panel).getByRole("button", { name: "common:buttons.close" })
    close.focus()
    expect(close).toHaveFocus()
    fireEvent.keyDown(close, { key: "Escape" })
    expect(screen.queryByRole("dialog", { name: "weather.detailsTitle" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
  })

  it("dismisses search, weather, and selected building one Escape at a time", async () => {
    searchProps.renderActual = true
    weather.value = Object.assign(
      { condition: "clear" },
      {
        isDay: true,
        temperature: 20,
        feelsLike: 19,
        windSpeed: 1,
        humidity: 40,
        uvIndex: 2,
        hourlyForecast: [],
      }
    )
    renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))
    fireEvent.click(screen.getByRole("button", { name: "weather.ariaLabel" }))
    const search = screen.getByRole("combobox", { name: "search.ariaLabel" })
    search.focus()
    expect(search).toHaveFocus()
    fireEvent.change(search, { target: { value: "ГУК" } })
    expect(screen.getByRole("listbox")).toBeInTheDocument()
    fireEvent.keyDown(search, { key: "Escape" })
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "weather.detailsTitle" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
    fireEvent.keyDown(search, { key: "Escape" })
    expect(screen.queryByRole("dialog", { name: "weather.detailsTitle" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
    fireEvent.keyDown(search, { key: "Escape" })
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()
  })

  it("does not dismiss weather or the building while the shortcut dialog handles Escape", async () => {
    weather.value = Object.assign(
      { condition: "clear" },
      {
        isDay: true,
        temperature: 20,
        feelsLike: 19,
        windSpeed: 1,
        humidity: 40,
        uvIndex: 2,
        hourlyForecast: [],
      }
    )
    renderFeature()
    await whenMapMounted()
    act(() => getSelectBuilding()("ГУК"))
    fireEvent.click(screen.getByRole("button", { name: "weather.ariaLabel" }))
    act(() => ksOptions.current!.onToggleShortcuts())
    const help = screen.getByRole("dialog", { name: "shortcuts.title" })
    const close = within(help).getByRole("button", { name: "sidebar.close" })
    close.focus()
    expect(close).toHaveFocus()
    fireEvent.keyDown(close, { key: "Escape" })
    expect(screen.queryByRole("dialog", { name: "shortcuts.title" })).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "weather.detailsTitle" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
  })

  it("does nothing on Escape when no building is selected (guard false side)", async () => {
    renderFeature()
    await whenMapMounted()
    expect(() =>
      act(() => {
        fireEvent.keyDown(window, { key: "Escape" })
      })
    ).not.toThrow()
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()
  })

  it("falls back to i18n.language when resolvedLanguage is undefined (branch 80)", async () => {
    i18nMock.resolvedLanguage = undefined
    i18nMock.language = "ru"
    const { container } = renderFeature()
    await whenMapMounted()
    // Still renders the themed root — getCampusBuildings(language) succeeds.
    expect(container.querySelector(".map-theme")).not.toBeNull()
  })
})

describe("MapFeature — fullscreen overlay isolation", () => {
  let originalFullscreenDescriptor: PropertyDescriptor | undefined

  function setFullscreenElement(element: Element | null) {
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => element,
    })
  }

  function dispatchFullscreenChange(element: Element | null) {
    setFullscreenElement(element)
    document.dispatchEvent(new Event("fullscreenchange"))
  }

  beforeEach(() => {
    originalFullscreenDescriptor = Object.getOwnPropertyDescriptor(document, "fullscreenElement")
    setFullscreenElement(null)
  })

  afterEach(() => {
    if (originalFullscreenDescriptor) {
      Object.defineProperty(document, "fullscreenElement", originalFullscreenDescriptor)
    } else {
      Reflect.deleteProperty(document, "fullscreenElement")
    }
  })

  it("hides an open sidebar and closes shortcuts overlay when entering fullscreen, then restores the sidebar on exit", async () => {
    renderFeature()
    await whenMapMounted()

    act(() => getSelectBuilding()("ГУК"))
    act(() => ksOptions.current!.onToggleShortcuts())
    expect(screen.getByRole("radiogroup", { name: "floorPlan.selectFloor" })).toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "shortcuts.title" })).toBeInTheDocument()

    const viewport = document.querySelector("[data-map-fullscreen-root]")!
    act(() => dispatchFullscreenChange(viewport))

    expect(mapProps.current?.selectedBuilding).toBe("ГУК")
    expect(
      screen.queryByRole("radiogroup", { name: "floorPlan.selectFloor" })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()
    expect(screen.queryByRole("dialog", { name: "shortcuts.title" })).not.toBeInTheDocument()

    act(() => dispatchFullscreenChange(null))

    expect(mapProps.current?.selectedBuilding).toBe("ГУК")
    expect(screen.getByRole("radiogroup", { name: "floorPlan.selectFloor" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
    expect(sidebarProps.current?.building?.letter).toBe("ГУК")
    expect(screen.queryByRole("dialog", { name: "shortcuts.title" })).not.toBeInTheDocument()
  })

  it("tracks building selection while blocking shortcuts overlay and search focus during fullscreen, then opens the sidebar on exit", async () => {
    renderFeature()
    await whenMapMounted()

    const viewport = document.querySelector<HTMLElement>("[data-map-fullscreen-root]")!
    viewport.focus()
    act(() => dispatchFullscreenChange(viewport))

    act(() => ksOptions.current!.onSelectBuilding("ГУК"))
    act(() => ksOptions.current!.onToggleShortcuts())
    act(() => ksOptions.current!.onFocusSearch())

    expect(mapProps.current?.selectedBuilding).toBe("ГУК")
    expect(
      screen.queryByRole("radiogroup", { name: "floorPlan.selectFloor" })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()
    expect(screen.queryByRole("dialog", { name: "shortcuts.title" })).not.toBeInTheDocument()
    expect(screen.getByTestId("search-input")).not.toHaveFocus()

    act(() => dispatchFullscreenChange(null))

    expect(mapProps.current?.selectedBuilding).toBe("ГУК")
    expect(screen.getByRole("radiogroup", { name: "floorPlan.selectFloor" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
    expect(sidebarProps.current?.building?.letter).toBe("ГУК")
    expect(screen.queryByRole("dialog", { name: "shortcuts.title" })).not.toBeInTheDocument()
  })

  it.each(["none", "document body"] as const)(
    "keeps normal overlay and search behavior when fullscreen element is %s",
    async (target) => {
      renderFeature()
      await whenMapMounted()

      act(() => ksOptions.current!.onSelectBuilding("ГУК"))
      act(() => ksOptions.current!.onToggleShortcuts())
      act(() => dispatchFullscreenChange(target === "none" ? null : document.body))

      expect(screen.getByRole("radiogroup", { name: "floorPlan.selectFloor" })).toBeInTheDocument()
      expect(screen.getByRole("dialog", { name: "shortcuts.title" })).toBeInTheDocument()

      act(() => ksOptions.current!.onToggleShortcuts())
      expect(screen.queryByRole("dialog", { name: "shortcuts.title" })).not.toBeInTheDocument()

      act(() => ksOptions.current!.onFocusSearch())
      expect(screen.getByTestId("search-input")).toHaveFocus()
    }
  )

  it("restores normal overlay and search shortcut behavior after exiting fullscreen", async () => {
    renderFeature()
    await whenMapMounted()

    const viewport = document.querySelector("[data-map-fullscreen-root]")!
    act(() => dispatchFullscreenChange(viewport))
    expect(() => act(() => dispatchFullscreenChange(null))).not.toThrow()

    act(() => ksOptions.current!.onFocusSearch())
    expect(screen.getByTestId("search-input")).toHaveFocus()

    act(() => ksOptions.current!.onSelectBuilding("ГУК"))
    expect(screen.getByRole("radiogroup", { name: "floorPlan.selectFloor" })).toBeInTheDocument()

    act(() => ksOptions.current!.onToggleShortcuts())
    expect(screen.getByRole("dialog", { name: "shortcuts.title" })).toBeInTheDocument()
  })

  it("tracks room navigation from search during fullscreen and opens the sidebar on exit", async () => {
    renderFeature()
    await whenMapMounted()

    const viewport = document.querySelector("[data-map-fullscreen-root]")!
    act(() => dispatchFullscreenChange(viewport))

    act(() => fireEvent.click(screen.getByTestId("search-room")))

    expect(mapProps.current?.selectedBuilding).toBe("ГУК")
    expect(
      screen.queryByRole("radiogroup", { name: "floorPlan.selectFloor" })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()

    act(() => dispatchFullscreenChange(null))

    expect(mapProps.current?.selectedBuilding).toBe("ГУК")
    const floorGroup = screen.getByRole("radiogroup", { name: "floorPlan.selectFloor" })
    expect(within(floorGroup).getByRole("radio", { name: "2" })).toHaveAttribute(
      "aria-checked",
      "true"
    )
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
    expect(sidebarProps.current?.building?.letter).toBe("ГУК")
    expect(sidebarProps.current?.selectedFloor).toBe(2)
    expect(sidebarProps.current?.selectedRoom).toBe("ГУК-201")
  })

  it("tracks building place navigation during fullscreen and opens the sidebar on exit", async () => {
    const { rerender } = renderFeature()
    await whenMapMounted()

    const viewport = document.querySelector("[data-map-fullscreen-root]")!
    act(() => dispatchFullscreenChange(viewport))

    urlState.params = { place: "ГУК" }
    rerender(
      <Suspense fallback={null}>
        <MapFeature />
      </Suspense>
    )

    expect(urlState.setParams).toHaveBeenCalledWith({ place: undefined })
    expect(mapProps.current?.selectedBuilding).toBe("ГУК")
    expect(
      screen.queryByRole("radiogroup", { name: "floorPlan.selectFloor" })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "sidebar.close" })).not.toBeInTheDocument()

    act(() => dispatchFullscreenChange(null))

    expect(mapProps.current?.selectedBuilding).toBe("ГУК")
    expect(screen.getByRole("radiogroup", { name: "floorPlan.selectFloor" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "sidebar.close" })).toBeInTheDocument()
    expect(sidebarProps.current?.building?.letter).toBe("ГУК")
  })
})
