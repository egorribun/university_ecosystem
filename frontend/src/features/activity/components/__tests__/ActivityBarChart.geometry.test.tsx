import { act, render, waitFor } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ActivityBarChart } from "../ActivityBarChart"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

// Reduced motion makes the bars start at their final width, so their length can be read
// from the DOM without waiting for the animation.
beforeEach(() => {
  mockReducedMotionMatchMedia()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderChart(ui: React.ReactElement, requestedNamespaces?: string[]) {
  const i18n = createLazyI18n({ activity: enActivity }, { language: "en", requestedNamespaces })
  const wrap = (chart: React.ReactElement) => (
    <I18nextProvider i18n={i18n}>
      <LazyMotion features={domAnimation}>{chart}</LazyMotion>
    </I18nextProvider>
  )
  const view = render(wrap(ui))
  return { ...view, rerenderChart: (chart: React.ReactElement) => view.rerender(wrap(chart)) }
}

function readChart(container: HTMLElement) {
  const svg = container.querySelector("svg")!
  const groups = Array.from(svg.querySelectorAll("g"))
  return {
    svg,
    rows: groups.map((group) => {
      const [labelText, valueText] = Array.from(group.querySelectorAll("text"))
      const [track, bar] = Array.from(group.querySelectorAll("rect"))
      return { group, labelText, valueText, track, bar }
    }),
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

describe("ActivityBarChart geometry", () => {
  it("lays the rows out at the unmeasured width: label column, track and value column", () => {
    const { container } = renderChart(
      <ActivityBarChart
        ariaLabel="Grades"
        data={[
          { label: "Math", value: 4, max: 5 },
          { label: "Physics", value: 2.5 },
        ]}
      />
    )
    const { svg, rows } = readChart(container)

    // 8 + 2 rows of 24 + 1 gap of 8 + 8
    expect(svg).toHaveAttribute("viewBox", "0 0 400 72")
    expect(rows).toHaveLength(2)

    const [first, second] = rows
    // Label column ends 8px before the track; text sits on the middle of the row.
    expect(first!.labelText).toHaveAttribute("x", "80")
    expect(first!.labelText).toHaveAttribute("y", "24")
    expect(second!.labelText).toHaveAttribute("y", "56")

    // Track: after the 8px padding and the 80px label column; 400 - 8 - 80 - 40 - 8 wide.
    for (const [row, y] of [
      [first!, "8"],
      [second!, "40"],
    ] as const) {
      expect(row.track).toHaveAttribute("x", "88")
      expect(row.track).toHaveAttribute("y", y)
      expect(row.track).toHaveAttribute("width", "264")
      expect(row.track).toHaveAttribute("height", "24")
      expect(row.bar).toHaveAttribute("x", "88")
      expect(row.bar).toHaveAttribute("y", y)
      expect(row.bar).toHaveAttribute("height", "24")
    }

    // Value text: 8px after the track's end (88 + 264).
    expect(first!.valueText).toHaveAttribute("x", "360")
    expect(first!.valueText).toHaveAttribute("y", "24")
    expect(second!.valueText).toHaveAttribute("y", "56")
  })

  it("scales each bar to its share of the largest maximum", () => {
    const { container } = renderChart(
      <ActivityBarChart
        ariaLabel="Grades"
        data={[
          { label: "Math", value: 4, max: 5 },
          { label: "Physics", value: 2.5 },
          { label: "Art", value: 5 },
        ]}
      />
    )
    const widths = readChart(container).rows.map((row) => row.bar!.getAttribute("width"))

    // 264px of track for a value of 5: 4/5 -> 211.2, 2.5/5 -> 132, 5/5 -> 264
    expect(widths.map((width) => Number.parseFloat(width ?? ""))).toEqual([
      expect.closeTo(211.2, 6),
      132,
      264,
    ])
  })

  it("uses at least one as the scale so small values do not fill the track", () => {
    const { container } = renderChart(
      <ActivityBarChart ariaLabel="Grades" data={[{ label: "Math", value: 0.5 }]} />
    )
    expect(readChart(container).rows[0]!.bar).toHaveAttribute("width", "132px")
  })

  it("keeps a visible two pixel sliver for zero, negative and non-finite values", () => {
    const { container } = renderChart(
      <ActivityBarChart
        ariaLabel="Grades"
        data={[
          { label: "Zero", value: 0, max: 5 },
          { label: "Negative", value: -3, max: 5 },
          { label: "Missing", value: Number.NaN, max: 5 },
          { label: "Tiny", value: 0.01, max: 5 },
        ]}
      />
    )
    expect(readChart(container).rows.map((row) => row.bar!.getAttribute("width"))).toEqual([
      "2px",
      "2px",
      "2px",
      "2px",
    ])
  })

  it("ignores a non-finite maximum when scaling", () => {
    const { container } = renderChart(
      <ActivityBarChart
        ariaLabel="Grades"
        data={[
          { label: "Math", value: 0.5, max: Number.NaN },
          { label: "Physics", value: 1 },
        ]}
      />
    )
    // the largest usable maximum is Physics' own value (1): 0.5 -> half the 264px track
    expect(readChart(container).rows.map((row) => row.bar!.getAttribute("width"))).toEqual([
      "132px",
      "264px",
    ])
  })

  it("sizes the viewBox to the number of rows", () => {
    const { container } = renderChart(
      <ActivityBarChart
        ariaLabel="Grades"
        data={[
          { label: "A", value: 1 },
          { label: "B", value: 1 },
          { label: "C", value: 1 },
        ]}
      />
    )
    // 8 + 3 * 24 + 2 * 8 + 8
    expect(container.querySelector("svg")).toHaveAttribute("viewBox", "0 0 400 104")
  })

  it("never lets the track shrink below one pixel on a very narrow card", async () => {
    const report = stubResizeObserver()
    const { container } = renderChart(
      <ActivityBarChart ariaLabel="Grades" data={[{ label: "Math", value: 4, max: 5 }]} />
    )

    report(100)
    const { svg, rows } = readChart(container)
    expect(svg).toHaveAttribute("viewBox", "0 0 100 40")
    expect(rows[0]!.track).toHaveAttribute("width", "1")
    // 4/5 of one pixel is less than the two pixel minimum
    await waitFor(() => expect(readChart(container).rows[0]!.bar).toHaveAttribute("width", "2px"))
  })

  it("moves the value text and the bar with the measured width", async () => {
    const report = stubResizeObserver()
    const { container } = renderChart(
      <ActivityBarChart ariaLabel="Grades" data={[{ label: "Math", value: 4, max: 5 }]} />
    )

    report(296)
    const { rows } = readChart(container)
    // track: 296 - 136 = 160 wide, from x = 88; the value text sits 8px after it
    expect(rows[0]!.track).toHaveAttribute("width", "160")
    expect(rows[0]!.valueText).toHaveAttribute("x", "256")
    await waitFor(() => expect(readChart(container).rows[0]!.bar).toHaveAttribute("width", "128px"))
  })

  it("redraws the bars when the data changes", async () => {
    const { container, rerenderChart } = renderChart(
      <ActivityBarChart ariaLabel="Grades" data={[{ label: "Math", value: 2, max: 4 }]} />
    )
    expect(readChart(container).rows[0]!.bar).toHaveAttribute("width", "132px")

    rerenderChart(
      <ActivityBarChart ariaLabel="Grades" data={[{ label: "Math", value: 1, max: 4 }]} />
    )
    await waitFor(() => expect(readChart(container).rows[0]!.bar).toHaveAttribute("width", "66px"))
  })

  it("truncates only labels longer than ten characters", () => {
    const { container } = renderChart(
      <ActivityBarChart
        ariaLabel="Grades"
        data={[
          { label: "Algorithms", value: 1 },
          { label: "Mathematics", value: 1 },
        ]}
      />
    )
    const { rows } = readChart(container)
    const visibleText = (text: Element) =>
      Array.from(text.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent)
        .join("")
    expect(visibleText(rows[0]!.labelText!)).toBe("Algorithms")
    expect(rows[0]!.labelText!.querySelector("title")).toBeNull()
    expect(visibleText(rows[1]!.labelText!)).toBe("Mathematic…")
    expect(rows[1]!.labelText!.querySelector("title")!.textContent).toBe("Mathematics")
  })

  it("prints the grade with its maximum when there is one, and alone otherwise", () => {
    const { container } = renderChart(
      <ActivityBarChart
        ariaLabel="Grades"
        data={[
          { label: "Math", value: 4, max: 5 },
          { label: "Physics", value: 3 },
          { label: "Art", value: 2, max: 0 },
        ]}
      />
    )
    expect(readChart(container).rows.map((row) => row.valueText!.textContent)).toEqual([
      "4.0/5",
      "3.0",
      "2.0",
    ])
    const cells = Array.from(container.querySelectorAll("td")).map((cell) => cell.textContent)
    expect(cells).toEqual(["4.0 / 5", "3.0", "2.0"])
  })

  it("paints the bars with the given colour, the grade accent by default", () => {
    const { container, rerenderChart } = renderChart(
      <ActivityBarChart ariaLabel="Grades" data={[{ label: "Math", value: 4, max: 5 }]} />
    )
    expect(readChart(container).rows[0]!.bar).toHaveAttribute(
      "fill",
      "var(--activity-grade-accent)"
    )

    rerenderChart(
      <ActivityBarChart
        ariaLabel="Grades"
        colorVar="var(--activity-present-accent)"
        data={[{ label: "Math", value: 4, max: 5 }]}
      />
    )
    expect(readChart(container).rows[0]!.bar).toHaveAttribute(
      "fill",
      "var(--activity-present-accent)"
    )
  })

  it("starts the bars at zero width when the user accepts motion", () => {
    vi.restoreAllMocks()
    const { container } = renderChart(
      <ActivityBarChart ariaLabel="Grades" data={[{ label: "Math", value: 4, max: 5 }]} />
    )
    expect(readChart(container).rows[0]!.bar).toHaveAttribute("width", "0px")
  })
})

describe("ActivityBarChart texts", () => {
  it("names the chart and the table columns from the activity namespace", () => {
    const requested: string[] = []
    const { container, getByText } = renderChart(
      <ActivityBarChart ariaLabel="Grades" data={[{ label: "Math", value: 4, max: 5 }]} />,
      requested
    )

    expect(requested).toContain("activity")
    expect(getByText("Grades by subject")).toBeInTheDocument()
    expect(
      Array.from(container.querySelectorAll("th[scope='col']")).map((th) => th.textContent)
    ).toEqual(["Subject", "Value"])
  })

  it("prefers an explicit title over the default heading", () => {
    const { getByText, queryByText } = renderChart(
      <ActivityBarChart
        ariaLabel="Grades"
        title="Custom title"
        data={[{ label: "Math", value: 4, max: 5 }]}
      />
    )
    expect(getByText("Custom title")).toBeInTheDocument()
    expect(queryByText("Grades by subject")).not.toBeInTheDocument()
  })

  it("explains an empty chart", () => {
    const requested: string[] = []
    const { getByText, container } = renderChart(
      <ActivityBarChart ariaLabel="Grades" data={[]} />,
      requested
    )
    expect(requested).toContain("activity")
    expect(getByText("Not enough data to display chart")).toBeInTheDocument()
    expect(container.querySelector("svg")).toBeNull()
  })
})
