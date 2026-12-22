import { render, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import AnimatedRing, { useAnimatedNumber } from "../AnimatedRing"
import { mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

// Reduced motion makes the ring show its target at once, so the drawn geometry
// can be read without waiting for the animation frames.
beforeEach(() => {
  mockReducedMotionMatchMedia()
})

afterEach(() => {
  vi.restoreAllMocks()
})

const numberAttr = (element: Element | null, name: string) => Number(element?.getAttribute(name))

function readRing(container: HTMLElement) {
  const svg = container.querySelector("svg")
  const [track, progress] = Array.from(container.querySelectorAll("circle"))
  const texts = Array.from(container.querySelectorAll("span")).map((node) => node.textContent)
  return { svg, track, progress, texts }
}

describe("AnimatedRing geometry", () => {
  it("draws a ring centred in its box, one stroke inside the edge", () => {
    const { container } = render(<AnimatedRing value={25} size={100} />)
    const { svg, track, progress } = readRing(container)

    expect(svg).toHaveAttribute("width", "100")
    expect(svg).toHaveAttribute("height", "100")
    expect(svg).toHaveAttribute("viewBox", "0 0 100 100")
    for (const circle of [track, progress]) {
      expect(circle).toHaveAttribute("cx", "50")
      expect(circle).toHaveAttribute("cy", "50")
      // (100 - 8px stroke) / 2
      expect(circle).toHaveAttribute("r", "46")
      expect(circle).toHaveAttribute("stroke-width", "8")
    }
    const circumference = 2 * Math.PI * 46
    expect(numberAttr(progress!, "stroke-dasharray")).toBeCloseTo(circumference, 6)
    // a quarter of the ring is drawn, so three quarters are left undrawn
    expect(numberAttr(progress!, "stroke-dashoffset")).toBeCloseTo(0.75 * circumference, 6)
  })

  it("sizes the wrapper and the centre label from the ring size", () => {
    const { container } = render(<AnimatedRing value={25} size={90} />)
    const box = container.firstElementChild as HTMLElement

    expect(box.style.width).toBe("90px")
    expect(box.style.height).toBe("90px")
    // 17 % of the diameter, rounded: 15.3 -> 15
    const label = container.querySelector("span")!.parentElement as HTMLElement
    expect(label.style.fontSize).toBe("15px")
    expect(container.querySelector("svg")).toHaveAttribute("viewBox", "0 0 90 90")
    expect(container.querySelector("circle")).toHaveAttribute("r", "41")
  })

  it("defaults to a 96px percent ring", () => {
    const { container } = render(<AnimatedRing value={50} />)
    const { svg, progress, texts } = readRing(container)

    expect(svg).toHaveAttribute("width", "96")
    expect(progress).toHaveAttribute("r", "44")
    expect(numberAttr(progress!, "stroke-dashoffset")).toBeCloseTo(0.5 * 2 * Math.PI * 44, 6)
    expect(texts).toEqual(["50%"])
  })

  it("uses the activity accent unless a colour is given", () => {
    const { container, rerender } = render(<AnimatedRing value={10} />)
    expect(readRing(container).progress).toHaveAttribute("stroke", "var(--activity-present-accent)")
    expect(
      (container.firstElementChild as HTMLElement).style.getPropertyValue("--_ring-color")
    ).toBe("var(--activity-present-accent)")

    rerender(<AnimatedRing value={10} colorVar="var(--activity-grade-accent)" />)
    expect(readRing(container).progress).toHaveAttribute("stroke", "var(--activity-grade-accent)")
    expect(
      (container.firstElementChild as HTMLElement).style.getPropertyValue("--_ring-color")
    ).toBe("var(--activity-grade-accent)")
  })

  it.each([
    { value: -20, drawn: 0 },
    { value: 0, drawn: 0 },
    { value: 80, drawn: 0.8 },
    { value: 100, drawn: 1 },
    { value: 150, drawn: 1 },
  ])("clamps the drawn share of a percent ring: $value -> $drawn", ({ value, drawn }) => {
    const { container } = render(<AnimatedRing value={value} size={100} />)
    const circumference = 2 * Math.PI * 46
    expect(numberAttr(readRing(container).progress!, "stroke-dashoffset")).toBeCloseTo(
      (1 - drawn) * circumference,
      6
    )
  })

  it.each([
    { mode: "gauge" as const, value: 1, max: 4, drawn: 0.25 },
    { mode: "gauge" as const, value: 4, max: 5, drawn: 0.8 },
    { mode: "gauge" as const, value: 6, max: 4, drawn: 1 },
    { mode: "gauge" as const, value: -1, max: 4, drawn: 0 },
    { mode: "gauge" as const, value: 3, max: 0, drawn: 0 },
    { mode: "count" as const, value: 3, max: 12, drawn: 0.25 },
    { mode: "count" as const, value: 15, max: 10, drawn: 1 },
    { mode: "count" as const, value: 3, max: 0, drawn: 0 },
  ])(
    "fills a $mode ring by value over max: $value of $max -> $drawn",
    ({ mode, value, max, drawn }) => {
      const { container } = render(<AnimatedRing mode={mode} value={value} max={max} size={100} />)
      const circumference = 2 * Math.PI * 46
      expect(numberAttr(readRing(container).progress!, "stroke-dashoffset")).toBeCloseTo(
        (1 - drawn) * circumference,
        6
      )
    }
  )

  it("fills a percent ring by its value regardless of max", () => {
    const { container } = render(<AnimatedRing value={40} max={4} size={100} />)
    expect(numberAttr(readRing(container).progress!, "stroke-dashoffset")).toBeCloseTo(
      0.6 * 2 * Math.PI * 46,
      6
    )
  })

  it("rounds the centre label of percent and count rings and keeps decimals on a gauge", () => {
    const percent = render(<AnimatedRing value={49.6} />)
    expect(readRing(percent.container).texts).toEqual(["50%"])
    percent.unmount()

    const count = render(<AnimatedRing mode="count" value={7.4} max={10} />)
    expect(readRing(count.container).texts).toEqual(["7"])
    count.unmount()

    const gauge = render(<AnimatedRing mode="gauge" value={3.456} max={5} />)
    expect(readRing(gauge.container).texts).toEqual(["3.5", "/ 5"])
    gauge.unmount()

    const precise = render(<AnimatedRing mode="gauge" value={3.456} max={5} fraction={2} />)
    expect(readRing(precise.container).texts).toEqual(["3.46", "/ 5"])
    precise.unmount()

    const whole = render(<AnimatedRing mode="gauge" value={3.456} max={5} fraction={0} />)
    expect(readRing(whole.container).texts).toEqual(["3", "/ 5"])
  })

  it("shows zero instead of a non-finite value", () => {
    const percent = render(<AnimatedRing value={Number.POSITIVE_INFINITY} />)
    expect(readRing(percent.container).texts).toEqual(["0%"])
    percent.unmount()

    const count = render(<AnimatedRing mode="count" value={Number.POSITIVE_INFINITY} max={10} />)
    expect(readRing(count.container).texts).toEqual(["0"])
    count.unmount()

    const gauge = render(<AnimatedRing mode="gauge" value={Number.NaN} max={0} />)
    expect(readRing(gauge.container).texts).toEqual(["0.0", "/ 0"])
  })

  it("shows the gauge maximum, with a decimal for the four-point scale only", () => {
    const four = render(<AnimatedRing mode="gauge" value={2} max={4} />)
    expect(readRing(four.container).texts).toEqual(["2.0", "/ 4.0"])
    four.unmount()

    const five = render(<AnimatedRing mode="gauge" value={2} max={5} />)
    expect(readRing(five.container).texts).toEqual(["2.0", "/ 5"])
    five.unmount()

    const hundred = render(<AnimatedRing mode="gauge" value={2} max={100} />)
    expect(readRing(hundred.container).texts).toEqual(["2.0", "/ 100"])
  })

  it("shows a maximum line only on a gauge", () => {
    const percent = render(<AnimatedRing value={5} max={4} />)
    expect(readRing(percent.container).texts).toHaveLength(1)
    percent.unmount()

    const count = render(<AnimatedRing mode="count" value={5} max={4} />)
    expect(readRing(count.container).texts).toHaveLength(1)
  })

  it("redraws the ring and its labels when the value, maximum, mode or fraction change", () => {
    const { container, rerender } = render(
      <AnimatedRing mode="gauge" value={1} max={4} size={100} fraction={1} />
    )
    const circumference = 2 * Math.PI * 46
    expect(readRing(container).texts).toEqual(["1.0", "/ 4.0"])
    expect(numberAttr(readRing(container).progress!, "stroke-dashoffset")).toBeCloseTo(
      0.75 * circumference,
      6
    )

    rerender(<AnimatedRing mode="gauge" value={2} max={4} size={100} fraction={1} />)
    expect(readRing(container).texts).toEqual(["2.0", "/ 4.0"])
    expect(numberAttr(readRing(container).progress!, "stroke-dashoffset")).toBeCloseTo(
      0.5 * circumference,
      6
    )

    rerender(<AnimatedRing mode="gauge" value={2} max={5} size={100} fraction={1} />)
    expect(readRing(container).texts).toEqual(["2.0", "/ 5"])
    expect(numberAttr(readRing(container).progress!, "stroke-dashoffset")).toBeCloseTo(
      0.6 * circumference,
      6
    )

    rerender(<AnimatedRing mode="gauge" value={2} max={5} size={100} fraction={2} />)
    expect(readRing(container).texts).toEqual(["2.00", "/ 5"])

    rerender(<AnimatedRing mode="percent" value={2} max={5} size={100} />)
    expect(readRing(container).texts).toEqual(["2%"])
    expect(numberAttr(readRing(container).progress!, "stroke-dashoffset")).toBeCloseTo(
      0.98 * circumference,
      6
    )
  })
})

describe("useAnimatedNumber", () => {
  it("formats the animated value with the requested fraction digits", () => {
    const { result } = renderHook(() => useAnimatedNumber(3.14159, 100, 2))
    expect(result.current).toBe("3.14")
  })

  it("defaults to whole numbers", () => {
    const { result } = renderHook(() => useAnimatedNumber(3.6, 100))
    expect(result.current).toBe("4")
  })

  it("follows a new target and a new number of digits", () => {
    const { result, rerender } = renderHook(
      ({ target, fraction }: { target: number; fraction: number }) =>
        useAnimatedNumber(target, 100, fraction),
      { initialProps: { target: 2.5, fraction: 1 } }
    )
    expect(result.current).toBe("2.5")

    rerender({ target: 4.25, fraction: 1 })
    expect(result.current).toBe("4.3")

    rerender({ target: 4.25, fraction: 2 })
    expect(result.current).toBe("4.25")
  })
})
