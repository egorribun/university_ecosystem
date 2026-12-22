import { createElement, type ReactNode } from "react"
import { render } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ActivityBarChart } from "../ActivityBarChart"
import { ActivityTrendChart } from "../ActivityTrendChart"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { createMediaQueryList, mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

// Every `m.*` element becomes its plain tag with the animation it was given written out as JSON,
// so the test can read what each chart told framer-motion to do.
vi.mock("framer-motion", () => {
  const encode = (value: unknown) => JSON.stringify(value) ?? "undefined"
  const motionTag = (tag: string) =>
    function MotionStub({
      children,
      initial,
      animate,
      transition,
      ...rest
    }: {
      children?: ReactNode
      initial?: unknown
      animate?: unknown
      transition?: unknown
    }) {
      return createElement(
        tag,
        {
          ...rest,
          "data-motion": "",
          "data-initial": encode(initial),
          "data-animate": encode(animate),
          "data-transition": encode(transition),
        },
        children
      )
    }
  return {
    m: new Proxy({}, { get: (_target, tag) => motionTag(String(tag)) }),
    LazyMotion: ({ children }: { children?: ReactNode }) => children,
    domAnimation: {},
  }
})

type Animation = {
  initial: Record<string, number> | undefined
  animate: Record<string, number>
  transition: { duration?: number; delay?: number }
}

const parse = (value: string | null) =>
  value === "undefined" ? undefined : JSON.parse(value ?? "null")

function animationsOf(container: HTMLElement, selector: string): Animation[] {
  return Array.from(container.querySelectorAll(`${selector}[data-motion]`)).map((element) => ({
    initial: parse(element.getAttribute("data-initial")),
    animate: parse(element.getAttribute("data-animate")),
    transition: parse(element.getAttribute("data-transition")),
  }))
}

function renderWithI18n(ui: ReactNode) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en" })
  return render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>)
}

const allowMotion = () =>
  vi.spyOn(window, "matchMedia").mockImplementation((query) => createMediaQueryList(query, false))

const BARS = [
  { label: "Math", value: 4, max: 5 },
  { label: "Physics", value: 2.5, max: 5 },
  { label: "Art", value: 5, max: 5 },
]

const TREND = [
  { date: "2026-06-01", value: 0 },
  { date: "2026-06-02", value: 50 },
  { date: "2026-06-03", value: 100 },
]

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ActivityBarChart motion", () => {
  it("fills the bars at once, without a stagger, for a user who prefers reduced motion", () => {
    mockReducedMotionMatchMedia()
    const { container } = renderWithI18n(<ActivityBarChart ariaLabel="Grades" data={BARS} />)

    const bars = animationsOf(container, "rect")

    expect(bars).toHaveLength(BARS.length)
    for (const bar of bars) {
      expect(bar.initial).toEqual({ width: bar.animate.width })
      expect(bar.transition.duration).toBe(0)
      expect(bar.transition.delay).toBe(0)
    }
  })

  it("grows the bars from nothing, one after another, when motion is welcome", () => {
    allowMotion()
    const { container } = renderWithI18n(<ActivityBarChart ariaLabel="Grades" data={BARS} />)

    const bars = animationsOf(container, "rect")

    expect(bars).toHaveLength(BARS.length)
    for (const bar of bars) {
      expect(bar.initial).toEqual({ width: 0 })
      expect(bar.transition.duration).toBeGreaterThan(0)
    }
    const delays = bars.map((bar) => bar.transition.delay ?? Number.NaN)
    expect(delays[0]).toBe(0)
    expect(delays[1]).toBeGreaterThan(delays[0]!)
    expect(delays[2]).toBeGreaterThan(delays[1]!)
  })
})

describe("ActivityTrendChart motion", () => {
  it("shows the whole trend line at once for a user who prefers reduced motion", () => {
    mockReducedMotionMatchMedia()
    const { container } = renderWithI18n(<ActivityTrendChart ariaLabel="Trend" data={TREND} />)

    const [line] = animationsOf(container, "polyline")

    expect(line!.initial).toBeUndefined()
    expect(line!.transition.duration).toBe(0)
  })

  it("draws the trend line over time when motion is welcome", () => {
    allowMotion()
    const { container } = renderWithI18n(<ActivityTrendChart ariaLabel="Trend" data={TREND} />)

    const [line] = animationsOf(container, "polyline")

    expect(line!.initial).toEqual({ pathLength: 0 })
    expect(line!.animate).toEqual({ pathLength: 1 })
    expect(line!.transition.duration).toBeGreaterThan(0)
  })
})
