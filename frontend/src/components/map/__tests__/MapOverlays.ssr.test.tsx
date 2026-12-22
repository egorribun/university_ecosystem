/** @vitest-environment node */

import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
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

function sidebar(isMobile: boolean) {
  // Read inside the test: a load-time call would turn the campus data mutants static.
  const building = getCampusBuildings("ru")[0]!
  return renderToString(
    <AppShellProvider>
      <MapSidebar
        building={building}
        floor={building.floors[0]}
        selectedFloor={1}
        selectedRoom={null}
        onFloorChange={() => {}}
        onRoomClick={() => {}}
        onClose={() => {}}
        isMobile={isMobile}
      />
    </AppShellProvider>
  )
}

// The shortcuts help and the phone sheet are portalled to <body>; without a
// document there is nowhere to portal, so the server renders nothing for them.
describe("map overlay portals on the server", () => {
  it("render nothing, even when open", () => {
    expect(renderToString(<MapShortcutsOverlay open onClose={() => {}} />)).toBe("")
    expect(sidebar(true)).toBe("")
  })

  it("keep the desktop sidebar inline", () => {
    expect(sidebar(false)).toContain("map-sidebar-container")
  })
})
