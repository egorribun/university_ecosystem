import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ComponentType } from "react"
import { Suspense } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", resolvedLanguage: "en" },
  }),
  withTranslation: () => (Component: ComponentType) => Component,
  Trans: ({ children }: { children?: React.ReactNode }) => children,
}))

const mapProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))
vi.mock("@/features/map/loadMapLibre", () => ({
  loadMapLibre: () =>
    Promise.resolve({
      default: (props: Record<string, unknown>) => {
        mapProps.current = props
        return null
      },
    }),
}))

const urlState = vi.hoisted(() => ({
  params: {} as Record<string, unknown>,
  setParams: vi.fn(),
}))
vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: urlState.params, setParams: urlState.setParams }),
}))
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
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
vi.mock("@/hooks/useMapEvents", () => ({
  useMapEvents: () => ({
    events: [],
    hasMoreEvents: false,
    isLoadingMoreEvents: false,
    loadMoreEvents: vi.fn(),
  }),
}))
vi.mock("@/hooks/useMapWeather", () => ({ useMapWeather: () => ({ data: undefined }) }))
const keyboardShortcuts = vi.hoisted(() => ({
  onSelectBuilding: null as ((id: BuildingId) => void) | null,
}))
vi.mock("@/hooks/useMapKeyboardShortcuts", () => ({
  useMapKeyboardShortcuts: (deps: { onSelectBuilding: (id: BuildingId) => void }) => {
    keyboardShortcuts.onSelectBuilding = deps.onSelectBuilding
  },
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

import { CAMPUS_DETAIL_ZOOM } from "@/constants/campus"
import { type BuildingId, getCampusBuildings } from "@/data/campusBuildings"
import { CAMPUS_POIS } from "@/data/campusPOI"
import { MapFeature } from "@/features/map/MapFeature"

/** Read inside a test: the campus data is built on the first request. */
function campus() {
  const main = getCampusBuildings("en")[0]!
  return { main, upperRoom: main.floors.at(-1)!.rooms.at(-1)! }
}
const poi = CAMPUS_POIS[0]!

const tree = () => (
  <Suspense fallback={null}>
    <MapFeature />
  </Suspense>
)

async function renderMap(params: Record<string, unknown>) {
  urlState.params = params
  const view = render(tree())
  await waitFor(() => expect(mapProps.current).not.toBeNull())
  /** The URL changed: what the router would render next. */
  const navigate = (next: Record<string, unknown>) => {
    urlState.params = next
    view.rerender(tree())
  }
  return { ...view, navigate }
}

const panel = () => screen.queryByRole("heading", { level: 2, name: campus().main.name })

beforeEach(() => {
  mapProps.current = null
  keyboardShortcuts.onSelectBuilding = null
  urlState.params = {}
  urlState.setParams.mockReset()
})

describe("MapFeature ?place=", () => {
  it("opens a room: its building, floor and details, with the camera on it", async () => {
    const { main, upperRoom } = campus()
    await renderMap({ place: upperRoom.id })

    expect(panel()).toBeInTheDocument()
    expect(mapProps.current).toMatchObject({
      selectedBuilding: main.letter,
      requestedPlace: { kind: "building", room: upperRoom.id },
      activeCategory: "all",
      urlInitialViewport: {
        latitude: main.geoCoords[0],
        longitude: main.geoCoords[1],
        zoom: CAMPUS_DETAIL_ZOOM,
        pitch: 45,
        bearing: 0,
      },
    })
    expect(upperRoom.name).toBeTruthy()
    expect(screen.getByTestId("selected-room-name")).toHaveTextContent(upperRoom.name!)
    expect(urlState.setParams).toHaveBeenCalledExactlyOnceWith({ place: undefined })
  })

  it("opens a building", async () => {
    const { main } = campus()
    await renderMap({ place: main.letter })

    expect(panel()).toBeInTheDocument()
    expect(mapProps.current).toMatchObject({
      selectedBuilding: main.letter,
      requestedPlace: { kind: "building", building: main.letter },
    })
  })

  it("asks the map for a place outside the buildings and closes an open building", async () => {
    const { main } = campus()
    const { navigate } = await renderMap({ place: main.letter })

    navigate({ place: poi.id })

    expect(panel()).not.toBeInTheDocument()
    expect(mapProps.current).toMatchObject({
      selectedBuilding: null,
      requestedPlace: { kind: "poi", id: poi.id },
    })
  })

  it("opens the same place again when it is asked for again", async () => {
    const { main } = campus()
    const { navigate } = await renderMap({ place: main.letter })
    fireEvent.click(screen.getByRole("button", { name: "sidebar.close" }))
    navigate({})
    expect(panel()).not.toBeInTheDocument()

    navigate({ place: main.letter })

    expect(panel()).toBeInTheDocument()
    // Strict: the parameter is named, with no value, so that the URL drops it.
    expect(urlState.setParams.mock.calls).toStrictEqual([
      [{ place: undefined }],
      [{ place: undefined }],
    ])
  })

  it("asks the map again for the building that is already open", async () => {
    const { main } = campus()
    const { navigate } = await renderMap({ place: main.letter })
    const first = mapProps.current!.requestedPlace
    navigate({})
    expect(mapProps.current!.requestedPlace).toBe(first)

    navigate({ place: main.letter })

    expect(panel()).toBeInTheDocument()
    expect(mapProps.current!.requestedPlace).not.toBe(first)
    expect(mapProps.current!.requestedPlace).toEqual(first)
  })

  it("keeps what the reader closed while the URL still names the place", async () => {
    const { main } = campus()
    const { navigate } = await renderMap({ place: main.letter })
    fireEvent.click(screen.getByRole("button", { name: "sidebar.close" }))

    navigate({ place: main.letter })

    expect(panel()).not.toBeInTheDocument()
  })

  it("drops a category filter that could hide the requested place", async () => {
    const { main } = campus()
    const { navigate } = await renderMap({})
    fireEvent.click(screen.getAllByRole("radio")[1]!)
    expect(mapProps.current!.activeCategory).not.toBe("all")

    navigate({ place: main.letter })

    expect(mapProps.current!.activeCategory).toBe("all")
  })

  it("lets a viewport in the URL win over the place", async () => {
    const { main } = campus()
    const viewport = { z: 18, lat: 55.713, lng: 37.814, p: 10, b: 20 }
    await renderMap({ ...viewport, place: main.letter })

    expect(mapProps.current!.urlInitialViewport).toEqual({
      latitude: 55.713,
      longitude: 37.814,
      zoom: 18,
      pitch: 10,
      bearing: 20,
    })
    expect(panel()).toBeInTheDocument()
  })

  it("ignores an unknown place and still removes it from the URL", async () => {
    await renderMap({ place: "nowhere" })

    expect(panel()).not.toBeInTheDocument()
    expect(mapProps.current).toMatchObject({
      selectedBuilding: null,
      requestedPlace: null,
      urlInitialViewport: null,
    })
    expect(urlState.setParams).toHaveBeenCalledExactlyOnceWith({ place: undefined })
  })

  it("leaves the URL alone without a place", async () => {
    await renderMap({})

    expect(urlState.setParams).not.toHaveBeenCalled()
  })
})

function selectSearchOption(query: string, label: string) {
  fireEvent.change(screen.getByRole("combobox", { name: "search.ariaLabel" }), {
    target: { value: query },
  })
  const option = screen.getAllByRole("option").find((item) => item.textContent?.includes(label))
  expect(option).toBeDefined()
  fireEvent.click(option!)
}

describe("MapFeature selection category filter", () => {
  it("resets a hiding category filter when selecting a building from search", async () => {
    const { main } = campus()
    expect(main.tags).not.toContain("sports")
    await renderMap({})
    fireEvent.click(screen.getByRole("radio", { name: "categories.sports" }))
    expect(mapProps.current!.activeCategory).toBe("sports")

    selectSearchOption(main.letter, main.name)

    expect(mapProps.current!.activeCategory).toBe("all")
    expect(mapProps.current!.selectedBuilding).toBe(main.letter)
  })

  it("resets a hiding category filter when selecting a room from search", async () => {
    const { main, upperRoom } = campus()
    expect(main.tags).not.toContain("sports")
    await renderMap({})
    fireEvent.click(screen.getByRole("radio", { name: "categories.sports" }))
    expect(mapProps.current!.activeCategory).toBe("sports")

    selectSearchOption(upperRoom.id, upperRoom.id)

    expect(mapProps.current!.activeCategory).toBe("all")
    expect(mapProps.current!.selectedBuilding).toBe(main.letter)
    expect(upperRoom.name).toBeTruthy()
    expect(screen.getByTestId("selected-room-name")).toHaveTextContent(upperRoom.name!)
  })

  it("keeps a category filter that includes the building selected from search", async () => {
    const { main } = campus()
    const includedTag = main.tags[0]!
    await renderMap({})
    fireEvent.click(screen.getByRole("radio", { name: `categories.${includedTag}` }))
    expect(mapProps.current!.activeCategory).toBe(includedTag)

    selectSearchOption(main.letter, main.name)

    expect(mapProps.current!.activeCategory).toBe(includedTag)
    expect(mapProps.current!.selectedBuilding).toBe(main.letter)
  })

  it("resets a hiding category filter when selecting a building with a keyboard shortcut", async () => {
    const { main } = campus()
    expect(main.tags).not.toContain("sports")
    await renderMap({})
    fireEvent.click(screen.getByRole("radio", { name: "categories.sports" }))
    expect(mapProps.current!.activeCategory).toBe("sports")
    expect(keyboardShortcuts.onSelectBuilding).not.toBeNull()

    act(() => {
      keyboardShortcuts.onSelectBuilding!(main.letter)
    })

    expect(mapProps.current!.activeCategory).toBe("all")
    expect(mapProps.current!.selectedBuilding).toBe(main.letter)
  })
})
