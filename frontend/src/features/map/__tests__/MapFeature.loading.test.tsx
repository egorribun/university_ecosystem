import { act, render, screen, waitFor } from "@testing-library/react"
import { Suspense, type ComponentType } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", resolvedLanguage: "en", changeLanguage: () => Promise.resolve() },
  }),
  withTranslation: () => (Component: ComponentType) => Component,
  Trans: ({ children }: { children?: React.ReactNode }) => children,
}))

vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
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
vi.mock("@/hooks/useMapEvents", () => ({ useMapEvents: () => ({ events: [], isLoading: false }) }))
vi.mock("@/hooks/useMapWeather", () => ({ useMapWeather: () => ({ data: undefined }) }))
vi.mock("@/hooks/useMapKeyboardShortcuts", () => ({ useMapKeyboardShortcuts: () => undefined }))

vi.mock("@/components/map/MapHeader", () => ({ MapHeader: () => null }))
vi.mock("@/components/map/MapWeatherBadge", () => ({ MapWeatherBadge: () => null }))
vi.mock("@/components/map/MapCategoryFilter", () => ({ MapCategoryFilter: () => null }))
vi.mock("@/components/map/MapSearchBar", () => ({ MapSearchBar: () => null }))
vi.mock("@/components/map/MapShortcutsOverlay", () => ({ MapShortcutsOverlay: () => null }))
vi.mock("@/components/error", () => ({
  WidgetErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock("@/components/motion/FadeSection", () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}))

type MapModule = { default: ComponentType }
const LoadedMap = () => <div data-testid="map-component" />
const mapLoader = vi.hoisted(() => vi.fn<() => Promise<{ default: ComponentType }>>())
vi.mock("@/features/map/loadMapLibre", () => ({ loadMapLibre: mapLoader }))

import { MapFeature } from "@/features/map/MapFeature"

function renderFeature() {
  return render(
    <Suspense fallback={null}>
      <MapFeature />
    </Suspense>
  )
}

describe("MapFeature MapLibre loading", () => {
  beforeEach(() => {
    mapLoader.mockReset()
    mapLoader.mockResolvedValue({ default: LoadedMap })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("loads MapLibre as soon as the page renders, without any interaction", async () => {
    renderFeature()

    expect(mapLoader).toHaveBeenCalledTimes(1)
    expect(await screen.findByTestId("map-component")).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("shows an accessible loading state only while the lazy chunk loads", async () => {
    let resolveLoad: (module: MapModule) => void = () => undefined
    mapLoader.mockReturnValue(
      new Promise<MapModule>((resolve) => {
        resolveLoad = resolve
      })
    )
    renderFeature()

    const region = screen.getByRole("region", { name: "campusMap.ariaLabel" })
    const status = screen.getByRole("status")
    expect(region).toContainElement(status)
    expect(status).toHaveAttribute("aria-busy", "true")
    expect(status).toHaveTextContent("campusMap.loading")
    // The loading state fills the map viewport, so the map replaces it in place.
    expect(status).toHaveClass("absolute", "inset-0", "min-h-[inherit]")
    // The bordered viewport's min-height sizes its content box, so the absolute loading
    // state and the in-flow map that inherits the min-height share one outer height.
    expect(region).toHaveClass("box-content", "border")
    expect(status.firstElementChild).toHaveClass("animate-pulse", "motion-reduce:animate-none")
    expect(screen.queryByRole("button")).not.toBeInTheDocument()

    await act(async () => {
      resolveLoad({ default: LoadedMap })
    })

    expect(screen.getByTestId("map-component")).toBeInTheDocument()
    expect(screen.queryByTestId("map-loading-placeholder")).not.toBeInTheDocument()
  })

  it("keeps one load for the page while it rerenders", async () => {
    const { rerender } = renderFeature()
    expect(await screen.findByTestId("map-component")).toBeInTheDocument()

    rerender(
      <Suspense fallback={null}>
        <MapFeature />
      </Suspense>
    )

    expect(mapLoader).toHaveBeenCalledTimes(1)
  })

  it("does not move focus when the map finishes loading", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus")
    renderFeature()

    expect(await screen.findByTestId("map-component")).toBeInTheDocument()
    await waitFor(() => expect(mapLoader).toHaveBeenCalledTimes(1))
    expect(focus).not.toHaveBeenCalled()
    expect(screen.getByRole("region", { name: "campusMap.ariaLabel" })).not.toHaveFocus()
  })

  it("shows the shared focus ring on the map region for keyboard focus only", async () => {
    renderFeature()

    expect(await screen.findByTestId("map-component")).toBeInTheDocument()
    expect(screen.getByRole("region", { name: "campusMap.ariaLabel" })).toHaveClass(
      "focus-visible:outline-none",
      "focus-visible:ring-2",
      "focus-visible:ring-brand"
    )
  })

  it("fills the screen edge to edge in fullscreen, without the card's corners and border", async () => {
    renderFeature()

    expect(await screen.findByTestId("map-component")).toBeInTheDocument()
    const region = screen.getByRole("region", { name: "campusMap.ariaLabel" })
    expect(region).toHaveAttribute("data-map-fullscreen-root")
    expect(region).toHaveClass("[&:fullscreen]:rounded-none", "[&:fullscreen]:border-0")
  })
})
