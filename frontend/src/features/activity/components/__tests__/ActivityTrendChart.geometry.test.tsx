import { act, render } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ActivityTrendChart } from "../ActivityTrendChart"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

type Props = React.ComponentProps<typeof ActivityTrendChart>

beforeEach(() => {
  mockReducedMotionMatchMedia()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderChart(props: Props, requestedNamespaces?: string[]) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en", requestedNamespaces })
  const wrap = (next: Props) => (
    <I18nextProvider i18n={i18n}>
      <LazyMotion features={domAnimation}>
        <ActivityTrendChart {...next} />
      </LazyMotion>
    </I18nextProvider>
  )
  const view = render(wrap(props))
  return { ...view, rerenderChart: (next: Props) => view.rerender(wrap(next)) }
}

const pairs = (points: string | null) =>
  (points ?? "").split(" ").map((pair) => pair.split(",").map(Number))

function read(container: HTMLElement) {
  const svg = container.querySelector("svg")!
  const texts = Array.from(svg.querySelectorAll("text"))
  return {
    svg,
    lines: Array.from(svg.querySelectorAll("line")),
    area: svg.querySelector("path")!,
    polyline: svg.querySelector("polyline")!,
    yTexts: texts.filter(
      (node) => node.getAttribute("text-anchor") === "end" && /^\d+$/u.test(node.textContent ?? "")
    ),
    xTexts: texts.filter((node) => !/^\d+$/u.test(node.textContent ?? "")),
  }
}

function stubResizeObserver() {
  let report: ((width: number) => void) | undefined
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        report = (width) =>
          callback(
            [{ contentRect: { width } } as ResizeObserverEntry],
            this as unknown as ResizeObserver
          )
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  return (width: number) => act(() => report?.(width))
}

const SHARE_SERIES = [
  { date: "2026-06-01", value: 0 },
  { date: "2026-06-02", value: 50 },
  { date: "2026-06-03", value: 100 },
]

describe("ActivityTrendChart geometry", () => {
  it("plots each value inside the padded plot area of the unmeasured 400 x 180 chart", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES,
      valueDomain: [0, 100],
    })
    const { svg, polyline, area } = read(container)

    expect(svg).toHaveAttribute("viewBox", "0 0 400 180")
    // plot area: x from 36 to 388, y from 12 (top) to 152 (bottom)
    expect(polyline).toHaveAttribute("points", "36,152 212,82 388,12")
    expect(area).toHaveAttribute("d", "M36,152 L36,152 212,82 388,12 L388,152 Z")
  })

  it("draws a grid line and a rounded axis label at every quarter of the value axis", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: [
        { date: "2026-06-01", value: 0 },
        { date: "2026-06-02", value: 5 },
        { date: "2026-06-03", value: 10 },
      ],
      valueDomain: [0, 10],
    })
    const { lines, yTexts } = read(container)

    expect(lines).toHaveLength(5)
    expect(lines.map((line) => line.getAttribute("y1"))).toEqual(["152", "117", "82", "47", "12"])
    expect(lines.map((line) => line.getAttribute("y2"))).toEqual(["152", "117", "82", "47", "12"])
    for (const line of lines) {
      expect(line).toHaveAttribute("x1", "36")
      expect(line).toHaveAttribute("x2", "388")
    }

    // 0, 2.5, 5, 7.5, 10 rounded; each label sits 4px under its grid line, 6px left of the plot
    expect(yTexts.map((node) => node.textContent)).toEqual(["0", "3", "5", "8", "10"])
    expect(yTexts.map((node) => node.getAttribute("y"))).toEqual(["156", "121", "86", "51", "16"])
    for (const node of yTexts) expect(node).toHaveAttribute("x", "30")
  })

  it("fits the axis to the data with a tenth of head-room when no domain is given", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: [
        { date: "2026-06-01", value: 80 },
        { date: "2026-06-02", value: 90 },
        { date: "2026-06-03", value: 85 },
      ],
    })
    const { polyline, yTexts } = read(container)

    // head-room of 1 on a span of 10 -> axis from 79 to 91
    expect(yTexts.map((node) => node.textContent)).toEqual(["79", "82", "85", "88", "91"])
    const [first, middle, last] = pairs(polyline.getAttribute("points"))
    expect(first![0]).toBe(36)
    expect(first![1]).toBeCloseTo(152 - (1 / 12) * 140, 6)
    expect(middle![0]).toBe(212)
    expect(middle![1]).toBeCloseTo(152 - (11 / 12) * 140, 6)
    expect(last![0]).toBe(388)
    expect(last![1]).toBeCloseTo(152 - (6 / 12) * 140, 6)
  })

  it("never lets the fitted axis start below zero", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: [
        { date: "2026-06-01", value: 0 },
        { date: "2026-06-02", value: 1 },
        { date: "2026-06-03", value: 2 },
      ],
    })
    // head-room 0.2 would put the axis at -1: it stays at 0 and ends at ceil(2.2)
    expect(read(container).yTexts.map((node) => node.textContent)).toEqual([
      "0",
      "1",
      "2",
      "2",
      "3",
    ])
  })

  it("gives a flat series a head-room of five", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: [
        { date: "2026-06-01", value: 70 },
        { date: "2026-06-02", value: 70 },
        { date: "2026-06-03", value: 70 },
      ],
    })
    const { yTexts, polyline } = read(container)
    expect(yTexts.map((node) => node.textContent)).toEqual(["65", "68", "70", "73", "75"])
    // the flat line runs through the middle of the plot
    expect(pairs(polyline.getAttribute("points")).map(([, y]) => y)).toEqual([82, 82, 82])
  })

  it("draws a fixed domain of zero height without dividing by zero", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: [
        { date: "2026-06-01", value: 5 },
        { date: "2026-06-02", value: 5 },
      ],
      valueDomain: [5, 5],
    })
    expect(read(container).polyline).toHaveAttribute("points", "36,152 388,152")
  })

  it("scales the plot with a custom height", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES,
      valueDomain: [0, 100],
      height: 100,
    })
    const { svg, polyline, xTexts } = read(container)

    // plot height 100 - 12 - 28 = 60: bottom at 72
    expect(svg).toHaveAttribute("viewBox", "0 0 400 100")
    expect(polyline).toHaveAttribute("points", "36,72 212,42 388,12")
    expect(xTexts.map((node) => node.getAttribute("y"))).toEqual(["94", "94", "94"])
  })

  it("labels the first, middle and last date, each anchored towards the plot", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES,
      valueDomain: [0, 100],
    })
    const { xTexts } = read(container)

    expect(xTexts.map((node) => node.textContent)).toEqual(["06-01", "06-02", "06-03"])
    expect(xTexts.map((node) => node.getAttribute("x"))).toEqual(["36", "212", "388"])
    expect(xTexts.map((node) => node.getAttribute("text-anchor"))).toEqual([
      "start",
      "middle",
      "end",
    ])
    // 6px above the bottom edge of the chart
    expect(xTexts.map((node) => node.getAttribute("y"))).toEqual(["174", "174", "174"])
  })

  it("labels a series of two points once at each end", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES.slice(0, 2),
      valueDomain: [0, 100],
    })
    const { xTexts, polyline } = read(container)

    expect(polyline).toHaveAttribute("points", "36,152 388,82")
    expect(xTexts.map((node) => node.textContent)).toEqual(["06-01", "06-02"])
    expect(xTexts.map((node) => node.getAttribute("text-anchor"))).toEqual(["start", "end"])
  })

  it("picks the middle label by index, the upper one for an even count", () => {
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: [
        { date: "2026-06-01", value: 1 },
        { date: "2026-06-02", value: 2 },
        { date: "2026-06-03", value: 3 },
        { date: "2026-06-04", value: 4 },
      ],
      valueDomain: [0, 4],
    })
    expect(read(container).xTexts.map((node) => node.textContent)).toEqual([
      "06-01",
      "06-03",
      "06-04",
    ])
  })

  it("formats the labels with the given formatter and falls back to the raw date tail", () => {
    const { container, rerenderChart } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES,
      formatDate: (date) => `<${date}>`,
    })
    expect(read(container).xTexts.map((node) => node.textContent)).toEqual([
      "<2026-06-01>",
      "<2026-06-02>",
      "<2026-06-03>",
    ])

    rerenderChart({ ariaLabel: "Trend", data: SHARE_SERIES, formatDate: () => "" })
    expect(read(container).xTexts.map((node) => node.textContent)).toEqual(["", "", ""])
  })

  it("drops the middle label below 360px so the edge labels do not collide", () => {
    const report = stubResizeObserver()
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES,
      valueDomain: [0, 100],
    })

    report(359)
    expect(read(container).xTexts.map((node) => node.textContent)).toEqual(["06-01", "06-03"])

    report(360)
    expect(read(container).xTexts.map((node) => node.textContent)).toEqual([
      "06-01",
      "06-02",
      "06-03",
    ])
  })

  it("lays the plot out in the measured width and keeps the aspect ratio", () => {
    const report = stubResizeObserver()
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES,
      valueDomain: [0, 100],
    })

    report(296)
    const { svg, polyline, area, lines } = read(container)
    // height 180 * 296 / 400 = 133.2 -> 133; plot 296 - 48 = 248 wide, 133 - 40 = 93 high
    expect(svg).toHaveAttribute("viewBox", "0 0 296 133")
    expect(polyline).toHaveAttribute("points", "36,105 160,58.5 284,12")
    expect(area).toHaveAttribute("d", "M36,105 L36,105 160,58.5 284,12 L284,105 Z")
    expect(lines[0]).toHaveAttribute("x2", "284")
  })

  it("keeps a plot of at least one pixel on a very narrow card", () => {
    const report = stubResizeObserver()
    const { container } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES,
      valueDomain: [0, 100],
    })

    report(40)
    // 40 - 48 and 18 - 40 are negative: the plot is one pixel wide and one pixel high
    expect(read(container).polyline).toHaveAttribute("points", "36,13 36.5,12.5 37,12")
    expect(read(container).xTexts.map((node) => node.textContent)).toEqual(["06-01", "06-03"])
  })

  it("redraws when the data, the formatter or the domain change", () => {
    const { container, rerenderChart } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES,
      valueDomain: [0, 100],
    })
    expect(read(container).polyline).toHaveAttribute("points", "36,152 212,82 388,12")

    rerenderChart({ ariaLabel: "Trend", data: SHARE_SERIES, valueDomain: [0, 200] })
    expect(read(container).polyline).toHaveAttribute("points", "36,152 212,117 388,82")

    rerenderChart({
      ariaLabel: "Trend",
      data: [
        { date: "2026-06-01", value: 0 },
        { date: "2026-06-02", value: 100 },
      ],
      valueDomain: [0, 200],
    })
    expect(read(container).polyline).toHaveAttribute("points", "36,152 388,82")

    rerenderChart({
      ariaLabel: "Trend",
      data: [
        { date: "2026-06-01", value: 0 },
        { date: "2026-06-02", value: 100 },
      ],
      valueDomain: [0, 200],
      formatDate: () => "day",
    })
    expect(read(container).xTexts.map((node) => node.textContent)).toEqual(["day", "day"])
  })

  it("paints the line and the area with the given colour, the attendance accent by default", () => {
    const { container, rerenderChart } = renderChart({ ariaLabel: "Trend", data: SHARE_SERIES })
    expect(read(container).polyline).toHaveAttribute("stroke", "var(--activity-present-accent)")
    expect(read(container).area).toHaveAttribute("fill", "var(--activity-present-accent)")

    rerenderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES,
      colorVar: "var(--activity-grade-accent)",
    })
    expect(read(container).polyline).toHaveAttribute("stroke", "var(--activity-grade-accent)")
    expect(read(container).area).toHaveAttribute("fill", "var(--activity-grade-accent)")
  })
})

describe("ActivityTrendChart motion", () => {
  it("draws the trend line at once for a user who prefers reduced motion", () => {
    const { container } = renderChart({ ariaLabel: "Trend", data: SHARE_SERIES })
    expect(read(container).polyline).not.toHaveAttribute("stroke-dasharray")
  })

  it("starts the trend line undrawn when motion is welcome", () => {
    vi.restoreAllMocks()
    const { container } = renderChart({ ariaLabel: "Trend", data: SHARE_SERIES })
    expect(read(container).polyline).toHaveAttribute("stroke-dasharray", "0 1")
  })
})

describe("ActivityTrendChart texts", () => {
  it("titles the chart and the table columns from the activity namespace", () => {
    const requested: string[] = []
    const { container, getByText } = renderChart(
      { ariaLabel: "Trend", data: SHARE_SERIES },
      requested
    )

    expect(requested).toContain("activity")
    expect(getByText("Registration rate trend")).toBeInTheDocument()
    expect(
      Array.from(container.querySelectorAll("th[scope='col']")).map((th) => th.textContent)
    ).toEqual(["Date", "Value"])
  })

  it.each([[[]], [[{ date: "2026-06-01", value: 3 }]]])(
    "explains that %j is not enough to draw a chart",
    (data) => {
      const requested: string[] = []
      const { container, getByText } = renderChart({ ariaLabel: "Trend", data }, requested)

      expect(requested).toContain("activity")
      expect(getByText("Not enough data to display chart")).toBeInTheDocument()
      expect(container.querySelector("svg")).toBeNull()
    }
  )

  it("draws as soon as there are two points", () => {
    const { container, queryByText } = renderChart({
      ariaLabel: "Trend",
      data: SHARE_SERIES.slice(0, 2),
    })
    expect(container.querySelector("svg")).not.toBeNull()
    expect(queryByText("Not enough data to display chart")).not.toBeInTheDocument()
  })
})
