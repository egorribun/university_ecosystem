import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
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

/** A media query list (jsdom has none) whose "change" listeners can be fired and counted. */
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

  /** Listeners still registered, whatever their type. */
  get listenerCount(): number {
    let count = 0
    for (const bucket of this.listeners.values()) count += bucket.size
    return count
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
  mediaQueries.clear()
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
  // Unmount first: clearing the class on a mounted map would be a store update outside act.
  cleanup()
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

  it("removes the colour-scheme listener it added, with the same type and callback, on unmount", async () => {
    const view = await renderMap()
    expect(darkSchemeQuery().listenerCount).toBe(1)

    view.unmount()

    expect(darkSchemeQuery().listenerCount).toBe(0)
  })

  it("disconnects the document class observer on unmount so later class mutations do not notify", async () => {
    const RealMutationObserver = globalThis.MutationObserver
    let documentClassCallbacks = 0
    let documentClassDisconnects = 0

    class TrackingMutationObserver extends RealMutationObserver {
      private readonly state: { watchesDocumentClass: boolean }

      constructor(callback: MutationCallback) {
        const state = { watchesDocumentClass: false }
        super((records, observer) => {
          if (state.watchesDocumentClass) documentClassCallbacks += 1
          callback(records, observer)
        })
        this.state = state
      }

      override observe(target: Node, options?: MutationObserverInit): void {
        if (target === document.documentElement && options?.attributeFilter?.includes("class")) {
          this.state.watchesDocumentClass = true
        }
        super.observe(target, options)
      }

      override disconnect(): void {
        if (this.state.watchesDocumentClass) documentClassDisconnects += 1
        super.disconnect()
      }
    }

    vi.stubGlobal("MutationObserver", TrackingMutationObserver)
    try {
      const view = await renderMap()
      expect(screen.getByLabelText("Map theme")).toHaveTextContent("light")

      act(() => {
        document.documentElement.classList.add("dark")
      })
      await waitFor(() => expect(screen.getByLabelText("Map theme")).toHaveTextContent("dark"))
      expect(documentClassCallbacks).toBeGreaterThan(0)

      view.unmount()
      expect(documentClassDisconnects).toBe(1)

      const callbacksBeforeToggle = documentClassCallbacks
      document.documentElement.classList.remove("dark")
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(documentClassCallbacks).toBe(callbacksBeforeToggle)
    } finally {
      vi.unstubAllGlobals()
    }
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

describe("MapFeature keyboard listener subscription", () => {
  it("removes the window keydown listener it registered on unmount", async () => {
    const keydownListeners = (calls: ReadonlyArray<ReadonlyArray<unknown>>) =>
      calls.filter(([type]) => type === "keydown").map(([, listener]) => listener)
    const addSpy = vi.spyOn(window, "addEventListener")
    const removeSpy = vi.spyOn(window, "removeEventListener")
    try {
      const view = await renderMap()
      const addedListeners = keydownListeners(addSpy.mock.calls)
      expect(addedListeners.length).toBeGreaterThan(0)

      view.unmount()

      const removedListeners = keydownListeners(removeSpy.mock.calls)
      for (const listener of addedListeners) {
        expect(removedListeners).toContain(listener)
      }
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
    }
  })
})
