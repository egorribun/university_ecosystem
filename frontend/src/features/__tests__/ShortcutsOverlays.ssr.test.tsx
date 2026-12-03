/** @vitest-environment node */

import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { EventsShortcutsOverlay } from "@/features/events/components/EventsShortcutsOverlay"
import { NewsShortcutsOverlay } from "@/features/news/components/NewsShortcutsOverlay"

// Both overlays open only on a "?" keypress, which the server never sees, and their
// portal to <body> exists only while open: the server renders nothing.
describe("feature shortcut overlay portals on the server", () => {
  it("render nothing", () => {
    expect(renderToString(<EventsShortcutsOverlay />)).toBe("")
    expect(renderToString(<NewsShortcutsOverlay />)).toBe("")
  })
})
