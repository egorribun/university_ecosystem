import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, screen } from "@testing-library/react"

import { ActivityTrendChart } from "@/features/activity/components/ActivityTrendChart"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

// See ActivityBarChart.test.tsx for the render-helper rationale. The trend chart
// needs >= 2 points to draw; fewer falls back to the empty state.

describe("ActivityTrendChart", () => {
  afterEach(() => {
    // Run before the shared setup hook changes i18next's language.  Leaving a
    // chart mounted lets that external-store notification target a detached
    // tree and React reports a late act warning.
    cleanup()
    vi.restoreAllMocks()
  })

  it("renders the trend svg + sr-only table with >= 2 points", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityTrendChart
          ariaLabel="Attendance trend"
          data={[
            { date: "2026-06-01", value: 80 },
            { date: "2026-06-02", value: 90 },
            { date: "2026-06-03", value: 85 },
          ]}
        />
      ),
      authProvider: false,
    })

    expect(screen.getByRole("img", { name: "Attendance trend" })).toBeInTheDocument()

    // sr-only <table>: 1 thead row + 1 row per point.
    expect(screen.getAllByRole("row")).toHaveLength(4)

    // Full ISO date is unique to the table's row header (the SVG x-axis renders
    // the truncated "MM-DD" form).
    expect(screen.getByText("2026-06-02")).toBeInTheDocument()

    // The table cell carries the raw value.
    expect(screen.getByText("90")).toBeInTheDocument()
  })

  it("applies formatDate to the labels when provided", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityTrendChart
          ariaLabel="Trend"
          formatDate={(d) => `D:${d.slice(-2)}`}
          data={[
            { date: "2026-06-01", value: 80 },
            { date: "2026-06-02", value: 90 },
            { date: "2026-06-03", value: 85 },
          ]}
        />
      ),
      authProvider: false,
    })

    // formatDate output appears in both the SVG x-axis and the sr-only table.
    expect(screen.getAllByText("D:01").length).toBeGreaterThanOrEqual(1)
  })

  it("keeps SVG and table identities unique for two points and repeated labels", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityTrendChart
          ariaLabel="Repeated trend"
          formatDate={() => "same"}
          data={[
            { date: "2026-06-01", value: 10 },
            { date: "2026-06-01", value: 11 },
          ]}
        />
      ),
      authProvider: false,
    })

    expect(screen.getByRole("img", { name: "Repeated trend" })).toBeInTheDocument()
    expect(screen.getAllByText("same")).toHaveLength(4)
    expect(screen.getAllByRole("row")).toHaveLength(3)
  })

  it("keeps the edge date labels inside the chart by anchoring them inwards", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityTrendChart
          ariaLabel="Anchored trend"
          formatDate={(d) => `day ${d.slice(-2)}`}
          data={[
            { date: "2026-06-01", value: 80 },
            { date: "2026-06-02", value: 90 },
            { date: "2026-06-03", value: 85 },
            { date: "2026-06-04", value: 70 },
          ]}
        />
      ),
      authProvider: false,
    })

    const chart = screen.getByRole("img", { name: "Anchored trend" })
    const anchorOf = (label: string) =>
      Array.from(chart.querySelectorAll("text"))
        .find((node) => node.textContent === label)
        ?.getAttribute("text-anchor")
    expect(anchorOf("day 01")).toBe("start")
    expect(anchorOf("day 03")).toBe("middle")
    expect(anchorOf("day 04")).toBe("end")
  })

  it("draws a fixed value domain instead of fitting the axis to the data", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityTrendChart
          ariaLabel="Share trend"
          valueDomain={[0, 100]}
          data={[
            { date: "2026-06-01", value: 33 },
            { date: "2026-06-02", value: 100 },
            { date: "2026-06-03", value: 67 },
          ]}
        />
      ),
      authProvider: false,
    })

    const axis = Array.from(
      screen.getByRole("img", { name: "Share trend" }).querySelectorAll("text[text-anchor='end']")
    )
      .map((node) => node.textContent)
      .filter((label) => /^\d+$/u.test(label ?? ""))
    expect(axis).toEqual(["0", "25", "50", "75", "100"])
  })

  it("lays the chart out in CSS pixels of its measured width so the labels keep their size", async () => {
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

    await renderWithRouter({
      ui: () => (
        <ActivityTrendChart
          ariaLabel="Measured trend"
          formatDate={(d) => `day ${d.slice(-2)}`}
          data={[
            { date: "2026-06-01", value: 80 },
            { date: "2026-06-02", value: 90 },
            { date: "2026-06-03", value: 85 },
            { date: "2026-06-04", value: 70 },
          ]}
        />
      ),
      authProvider: false,
    })
    const chart = screen.getByRole("img", { name: "Measured trend" })
    const labels = () =>
      Array.from(chart.querySelectorAll("text"))
        .map((node) => node.textContent ?? "")
        .filter((text) => text.startsWith("day "))

    act(() => report?.(296))
    expect(chart).toHaveAttribute("viewBox", "0 0 296 133")
    // A phone-wide chart has room for the edge dates only.
    expect(labels()).toEqual(["day 01", "day 04"])
    for (const node of chart.querySelectorAll("text")) {
      expect(node).toHaveAttribute("font-size", "11")
    }

    act(() => report?.(560))
    expect(chart).toHaveAttribute("viewBox", "0 0 560 252")
    expect(labels()).toEqual(["day 01", "day 03", "day 04"])
    vi.unstubAllGlobals()
  })

  it("renders the empty state (no svg) with fewer than 2 points", async () => {
    await renderWithRouter({
      ui: () => <ActivityTrendChart ariaLabel="Empty" data={[{ date: "2026-06-01", value: 1 }]} />,
      authProvider: false,
    })

    expect(screen.queryByRole("img")).not.toBeInTheDocument()
  })

  it("uses the constant-value padding fallback and full-motion transition path", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: false,
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList)

    await renderWithRouter({
      ui: () => (
        <ActivityTrendChart
          ariaLabel="Constant trend"
          data={[
            { date: "2026-06-01", value: 5 },
            { date: "2026-06-02", value: 5 },
          ]}
        />
      ),
      authProvider: false,
    })

    expect(screen.getByRole("img", { name: "Constant trend" })).toBeInTheDocument()
  })

  it("uses the reduced-motion transition values when the preference is enabled", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList)

    await renderWithRouter({
      ui: () => (
        <ActivityTrendChart
          ariaLabel="Reduced trend"
          data={[
            { date: "2026-06-01", value: 2 },
            { date: "2026-06-02", value: 3 },
          ]}
        />
      ),
      authProvider: false,
    })

    expect(screen.getByRole("img", { name: "Reduced trend" })).toBeInTheDocument()
  })

  it("handles a zero-span valueDomain safely via the ySpan fallback", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityTrendChart
          ariaLabel="Zero-span trend"
          valueDomain={[5, 5]}
          data={[
            { date: "2026-06-01", value: 5 },
            { date: "2026-06-02", value: 5 },
          ]}
        />
      ),
      authProvider: false,
    })

    const chart = screen.getByRole("img", { name: "Zero-span trend" })
    expect(chart).toBeInTheDocument()
    const polyline = chart.querySelector("polyline")
    expect(polyline?.getAttribute("points")).not.toContain("NaN")
  })
})
