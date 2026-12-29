// Behavioral tests for useMediaQuery shared store lifecycle, silent refresh, and WeakMap isolation.
import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import useMediaQuery from "@/hooks/useMediaQuery"
import { createControllableMatchMedia } from "@/tests/helpers/matchMedia"

function MediaProbe({ query, testId }: { query: string; testId: string }) {
  const matches = useMediaQuery(query)
  return <span data-testid={testId}>{String(matches)}</span>
}

let savedMatchMedia: typeof window.matchMedia

beforeEach(() => {
  savedMatchMedia = window.matchMedia
})

afterEach(() => {
  cleanup()
  window.matchMedia = savedMatchMedia
})

describe("useMediaQuery shared store lifecycle", () => {
  it("shares one store across sequential mounts, keeps remaining subscriber live, and evicts on final unmount", () => {
    const query = "(min-width: 768px)"
    const controller = createControllableMatchMedia({ [query]: false })
    window.matchMedia = controller.matchMedia

    const viewA = render(<MediaProbe query={query} testId="sub-a" />)
    expect(screen.getByTestId("sub-a")).toHaveTextContent("false")

    const firstMql = controller.latestFor(query)
    expect(firstMql.listenerCount).toBe(1)
    expect(firstMql.addCount).toBe(1)
    expect(firstMql.removeCount).toBe(0)

    const viewB = render(<MediaProbe query={query} testId="sub-b" />)
    expect(screen.getByTestId("sub-b")).toHaveTextContent("false")
    expect(firstMql.listenerCount).toBe(1)
    expect(firstMql.addCount).toBe(1)

    act(() => {
      firstMql.fireChange(true)
    })
    expect(screen.getByTestId("sub-a")).toHaveTextContent("true")
    expect(screen.getByTestId("sub-b")).toHaveTextContent("true")

    act(() => {
      firstMql.fireChange(false)
    })
    expect(screen.getByTestId("sub-a")).toHaveTextContent("false")
    expect(screen.getByTestId("sub-b")).toHaveTextContent("false")

    viewA.unmount()
    expect(firstMql.listenerCount).toBe(1)
    expect(firstMql.removeCount).toBe(0)

    act(() => {
      firstMql.fireChange(true)
    })
    expect(screen.getByTestId("sub-b")).toHaveTextContent("true")

    viewB.unmount()
    expect(firstMql.listenerCount).toBe(0)
    expect(firstMql.removeCount).toBe(1)

    const viewC = render(<MediaProbe query={query} testId="sub-c" />)
    expect(screen.getByTestId("sub-c")).toHaveTextContent("false")

    const secondMql = controller.latestFor(query)
    expect(secondMql).not.toBe(firstMql)
    expect(secondMql.listenerCount).toBe(1)
    expect(firstMql.listenerCount).toBe(0)

    const viewD = render(<MediaProbe query={query} testId="sub-d" />)
    expect(secondMql.listenerCount).toBe(1)
    expect(screen.getByTestId("sub-d")).toHaveTextContent("false")

    act(() => {
      firstMql.fireChange(true)
    })
    expect(screen.getByTestId("sub-c")).toHaveTextContent("false")
    expect(screen.getByTestId("sub-d")).toHaveTextContent("false")

    act(() => {
      secondMql.fireChange(true)
    })
    expect(screen.getByTestId("sub-c")).toHaveTextContent("true")
    expect(screen.getByTestId("sub-d")).toHaveTextContent("true")

    viewD.unmount()
    expect(secondMql.listenerCount).toBe(1)
    viewC.unmount()
    expect(secondMql.listenerCount).toBe(0)
    expect(secondMql.removeCount).toBe(1)
  })

  it("refreshes snapshot and notifies already-mounted subscribers when matches flips silently before a new mount", () => {
    const query = "(prefers-reduced-motion: reduce)"
    const controller = createControllableMatchMedia({ [query]: false })
    window.matchMedia = controller.matchMedia

    render(<MediaProbe query={query} testId="sub-a" />)
    expect(screen.getByTestId("sub-a")).toHaveTextContent("false")

    const unchangedMount = render(<MediaProbe query={query} testId="sub-unchanged" />)
    expect(screen.getByTestId("sub-unchanged")).toHaveTextContent("false")
    expect(controller.callsByQuery(query)).toBe(1)
    unchangedMount.unmount()

    const sharedMql = controller.latestFor(query)
    sharedMql.setMatchesSilently(true)
    expect(screen.getByTestId("sub-a")).toHaveTextContent("false")

    render(<MediaProbe query={query} testId="sub-b" />)
    expect(controller.callsByQuery(query)).toBe(1)
    expect(screen.getByTestId("sub-b")).toHaveTextContent("true")
    expect(screen.getByTestId("sub-a")).toHaveTextContent("true")

    sharedMql.setMatchesSilently(false)
    render(<MediaProbe query={query} testId="sub-c" />)
    expect(controller.callsByQuery(query)).toBe(1)
    expect(screen.getByTestId("sub-a")).toHaveTextContent("false")
    expect(screen.getByTestId("sub-b")).toHaveTextContent("false")
    expect(screen.getByTestId("sub-c")).toHaveTextContent("false")
  })

  it("handles simultaneous initial mounts, preserves the registered store on partial unmount, and cleans up completely", () => {
    const query = "(min-width: 1024px)"
    const controller = createControllableMatchMedia({ [query]: false })
    window.matchMedia = controller.matchMedia

    const SimultaneousHost = ({
      showA,
      showB,
      showC,
    }: {
      showA: boolean
      showB: boolean
      showC: boolean
    }) => (
      <div>
        {showA && <MediaProbe query={query} testId="sim-a" />}
        {showB && <MediaProbe query={query} testId="sim-b" />}
        {showC && <MediaProbe query={query} testId="sim-c" />}
      </div>
    )

    const { rerender } = render(<SimultaneousHost showA showB showC={false} />)
    expect(screen.getByTestId("sim-a")).toHaveTextContent("false")
    expect(screen.getByTestId("sim-b")).toHaveTextContent("false")

    const initialEntries = [...controller.entriesFor(query)]
    expect(initialEntries.length).toBeGreaterThanOrEqual(1)

    act(() => {
      for (const entry of initialEntries) entry.fireChange(true)
    })
    expect(screen.getByTestId("sim-a")).toHaveTextContent("true")
    expect(screen.getByTestId("sim-b")).toHaveTextContent("true")

    // Unmount B first: A's store remains registered in byQuery and must not be evicted by B.
    rerender(<SimultaneousHost showA showB={false} showC={false} />)
    act(() => {
      initialEntries[0]!.fireChange(false)
    })
    expect(screen.getByTestId("sim-a")).toHaveTextContent("false")

    const callsBeforeC = controller.callsByQuery(query)
    rerender(<SimultaneousHost showA showB={false} showC />)
    expect(controller.callsByQuery(query)).toBe(callsBeforeC)
    expect(screen.getByTestId("sim-c")).toHaveTextContent("false")

    act(() => {
      initialEntries[0]!.fireChange(true)
    })
    expect(screen.getByTestId("sim-a")).toHaveTextContent("true")
    expect(screen.getByTestId("sim-c")).toHaveTextContent("true")

    rerender(<SimultaneousHost showA={false} showB={false} showC={false} />)
    for (const entry of controller.entriesFor(query)) {
      expect(entry.listenerCount).toBe(0)
    }
  })

  it("keeps the second simultaneous subscriber live when the first unmounts first", () => {
    const query = "(min-width: 1280px)"
    const controller = createControllableMatchMedia({ [query]: false })
    window.matchMedia = controller.matchMedia

    const PairHost = ({ showA, showB }: { showA: boolean; showB: boolean }) => (
      <div>
        {showA && <MediaProbe query={query} testId="pair-a" />}
        {showB && <MediaProbe query={query} testId="pair-b" />}
      </div>
    )

    const { rerender } = render(<PairHost showA showB />)
    const entries = [...controller.entriesFor(query)]
    const entryForB = entries[entries.length - 1]!

    rerender(<PairHost showA={false} showB />)
    act(() => {
      entryForB.fireChange(true)
    })
    expect(screen.getByTestId("pair-b")).toHaveTextContent("true")

    rerender(<PairHost showA={false} showB={false} />)
    for (const entry of controller.entriesFor(query)) {
      expect(entry.listenerCount).toBe(0)
    }
  })

  it("isolates shared store registries across swapped window.matchMedia functions", () => {
    const query = "(min-width: 900px)"
    const controller1 = createControllableMatchMedia({ [query]: false })
    const controller2 = createControllableMatchMedia({ [query]: true })

    window.matchMedia = controller1.matchMedia
    const viewA = render(<MediaProbe query={query} testId="iso-a" />)
    expect(screen.getByTestId("iso-a")).toHaveTextContent("false")
    expect(controller1.callsByQuery(query)).toBe(1)

    window.matchMedia = controller2.matchMedia
    const viewB = render(<MediaProbe query={query} testId="iso-b" />)
    expect(controller2.callsByQuery(query)).toBe(1)
    expect(screen.getByTestId("iso-b")).toHaveTextContent("true")
    expect(screen.getByTestId("iso-a")).toHaveTextContent("false")

    // A third subscriber mounted while controller2 is active shares controller2's store.
    const viewC = render(<MediaProbe query={query} testId="iso-c" />)
    expect(controller2.callsByQuery(query)).toBe(1)
    expect(screen.getByTestId("iso-c")).toHaveTextContent("true")

    act(() => {
      controller1.latestFor(query).fireChange(true)
    })
    expect(screen.getByTestId("iso-a")).toHaveTextContent("true")
    expect(screen.getByTestId("iso-b")).toHaveTextContent("true")

    act(() => {
      controller2.latestFor(query).fireChange(false)
    })
    expect(screen.getByTestId("iso-a")).toHaveTextContent("true")
    expect(screen.getByTestId("iso-b")).toHaveTextContent("false")
    expect(screen.getByTestId("iso-c")).toHaveTextContent("false")

    viewA.unmount()
    viewB.unmount()
    viewC.unmount()
    expect(controller1.latestFor(query).listenerCount).toBe(0)
    expect(controller2.latestFor(query).listenerCount).toBe(0)
  })

  it("isolates distinct queries within the same window.matchMedia registry", () => {
    const widthQuery = "(min-width: 600px)"
    const orientQuery = "(orientation: landscape)"
    const controller = createControllableMatchMedia({
      [widthQuery]: false,
      [orientQuery]: true,
    })
    window.matchMedia = controller.matchMedia

    const viewWidthA = render(<MediaProbe query={widthQuery} testId="width-a" />)
    const viewWidthB = render(<MediaProbe query={widthQuery} testId="width-b" />)
    const viewOrientA = render(<MediaProbe query={orientQuery} testId="orient-a" />)

    expect(controller.totalCalls).toBe(2)
    expect(screen.getByTestId("width-a")).toHaveTextContent("false")
    expect(screen.getByTestId("width-b")).toHaveTextContent("false")
    expect(screen.getByTestId("orient-a")).toHaveTextContent("true")

    act(() => {
      controller.latestFor(widthQuery).fireChange(true)
    })
    expect(screen.getByTestId("width-a")).toHaveTextContent("true")
    expect(screen.getByTestId("width-b")).toHaveTextContent("true")
    expect(screen.getByTestId("orient-a")).toHaveTextContent("true")

    viewWidthA.unmount()
    viewWidthB.unmount()
    expect(controller.latestFor(widthQuery).listenerCount).toBe(0)
    expect(controller.latestFor(orientQuery).listenerCount).toBe(1)

    const viewOrientB = render(<MediaProbe query={orientQuery} testId="orient-b" />)
    expect(controller.callsByQuery(orientQuery)).toBe(1)
    act(() => {
      controller.latestFor(orientQuery).fireChange(false)
    })
    expect(screen.getByTestId("orient-a")).toHaveTextContent("false")
    expect(screen.getByTestId("orient-b")).toHaveTextContent("false")

    viewOrientA.unmount()
    viewOrientB.unmount()
    expect(controller.latestFor(orientQuery).listenerCount).toBe(0)
  })

  it("shares and evicts legacy addListener/removeListener stores across sequential subscribers", () => {
    const query = "(prefers-color-scheme: dark)"
    const controller = createControllableMatchMedia({ [query]: false }, "legacy")
    window.matchMedia = controller.matchMedia

    const viewA = render(<MediaProbe query={query} testId="legacy-a" />)
    const viewB = render(<MediaProbe query={query} testId="legacy-b" />)

    const firstMql = controller.latestFor(query)
    expect(controller.callsByQuery(query)).toBe(1)
    expect(firstMql.addCount).toBe(1)
    expect(firstMql.listenerCount).toBe(1)

    act(() => {
      firstMql.fireChange(true)
    })
    expect(screen.getByTestId("legacy-a")).toHaveTextContent("true")
    expect(screen.getByTestId("legacy-b")).toHaveTextContent("true")

    viewA.unmount()
    expect(firstMql.removeCount).toBe(0)
    expect(firstMql.listenerCount).toBe(1)

    act(() => {
      firstMql.fireChange(false)
    })
    expect(screen.getByTestId("legacy-b")).toHaveTextContent("false")

    viewB.unmount()
    expect(firstMql.removeCount).toBe(1)
    expect(firstMql.listenerCount).toBe(0)

    const viewC = render(<MediaProbe query={query} testId="legacy-c" />)
    expect(controller.callsByQuery(query)).toBe(2)
    expect(controller.latestFor(query).listenerCount).toBe(1)
    viewC.unmount()
    expect(controller.latestFor(query).listenerCount).toBe(0)
  })
})
