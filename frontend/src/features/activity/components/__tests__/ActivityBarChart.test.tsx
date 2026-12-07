import { describe, expect, it, vi } from "vitest"
import { act, screen } from "@testing-library/react"

import { ActivityBarChart } from "@/features/activity/components/ActivityBarChart"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

// First render tests for features/activity/components (0 tests before this).
// Mounted via renderWithRouter — supplies LanguageProvider (useTranslation) +
// LazyMotion (framer-motion `m.*`), which these charts need. authProvider:false
// skips the real AuthProvider's useProfileSync /users/me fetch (the charts read
// no auth). Assertions target the a11y surface (role="img" + the passed
// ariaLabel, the sr-only <table>) so they're independent of which i18n namespace
// is loaded in the test env.

describe("ActivityBarChart", () => {
  it("renders the chart svg + sr-only data table when data is present", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityBarChart
          ariaLabel="Grades by subject"
          data={[
            { label: "Math", value: 4.5, max: 5 },
            { label: "Physics", value: 3 },
          ]}
        />
      ),
      authProvider: false,
    })

    // SVG carries role="img" + the ariaLabel.
    expect(screen.getByRole("img", { name: "Grades by subject" })).toBeInTheDocument()

    // sr-only <table> mirror: 1 thead row + 1 row per datum.
    expect(screen.getAllByRole("row")).toHaveLength(3)

    // Value cell formatted with max ("x.x / max") — spaced form is unique to
    // the table (the SVG renders the no-space "4.5/5" variant).
    expect(screen.getByText("4.5 / 5")).toBeInTheDocument()
  })

  it("keeps the full subject name as a tooltip on a truncated label", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityBarChart
          ariaLabel="Long subjects"
          data={[
            { label: "Differential equations", value: 4, max: 5 },
            { label: "History", value: 3, max: 5 },
          ]}
        />
      ),
      authProvider: false,
    })

    const chart = screen.getByRole("img", { name: "Long subjects" })
    const titles = Array.from(chart.querySelectorAll("text > title")).map(
      (node) => node.textContent
    )
    expect(titles).toEqual(["Differential equations"])
    expect(chart.textContent).toContain("Differenti…")
  })

  it("keeps the chart text within the shipped Onest weights", async () => {
    await renderWithRouter({
      ui: () => (
        <ActivityBarChart ariaLabel="Weights" data={[{ label: "Math", value: 4, max: 5 }]} />
      ),
      authProvider: false,
    })

    const weights = Array.from(
      screen.getByRole("img", { name: "Weights" }).querySelectorAll("text[font-weight]")
    ).map((node) => Number(node.getAttribute("font-weight")))
    expect(weights.length).toBeGreaterThan(0)
    expect(weights.every((weight) => weight <= 600)).toBe(true)
  })

  it("follows its measured width so the bars and labels keep their size", async () => {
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
        <ActivityBarChart ariaLabel="Measured bars" data={[{ label: "Math", value: 4, max: 5 }]} />
      ),
      authProvider: false,
    })
    const chart = screen.getByRole("img", { name: "Measured bars" })

    act(() => report?.(296))
    expect(chart).toHaveAttribute("viewBox", "0 0 296 40")
    // label 80 + value 40 + padding 16 leave 160 px of track.
    expect(chart.querySelector("rect")).toHaveAttribute("width", "160")
    vi.unstubAllGlobals()
  })

  it("keeps its last measured width while it is hidden and measures 0 wide", async () => {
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
        <ActivityBarChart ariaLabel="Hidden bars" data={[{ label: "Math", value: 4, max: 5 }]} />
      ),
      authProvider: false,
    })
    const chart = screen.getByRole("img", { name: "Hidden bars" })

    act(() => report?.(296))
    // A collapsed tab or a display:none card reports a zero-width box.
    act(() => report?.(0))
    expect(chart).toHaveAttribute("viewBox", "0 0 296 40")
    expect(chart.querySelector("rect")).toHaveAttribute("width", "160")
    vi.unstubAllGlobals()
  })

  it("renders the empty state (no svg, no table) when data is empty", async () => {
    await renderWithRouter({
      ui: () => <ActivityBarChart ariaLabel="Empty" data={[]} />,
      authProvider: false,
    })

    expect(screen.queryByRole("img")).not.toBeInTheDocument()
    expect(screen.queryByRole("table")).not.toBeInTheDocument()
  })
})
