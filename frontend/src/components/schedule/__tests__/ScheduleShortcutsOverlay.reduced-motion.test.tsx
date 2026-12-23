import { render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMediaQueryList, mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

import { ScheduleShortcutsOverlay } from "@/components/schedule/ScheduleShortcutsOverlay"

function renderOverlay() {
  return render(
    <LazyMotion features={domAnimation}>
      <ScheduleShortcutsOverlay open onClose={vi.fn()} />
    </LazyMotion>
  )
}

/** Opacity of the overlay layer that holds the shortcuts dialog on the first paint. */
const overlayOpacity = () =>
  Number(getComputedStyle(screen.getByRole("dialog").parentElement!).opacity || "1")

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ScheduleShortcutsOverlay entrance and the reduced-motion preference", () => {
  it("shows the overlay fully opaque on the first paint when reduced motion is requested", () => {
    mockReducedMotionMatchMedia()

    renderOverlay()

    expect(overlayOpacity()).toBe(1)
  })

  it("fades the overlay in when reduced motion is not requested", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))

    renderOverlay()

    expect(overlayOpacity()).toBeLessThan(1)
  })
})
