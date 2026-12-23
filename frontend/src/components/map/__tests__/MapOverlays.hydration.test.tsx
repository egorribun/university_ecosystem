import { act } from "@testing-library/react"
import type { ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { hydrateRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { getCampusBuildings } from "@/data/campusBuildings"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "Europe/Moscow",
}))

import { MapShortcutsOverlay } from "@/components/map/MapShortcutsOverlay"
import { MapSidebar } from "@/components/map/MapSidebar"

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

function Providers({ children }: { children: ReactNode }) {
  return <AppShellProvider>{children}</AppShellProvider>
}

function sidebar(open: boolean) {
  // Read inside the test: a load-time call would turn the campus data mutants static.
  const building = getCampusBuildings("ru")[0]!
  return (
    <Providers>
      <MapSidebar
        building={open ? building : undefined}
        floor={open ? building.floors[0] : undefined}
        selectedFloor={1}
        selectedRoom={null}
        onFloorChange={() => {}}
        onRoomClick={() => {}}
        onClose={() => {}}
        isMobile
      />
    </Providers>
  )
}

// Both overlays are closed when the page is server-rendered, and the server renders
// nothing for them even when open (MapOverlays.ssr.test.tsx). Hydrating that markup
// must not report a mismatch, and opening afterwards must portal the overlay to
// <body>, outside MainLayout's <main> stacking context.
describe("map overlay portals during hydration", () => {
  it.each([
    [
      "MapShortcutsOverlay",
      (open: boolean) => (
        <Providers>
          <MapShortcutsOverlay open={open} onClose={() => {}} />
        </Providers>
      ),
      (dialog: Element) => dialog.parentElement?.parentElement,
    ],
    [
      "the MapSidebar mobile sheet",
      sidebar,
      (dialog: Element) => {
        // The sheet keeps the page's `.map-theme` tokens in its portal wrapper and
        // sits over the bottom navigation (z-navbar).
        expect(dialog).toHaveClass("fixed", "z-overlay")
        expect(dialog.parentElement).toHaveClass("map-theme")
        return dialog.parentElement?.parentElement
      },
    ],
  ])("%s hydrates the closed server markup and portals when opened", (_name, tree, portalHost) => {
    const onRecoverableError = vi.fn()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const markup = renderToString(tree(false))
    expect(markup).toBe("")
    container = document.createElement("div")
    container.innerHTML = markup
    document.body.appendChild(container)

    act(() => {
      root = hydrateRoot(container!, tree(false), { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
    expect(document.querySelector("[role='dialog']")).toBeNull()

    act(() => root!.render(tree(true)))
    const dialog = document.querySelector("[role='dialog']")!
    expect(portalHost(dialog)).toBe(document.body)
    expect(container.contains(dialog)).toBe(false)
  })
})
