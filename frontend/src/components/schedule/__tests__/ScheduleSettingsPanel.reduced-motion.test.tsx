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

const dialogOpacity = () => Number(getComputedStyle(screen.getByRole("dialog")).opacity || "1")

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ScheduleSettingsPanel entrance and the reduced-motion preference", () => {
  it("shows the dialog fully opaque on the first paint when reduced motion is requested", () => {
    mockReducedMotionMatchMedia()

    renderPanel()

    expect(dialogOpacity()).toBe(1)
  })

  it("fades the dialog in when reduced motion is not requested", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))

    renderPanel()

    expect(dialogOpacity()).toBeLessThan(1)
  })
})
