/** @vitest-environment node */

import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { ScheduleSettingsPanel } from "@/components/schedule/ScheduleSettingsPanel"
import { ScheduleShortcutsOverlay } from "@/components/schedule/ScheduleShortcutsOverlay"

// Both overlays are portalled to <body>; without a document there is nowhere to portal.
describe("schedule overlay portals on the server", () => {
  it("render nothing, even when open", () => {
    expect(
      renderToString(
        <ScheduleSettingsPanel
          open
          onClose={() => {}}
          weekdayLabels={["Monday", "Tuesday"]}
          currentParity="odd"
          setCurrentParity={() => {}}
        />
      )
    ).toBe("")
    expect(renderToString(<ScheduleShortcutsOverlay open onClose={() => {}} />)).toBe("")
  })
})
