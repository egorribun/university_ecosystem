import { act, fireEvent, render, screen, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { Suspense } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enMap from "@/i18n/locales/en/map.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

function MockMapLibreMap({
  isDark,
  onSelectBuilding,
  onDeselectBuilding,
}: {
  isDark?: boolean
  onSelectBuilding: (letter: "ГУК") => void
  onDeselectBuilding: () => void
}) {
  return (
    <>
      <output aria-label="Map theme">{isDark ? "dark" : "light"}</output>
      <button type="button" onClick={() => onSelectBuilding("ГУК")}>
        Select GUK
      </button>
      <button type="button" onClick={onDeselectBuilding}>
        Deselect building
      </button>
    </>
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
vi.mock("@/components/map/MapShortcutsOverlay", () => ({ MapShortcutsOverlay: () => null }))
vi.mock("@/components/motion/FadeSection", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

import { MapFeature } from "@/features/map/MapFeature"

const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)"

/** A media query list whose "change" listeners can be fired and counted. */
class ChangeableMediaQuery {
  private readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
  readonly onchange = null
  readonly matches = false

  constructor(readonly media: string) {}

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const bucket = this.listeners.get(type) ?? new Set<EventListenerOrEventListenerObject>()
    bucket.add(listener)
    this.listeners.set(type, bucket)
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener)
  }

  addListener(): void {}
  removeListener(): void {}

  dispatchEvent(event: Event): boolean {
    for (const listener of this.listeners.get(event.type) ?? []) {
      if (typeof listener === "function") listener(event)
      else listener.handleEvent(event)
    }
    return true
  }

  get listenerCount(): number {
    let count = 0
    for (const bucket of this.listeners.values()) count += bucket.size
    return count
  }
}

/** A MutationObserver that never reports a change, so only the colour-scheme query can. */
class SilentMutationObserver {
  static readonly instances: SilentMutationObserver[] = []
  target: Node | null = null
  connected = false

  constructor(_callback: MutationCallback) {
    SilentMutationObserver.instances.push(this)
  }

  observe(target: Node): void {
    this.target = target
    this.connected = true
  }

  disconnect(): void {
    this.connected = false
  }

  takeRecords(): MutationRecord[] {
    return []
  }
}

const originalMatchMedia = window.matchMedia
const mediaQueries = new Map<string, ChangeableMediaQuery>()

function darkSchemeQuery(): ChangeableMediaQuery {
  const query = mediaQueries.get(DARK_SCHEME_QUERY)
  if (!query) throw new Error("The dark colour scheme query was never read")
  return query
}

async function renderMap() {
  const view = render(
    <I18nextProvider i18n={createLazyI18n({ en: { map: enMap, common: enCommon } })}>
      <Suspense fallback={null}>
        <MapFeature />
      </Suspense>
    </I18nextProvider>
  )
  await screen.findByLabelText("Map theme")
  return view
}

beforeEach(() => {
  document.documentElement.removeAttribute("class")
  SilentMutationObserver.instances.length = 0
  mediaQueries.clear()
  vi.stubGlobal("MutationObserver", SilentMutationObserver)
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string): MediaQueryList => {
      const existing = mediaQueries.get(query) ?? new ChangeableMediaQuery(query)
      mediaQueries.set(query, existing)
      return existing
    },
  })
})

afterEach(() => {
  document.documentElement.removeAttribute("class")
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: originalMatchMedia,
  })
})

describe("MapFeature colour theme subscription", () => {
  it("re-reads the document theme when the operating system colour scheme changes", async () => {
    await renderMap()
    expect(screen.getByLabelText("Map theme")).toHaveTextContent("light")

    document.documentElement.classList.add("dark")
    expect(screen.getByLabelText("Map theme")).toHaveTextContent("light")

    act(() => {
      darkSchemeQuery().dispatchEvent(new Event("change"))
    })

    expect(screen.getByLabelText("Map theme")).toHaveTextContent("dark")
  })

  it("stops listening for theme changes once the map page unmounts", async () => {
    const view = await renderMap()
    const rootObserver = SilentMutationObserver.instances.find(
      (observer) => observer.target === document.documentElement
    )
    expect(darkSchemeQuery().listenerCount).toBe(1)
    expect(rootObserver?.connected).toBe(true)

    view.unmount()

    expect(darkSchemeQuery().listenerCount).toBe(0)
    expect(rootObserver?.connected).toBe(false)
  })

  it("removes every window keydown listener it registered once the map page unmounts", async () => {
    const added = vi.spyOn(window, "addEventListener")
    const removed = vi.spyOn(window, "removeEventListener")
    const view = await renderMap()
    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    fireEvent.click(screen.getByRole("button", { name: "Deselect building" }))

    view.unmount()

    const registered = added.mock.calls.filter(([type]) => String(type) === "keydown")
    const released = new Set(
      removed.mock.calls
        .filter(([type]) => String(type) === "keydown")
        .map(([, listener]) => listener)
    )
    expect(registered.length).toBeGreaterThan(0)
    expect(registered.filter(([, listener]) => !released.has(listener))).toEqual([])
  })
})

describe("MapFeature building selection", () => {
  it("opens a closed building again on the first floor with no room selected", async () => {
    await renderMap()
    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    const floors = screen.getByRole("radiogroup", { name: enMap.floorPlan.selectFloor })
    fireEvent.click(within(floors).getByRole("radio", { name: "2" }))
    fireEvent.click(screen.getByRole("button", { name: /ГУК-201/u }))
    expect(screen.getByText(enMap.roomTypes.lecture)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Deselect building" }))
    expect(screen.queryByRole("radiogroup", { name: enMap.floorPlan.selectFloor })).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Select GUK" }))
    const reopenedFloors = screen.getByRole("radiogroup", { name: enMap.floorPlan.selectFloor })
    expect(within(reopenedFloors).getByRole("radio", { name: "1" })).toHaveAttribute(
      "aria-checked",
      "true"
    )
    expect(screen.queryByText(enMap.roomTypes.lecture)).not.toBeInTheDocument()
  })
})
