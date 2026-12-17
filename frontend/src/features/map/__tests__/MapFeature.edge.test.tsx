import { Writable } from "node:stream"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { Suspense } from "react"
import { renderToPipeableStream } from "react-dom/server"
import { getI18n, I18nextProvider, setI18n } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BuildingId } from "@/data/campusBuildings"
import enCommon from "@/i18n/locales/en/common.json"
import enMap from "@/i18n/locales/en/map.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import ruMap from "@/i18n/locales/ru/map.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

interface MockMapLibreProps {
  isDark?: boolean
  selectedBuilding: BuildingId | null
  onSelectBuilding: (letter: BuildingId) => void
  onDeselectBuilding: () => void
}

function MockMapLibreMap({ isDark, onSelectBuilding, onDeselectBuilding }: MockMapLibreProps) {
  const themeState = isDark === false ? "light" : isDark === true ? "dark" : "unset"
  return (
    <div data-map-theme={themeState}>
      <button type="button" onClick={() => onSelectBuilding("ГУК")}>
        Select GUK
      </button>
      <button type="button" onClick={() => onSelectBuilding("ПА")}>
        Select PA
      </button>
      <button type="button" onClick={onDeselectBuilding}>
        Deselect building
      </button>
    </div>
  )
}

vi.mock("@/features/map/loadMapLibre", () => ({
  loadMapLibre: () => Promise.resolve({ default: MockMapLibreMap }),
}))

vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: {}, setParam: vi.fn(), setParams: vi.fn() }),
}))

vi.mock("@/hooks/useTimeOfDay", () => ({ useTimeOfDay: () => "afternoon" }))
vi.mock("@/hooks/useSeason", () => ({ useSeason: () => "spring" }))
vi.mock("@/hooks/useNextLesson", () => ({ useNextLesson: () => null }))
vi.mock("@/hooks/useScheduleData", () => ({
  useScheduleData: () => ({ todayLessons: [], isOwnGroupSelected: false }),
}))
vi.mock("@/hooks/useMapEvents", () => ({
  useMapEvents: () => ({
    events: [],
    hasMoreEvents: false,
    isLoadingMoreEvents: false,
    loadMoreEvents: vi.fn(),
  }),
}))
vi.mock("@/hooks/useMapWeather", () => ({ useMapWeather: () => ({ data: undefined }) }))
vi.mock("@/hooks/useMapKeyboardShortcuts", () => ({
  useMapKeyboardShortcuts: () => undefined,
}))
vi.mock("@/contexts/AppShellContext", () => ({
  useAppShell: () => ({
    setOverlayState: vi.fn(),
    scrollToTop: vi.fn(),
    markScrollSnapshot: vi.fn(),
    restoreScrollIfNeeded: vi.fn(),
  }),
}))

vi.mock("@/components/map/MapHeader", () => ({ MapHeader: () => null }))
vi.mock("@/components/map/MapWeatherBadge", () => ({ MapWeatherBadge: () => null }))
vi.mock("@/components/map/MapCategoryFilter", () => ({ MapCategoryFilter: () => null }))
vi.mock("@/components/map/MapShortcutsOverlay", () => ({ MapShortcutsOverlay: () => null }))
vi.mock("@/components/motion/FadeSection", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

import { MapFeature } from "@/features/map/MapFeature"

const mapI18nResources = {
  en: {
    map: enMap,
    common: enCommon,
  },
  ru: {
    map: ruMap,
    common: ruCommon,
  },
}

function stubMatchMedia({ viewportWidth = 1024 }: { viewportWidth?: number } = {}) {
  const listsByQuery = new Map<string, MediaQueryList>()

  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string): MediaQueryList => {
      const existing = listsByQuery.get(query)
      if (existing) return existing

      const maxWidthMatch = /\(max-width:\s*(\d+)px\)/u.exec(query)
      const matches = maxWidthMatch ? viewportWidth <= Number(maxWidthMatch[1]) : false

      const mql: MediaQueryList = {
        matches,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: () => true,
      }
      listsByQuery.set(query, mql)
      return mql
    },
  })
}

const originalMatchMedia = window.matchMedia

async function renderMap(i18n = createLazyI18n(mapI18nResources, { language: "en" })) {
  const view = render(
    <I18nextProvider i18n={i18n}>
      <Suspense fallback={null}>
        <MapFeature />
      </Suspense>
    </I18nextProvider>
  )
  await screen.findByRole("button", { name: "Select GUK" })
  return { ...view, i18n }
}

function renderToStreamedHtml(element: ReactNode): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = []
    const writable = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk))
        callback()
      },
    })
    writable.on("finish", () => resolve(chunks.join("")))
    writable.on("error", reject)

    const { pipe } = renderToPipeableStream(element, {
      onAllReady() {
        pipe(writable)
      },
      onShellError: reject,
      onError: reject,
    })
  })
}

beforeEach(() => {
  document.documentElement.removeAttribute("class")
  stubMatchMedia({ viewportWidth: 1024 })
})

afterEach(() => {
  document.documentElement.removeAttribute("class")
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: originalMatchMedia,
  })
  vi.restoreAllMocks()
})

describe("MapFeature edge behaviors", () => {
  it("loads the map namespace lazily and marks the map viewport programmatically focusable only", async () => {
    await renderMap()

    const region = screen.getByRole("region", { name: enMap.campusMap.ariaLabel })
    expect(region).toHaveAttribute("tabindex", "-1")
  })

  it("tracks dark-mode class changes on the document root", async () => {
    stubMatchMedia({ viewportWidth: 1024 })

    const { container } = await renderMap()

    expect(container.querySelector('[data-map-theme="light"]')).not.toBeNull()

    act(() => {
      document.documentElement.setAttribute("class", "dark")
    })

    await waitFor(() => {
      expect(container.querySelector('[data-map-theme="dark"]')).not.toBeNull()
    })

    act(() => {
      document.documentElement.removeAttribute("class")
    })

    await waitFor(() => {
      expect(container.querySelector('[data-map-theme="light"]')).not.toBeNull()
    })
  })

  it("uses false as the deterministic dark-mode server snapshot during async SSR", async () => {
    document.documentElement.setAttribute("class", "dark")
    const previousI18n = getI18n()
    const i18n = createLazyI18n(mapI18nResources, { language: "en" })
    setI18n(i18n)

    try {
      const html = await renderToStreamedHtml(<MapFeature />)
      expect(html).toContain('data-map-theme="light"')
    } finally {
      setI18n(previousI18n)
    }
  })

  it("opens the building sidebar as a mobile dialog at narrow viewports below the content breakpoint", async () => {
    stubMatchMedia({ viewportWidth: 800 })
    const narrowView = await renderMap()

    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    narrowView.unmount()

    stubMatchMedia({ viewportWidth: 1024 })
    await renderMap()
    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.getByRole("heading", { name: enMap.buildings["ГУК"].name })).toBeInTheDocument()
  })

  it("falls back to i18n.language for building metadata when resolvedLanguage is undefined", async () => {
    const i18n = createLazyI18n(mapI18nResources, { language: "ru", ns: ["map"] })
    Object.defineProperty(i18n, "resolvedLanguage", {
      get: () => undefined,
      configurable: true,
    })

    await renderMap(i18n)
    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))

    expect(screen.getByRole("heading", { name: ruMap.buildings["ГУК"].name })).toBeInTheDocument()
  })

  it("recomputes localized building metadata when the active i18n language changes", async () => {
    const { i18n } = await renderMap(createLazyI18n(mapI18nResources, { language: "en" }))
    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))

    expect(screen.getByRole("heading", { name: enMap.buildings["ГУК"].name })).toBeInTheDocument()

    await act(async () => {
      await i18n.changeLanguage("ru")
    })

    expect(screen.getByRole("heading", { name: ruMap.buildings["ГУК"].name })).toBeInTheDocument()
  })

  it("shows room details when a room is selected and clears room selection across floor switches", async () => {
    await renderMap()

    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    expect(screen.queryByText(enMap.roomTypes.lecture)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: /ГУК-101/u }))
    expect(screen.getByText(enMap.roomTypes.lecture)).toBeInTheDocument()

    const floorGroup = screen.getByRole("radiogroup", { name: enMap.floorPlan.selectFloor })
    fireEvent.click(within(floorGroup).getByRole("radio", { name: "2" }))
    expect(within(floorGroup).getByRole("radio", { name: "2" })).toHaveAttribute(
      "aria-checked",
      "true"
    )

    // Returning to floor 1 must not resurrect the previously selected room.
    fireEvent.click(within(floorGroup).getByRole("radio", { name: "1" }))
    expect(screen.queryByText(enMap.roomTypes.lecture)).not.toBeInTheDocument()
  })

  it("resets floor to 1 and clears any selected room when selecting a building", async () => {
    await renderMap()

    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    fireEvent.click(screen.getByRole("button", { name: /ГУК-101/u }))
    expect(screen.getByText(enMap.roomTypes.lecture)).toBeInTheDocument()

    // Re-selecting the same building clears the selected room detail.
    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    expect(screen.queryByText(enMap.roomTypes.lecture)).not.toBeInTheDocument()

    // Switching to another building from floor 2 resets floor back to 1.
    const floorGroup = screen.getByRole("radiogroup", { name: enMap.floorPlan.selectFloor })
    fireEvent.click(within(floorGroup).getByRole("radio", { name: "2" }))
    expect(within(floorGroup).getByRole("radio", { name: "2" })).toHaveAttribute(
      "aria-checked",
      "true"
    )

    fireEvent.click(screen.getByRole("button", { name: "Select PA" }))
    const paFloorGroup = screen.getByRole("radiogroup", { name: enMap.floorPlan.selectFloor })
    expect(within(paFloorGroup).getByRole("radio", { name: "1" })).toHaveAttribute(
      "aria-checked",
      "true"
    )
    expect(screen.getByRole("button", { name: /ПА-101/u })).toBeInTheDocument()
  })

  it("navigates directly to the target floor and selected room from the search bar", async () => {
    await renderMap()

    const searchInput = screen.getByRole("combobox", { name: enMap.search.ariaLabel })
    fireEvent.change(searchInput, { target: { value: "ГУК-201" } })

    const roomOption = screen.getByRole("option", { name: /ГУК-201/u })
    fireEvent.mouseDown(roomOption)
    fireEvent.click(roomOption)

    const floorGroup = screen.getByRole("radiogroup", { name: enMap.floorPlan.selectFloor })
    expect(within(floorGroup).getByRole("radio", { name: "2" })).toHaveAttribute(
      "aria-checked",
      "true"
    )
    expect(screen.getByText(enMap.roomTypes.lecture)).toBeInTheDocument()
    expect(screen.getByText("120")).toBeInTheDocument()
  })

  it("ignores non-Escape key presses while the sidebar is open and handles Escape cleanly after unmount", async () => {
    const { unmount } = await renderMap()
    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    expect(screen.getByRole("button", { name: enMap.sidebar.close })).toBeInTheDocument()

    fireEvent.keyDown(window, { key: "Enter" })
    expect(screen.getByRole("button", { name: enMap.sidebar.close })).toBeInTheDocument()

    fireEvent.keyDown(window, { key: "Escape" })
    expect(screen.queryByRole("button", { name: enMap.sidebar.close })).not.toBeInTheDocument()

    unmount()
    expect(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    }).not.toThrow()
  })
})
