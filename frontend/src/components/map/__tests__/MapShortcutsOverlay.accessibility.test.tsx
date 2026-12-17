import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import enMap from "@/i18n/locales/en/map.json"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { MapShortcutsOverlay } from "@/components/map/MapShortcutsOverlay"

describe("MapShortcutsOverlay accessibility", () => {
  it("exposes the localized map keyboard hint as the dialog accessible description", () => {
    render(<MapShortcutsOverlay open onClose={vi.fn()} />)

    const dialog = screen.getByRole("dialog", { name: enMap.shortcuts.title })
    expect(dialog).toHaveAccessibleDescription(enMap.a11y.mapKeyboardHint)
  })
})
