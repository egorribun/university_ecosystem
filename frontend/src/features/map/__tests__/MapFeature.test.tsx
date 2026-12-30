import { act, fireEvent, render, screen } from "@testing-library/react"
import type { ComponentType } from "react"
import { Suspense } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", resolvedLanguage: "en", changeLanguage: () => Promise.resolve() },
  }),
  // WidgetErrorBoundary's barrel transitively imports ErrorBoundary,
  // which wraps with withTranslation() at module-eval time.
  withTranslation: () => (Component: ComponentType) => Component,
  Trans: ({ children }: { children?: React.ReactNode }) => children,
}))

const mq = vi.hoisted(() => ({ value: false }))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => mq.value }))

const capturedMapProps = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
/* Sidestep the entire maplibre stack — the lazy child captures props and renders null. */
vi.mock("@/components/map/MapLibreMap", () => ({
  MapLibreMapComponent: (props: Record<string, unknown>) => {
    capturedMapProps.current = props
    return null
  },
}))

/* MapFeature's lazy loader also imports MapLibre's worker asset. Mock the
   loader at this unit-test boundary so shell renders never depend on the
   browser-only worker/CSS graph (including isolated Stryker sandboxes). */
vi.mock("@/features/map/loadMapLibre", () => ({
  loadMapLibre: () =>
    import("@/components/map/MapLibreMap").then((m) => ({ default: m.MapLibreMapComponent })),
}))

/* Module-mock every data/router hook MapFeature reaches. */
vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: {}, setParam: vi.fn(), setParams: vi.fn() }),
}))
vi.mock("@/hooks/useTimeOfDay", () => ({ useTimeOfDay: () => "afternoon" }))
vi.mock("@/hooks/useSeason", () => ({ useSeason: () => "spring" }))
vi.mock("@/hooks/useNextLesson", () => ({ deriveNextLessonInfo: () => null }))
vi.mock("@/hooks/useScheduleData", () => ({
  useScheduleData: () => ({
    nextLesson: null,
    timeLeftShort: "",
    todayLessons: [],
    isOwnGroupSelected: false,
  }),
}))
const mapEventsState = vi.hoisted(() => ({
  events: [] as unknown[],
  hasMoreEvents: false,
  isLoadingMoreEvents: false,
  isError: false,
  isFetchNextPageError: false,
  loadMoreEvents: vi.fn(),
  refetch: vi.fn(),
}))
vi.mock("@/hooks/useMapEvents", () => ({ useMapEvents: () => mapEventsState }))
vi.mock("@/hooks/useMapWeather", () => ({
  useMapWeather: () => ({ data: undefined, isLoading: false }),
}))
vi.mock("@/hooks/useMapKeyboardShortcuts", () => ({ useMapKeyboardShortcuts: () => undefined }))

import { MapFeature } from "@/features/map/MapFeature"

async function renderFeature() {
  let result: ReturnType<typeof render> | undefined
  await act(async () => {
    result = render(
      <Suspense fallback={null}>
        <MapFeature />
      </Suspense>
    )
    await Promise.resolve()
  })
  if (!result) throw new Error("Map feature failed to render")
  return result
}

describe("MapFeature", () => {
  afterEach(() => {
    mq.value = false
    capturedMapProps.current = {}
    mapEventsState.events = []
    mapEventsState.hasMoreEvents = false
    mapEventsState.isLoadingMoreEvents = false
    mapEventsState.isError = false
    mapEventsState.isFetchNextPageError = false
    mapEventsState.loadMoreEvents = vi.fn()
    mapEventsState.refetch = vi.fn()
  })

  it("renders the feature shell with header, search bar, and category filter (wide)", async () => {
    const { container } = await renderFeature()
    // Page title + badge from MapHeader
    expect(screen.getByRole("heading", { name: /page\.title/ })).toBeInTheDocument()
    // Search combobox from MapSearchBar
    expect(screen.getByRole("combobox", { name: "search.ariaLabel" })).toBeInTheDocument()
    // Category radiogroup from MapCategoryFilter
    expect(screen.getByRole("radiogroup", { name: "categories.filterLabel" })).toBeInTheDocument()
    // Themed root with data attributes from useTimeOfDay / useSeason
    const root = container.querySelector(".map-theme")
    expect(root).not.toBeNull()
    expect(root).toHaveAttribute("data-time-period", "afternoon")
    expect(root).toHaveAttribute("data-season", "spring")
  })

  it("does not render the building sidebar when no building is selected", async () => {
    await renderFeature()
    // Sidebar only mounts when currentBuilding is truthy (none selected on mount)
    expect(screen.queryByText("sidebar.close")).not.toBeInTheDocument()
  })

  it("renders the all-categories filter with the 'all' radio active by default", async () => {
    await renderFeature()
    const radios = screen.getAllByRole("radio")
    expect(radios.length).toBeGreaterThan(0)
    const allRadio = radios[0]!
    expect(allRadio).toHaveAttribute("aria-checked", "true")
  })

  it("renders the narrow-viewport branch (useMediaQuery true)", async () => {
    mq.value = true
    const { container } = await renderFeature()
    expect(screen.getByRole("heading", { name: /page\.title/ })).toBeInTheDocument()
    expect(container.querySelector(".map-theme")).not.toBeNull()
  })

  it("shows a load error alert and retries loading events", async () => {
    mapEventsState.isError = true
    mapEventsState.isFetchNextPageError = false
    await renderFeature()

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("events.loadError")
    fireEvent.click(screen.getByRole("button", { name: "events.retry" }))
    expect(mapEventsState.refetch).toHaveBeenCalledOnce()
  })

  it("shows a load more error alert and retries loading the next page", async () => {
    mapEventsState.isError = true
    mapEventsState.isFetchNextPageError = true
    mapEventsState.hasMoreEvents = true
    await renderFeature()

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("events.loadMoreError")
    expect(
      screen.queryByRole("button", { name: "common:buttons.loadMore" })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "events.retry" }))
    expect(mapEventsState.loadMoreEvents).toHaveBeenCalledOnce()
  })

  it("shows a load more error alert even when isError is false", async () => {
    mapEventsState.isError = false
    mapEventsState.isFetchNextPageError = true
    mapEventsState.hasMoreEvents = true
    await renderFeature()

    expect(screen.getByRole("alert")).toHaveTextContent("events.loadMoreError")
    expect(
      screen.queryByRole("button", { name: "common:buttons.loadMore" })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "events.retry" }))
    expect(mapEventsState.loadMoreEvents).toHaveBeenCalledOnce()
  })

  it("passes suppressBuildingPopup when narrow and not fullscreen", async () => {
    mq.value = false
    const { unmount } = await renderFeature()
    expect(capturedMapProps.current.suppressBuildingPopup).toBe(false)
    unmount()

    mq.value = true
    await renderFeature()
    expect(capturedMapProps.current.suppressBuildingPopup).toBe(true)
  })
})
