import { render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMediaQueryList, mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

import { ScheduleSettingsPanel } from "@/components/schedule/ScheduleSettingsPanel"

function renderPanel() {
  return render(
    <LazyMotion features={domAnimation}>
      <ScheduleSettingsPanel
        open
        onClose={vi.fn()}
        weekdayLabels={["Monday", "Tuesday"]}
        currentParity={null}
        setCurrentParity={vi.fn()}
      />
    </LazyMotion>
  )
}

// The dialog itself stays still for the export menu that is placed in it; the
// card inside it, which holds the heading, is what fades in.
const cardOpacity = () => {
  const card = screen.getByRole("dialog").querySelector(":scope > :has(h2)")
  if (!card) throw new Error("the settings dialog has no card")
  return Number(getComputedStyle(card).opacity || "1")
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ScheduleSettingsPanel entrance and the reduced-motion preference", () => {
  it("shows the dialog fully opaque on the first paint when reduced motion is requested", () => {
    mockReducedMotionMatchMedia()

    renderPanel()

    expect(cardOpacity()).toBe(1)
  })

  it("fades the dialog in when reduced motion is not requested", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))

    renderPanel()

    expect(cardOpacity()).toBeLessThan(1)
  })
})
