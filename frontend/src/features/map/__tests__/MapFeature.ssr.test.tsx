import { Writable } from "node:stream"
import type { ReactNode } from "react"
import { renderToPipeableStream } from "react-dom/server"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enMap from "@/i18n/locales/en/map.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

function MockMapLibreMap({ isDark }: { isDark?: boolean }) {
  const themeState = isDark === false ? "light" : isDark === true ? "dark" : "unset"
  return <div data-map-theme={themeState} />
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
vi.mock("@/components/map/MapCategoryFilter", () => ({ MapCategoryFilter: () => null }))
vi.mock("@/components/map/MapShortcutsOverlay", () => ({ MapShortcutsOverlay: () => null }))
vi.mock("@/components/motion/FadeSection", () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

import { MapFeature } from "@/features/map/MapFeature"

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

describe("MapFeature SSR dark-mode snapshot", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("class")
  })

  afterEach(() => {
    document.documentElement.removeAttribute("class")
  })

  it("uses false as the deterministic dark-mode server snapshot during async SSR", async () => {
    document.documentElement.setAttribute("class", "dark")
    const i18n = createLazyI18n({ en: { map: enMap, common: enCommon } }, { language: "en" })

    const html = await renderToStreamedHtml(
      <I18nextProvider i18n={i18n}>
        <MapFeature />
      </I18nextProvider>
    )
    expect(html).toContain('data-map-theme="light"')
  })
})
