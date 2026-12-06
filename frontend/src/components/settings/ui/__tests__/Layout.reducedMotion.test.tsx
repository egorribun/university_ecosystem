import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { withExpectedConsole } from "@/tests/strictConsole"

let Motion: typeof import("framer-motion")
let Layout: typeof import("@/components/settings/ui/Layout")

function createMotionPreference(initial: boolean) {
  let matches = initial
  const listeners = new Set<(event: MediaQueryListEvent) => void>()
  const query = {
    get matches() {
      return matches
    },
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addEventListener: vi.fn((_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.add(listener)
    }),
    removeEventListener: vi.fn((_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.delete(listener)
    }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  } as unknown as MediaQueryList

  return {
    query,
    listeners,
    set(next: boolean) {
      matches = next
      for (const listener of listeners) listener({ matches } as MediaQueryListEvent)
    },
  }
}

async function advanceFrames(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function arrow(button: HTMLElement) {
  const svg = button.querySelector("svg")
  if (!svg) throw new Error("Accordion arrow was not rendered")
  return svg
}

function rotation(svg: SVGElement) {
  const match = svg.style.transform.match(/rotate\(([-\d.]+)deg\)/)
  return match ? Number(match[1]) : 0
}

function SelectedTabs() {
  const [selected, setSelected] = useState(0)
  return (
    <Layout.Tabs value={selected} onChange={(_, value) => setSelected(value)}>
      <Layout.Tab label="General" />
      <Layout.Tab label="Security" />
    </Layout.Tabs>
  )
}

beforeAll(async () => {
  // Framer captures requestAnimationFrame during module evaluation.
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(performance.now()), 16)
  )
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id))
  Motion = await import("framer-motion")
  Layout = await import("@/components/settings/ui/Layout")
})

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(async () => {
  cleanup()
  await advanceFrames(1000)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe("settings layout reduced motion", () => {
  it("snaps the accordion arrow for reduced motion and restores animation when the preference changes", async () => {
    const preference = createMotionPreference(true)
    const matchMedia = vi.spyOn(window, "matchMedia").mockReturnValue(preference.query)
    const view = render(
      <Motion.LazyMotion features={Motion.domAnimation}>
        <Motion.MotionConfig reducedMotion="never">
          <Layout.AccordionSection title="Settings">content</Layout.AccordionSection>
        </Motion.MotionConfig>
      </Motion.LazyMotion>
    )
    const button = screen.getByRole("button", { name: "Settings" })
    fireEvent.click(button)
    await advanceFrames(80)
    expect(button).toHaveAttribute("aria-expanded", "true")
    expect(rotation(arrow(button))).toBe(180)
    expect(matchMedia).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)")

    act(() => preference.set(false))
    expect(rotation(arrow(button))).toBe(180)
    fireEvent.click(button)
    await advanceFrames(80)
    expect(rotation(arrow(button))).toBeGreaterThan(0)
    expect(rotation(arrow(button))).toBeLessThan(180)

    act(() => preference.set(true))
    await advanceFrames(80)
    expect(button).toHaveAttribute("aria-expanded", "false")
    expect(rotation(arrow(button))).toBe(0)

    view.unmount()
    expect(preference.listeners.size).toBe(0)
  })

  it("marks the selected tab with a static underline that has no motion to reduce", () => {
    const preference = createMotionPreference(false)
    const matchMedia = vi.spyOn(window, "matchMedia").mockReturnValue(preference.query)
    render(
      <Motion.LazyMotion features={Motion.domAnimation}>
        <Motion.MotionConfig reducedMotion="never">
          <SelectedTabs />
        </Motion.MotionConfig>
      </Motion.LazyMotion>
    )
    const tabs = screen.getAllByRole("tab")
    const underline = (tab: HTMLElement) => tab.querySelector('[aria-hidden="true"]')
    const expectStaticUnderline = (tab: HTMLElement) => {
      expect(tab).toHaveAttribute("aria-selected", "true")
      const mark = underline(tab)
      if (!mark) throw new Error("Selected tab underline was not rendered")
      expect(mark.tagName).toBe("SPAN")
      expect(mark).toHaveClass("absolute", "inset-x-0", "bottom-0", "h-0.5", "bg-brand")
      // A layoutId element is a Framer visual element; under the app's
      // domAnimation features it never slid between tabs.
      expect(Motion.visualElementStore.get(mark)).toBeUndefined()
      expect(mark).not.toHaveAttribute("style")
    }

    expectStaticUnderline(tabs[0]!)
    expect(underline(tabs[1]!)).toBeNull()

    fireEvent.click(tabs[1]!)
    expectStaticUnderline(tabs[1]!)
    expect(underline(tabs[0]!)).toBeNull()

    act(() => preference.set(true))
    fireEvent.click(tabs[0]!)
    expectStaticUnderline(tabs[0]!)
    expect(underline(tabs[1]!)).toBeNull()
    // Nothing moves, so the tabs no longer read the reduced-motion preference.
    expect(matchMedia).not.toHaveBeenCalled()
  })

  it("resumes accordion animation after starting with reduced motion in the app provider", async () => {
    const preference = createMotionPreference(true)
    vi.spyOn(window, "matchMedia").mockReturnValue(preference.query)
    await withExpectedConsole("warn", "You have Reduced Motion enabled on your device", () => {
      render(
        <Motion.LazyMotion features={Motion.domAnimation}>
          <Motion.MotionConfig reducedMotion="user">
            <Layout.AccordionSection title="Provider settings">content</Layout.AccordionSection>
          </Motion.MotionConfig>
        </Motion.LazyMotion>
      )
    })
    const button = screen.getByRole("button", { name: "Provider settings" })
    fireEvent.click(button)
    await advanceFrames(80)
    expect(rotation(arrow(button))).toBe(180)

    act(() => preference.set(false))
    fireEvent.click(button)
    await advanceFrames(80)
    expect(rotation(arrow(button))).toBeGreaterThan(0)
    expect(rotation(arrow(button))).toBeLessThan(180)
  })
})
