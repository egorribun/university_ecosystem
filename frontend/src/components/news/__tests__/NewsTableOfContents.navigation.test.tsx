import { useLayoutEffect, type ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMediaQueryList } from "@/components/__tests__/mediaQueryStub"
import { NewsTableOfContents } from "@/components/news/NewsTableOfContents"
import type { TocEntry } from "@/hooks/useArticleHeadings"

const HEADINGS: TocEntry[] = [
  { id: "background", text: "Background", level: 2 },
  { id: "methodology", text: "Methodology", level: 2 },
  { id: "data-pipeline", text: "Data Pipeline", level: 3 },
  { id: "findings", text: "Key Findings", level: 2 },
]

interface TocCommitSnapshot {
  expanded: string | null
  hasFirstHeading: boolean
}

function LayoutProbe({ onCommit, children }: { onCommit: () => void; children: ReactNode }) {
  useLayoutEffect(() => {
    onCommit()
  })
  return children
}

describe("NewsTableOfContents navigation", () => {
  let disconnects: Array<ReturnType<typeof vi.fn>>

  beforeEach(() => {
    disconnects = []

    class TrackingIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null = null
      readonly rootMargin = ""
      readonly scrollMargin = ""
      readonly thresholds: ReadonlyArray<number> = []
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
      takeRecords = vi.fn(() => [])

      constructor(_callback: IntersectionObserverCallback, _options?: IntersectionObserverInit) {
        disconnects.push(this.disconnect)
      }
    }

    vi.stubGlobal("IntersectionObserver", TrackingIntersectionObserver)
  })

  afterEach(() => {
    document
      .querySelectorAll("#background, #methodology, #data-pipeline, #findings")
      .forEach((el) => el.remove())
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("starts collapsed on mobile on the initial paint before effects flush", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      createMediaQueryList(query, false)
    )
    const snapshots: TocCommitSnapshot[] = []

    render(
      <LayoutProbe
        onCommit={() => {
          const toggle = screen.queryByRole("button", { name: /^Contents/ })
          snapshots.push({
            expanded: toggle?.getAttribute("aria-expanded") ?? null,
            hasFirstHeading: Boolean(screen.queryByRole("button", { name: "Background" })),
          })
        }}
      >
        <NewsTableOfContents headings={HEADINGS} />
      </LayoutProbe>
    )

    expect(snapshots[0]).toEqual({
      expanded: "false",
      hasFirstHeading: false,
    })
  })

  it("disconnects the heading observer when unmounted or cleared", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      createMediaQueryList(query, query === "(min-width: 1024px)")
    )

    const heading = document.createElement("h2")
    heading.id = "background"
    document.body.appendChild(heading)

    const firstView = render(<NewsTableOfContents headings={HEADINGS} />)
    expect(disconnects).toHaveLength(1)
    expect(disconnects[0]).not.toHaveBeenCalled()

    firstView.unmount()
    expect(disconnects[0]).toHaveBeenCalledOnce()

    const secondView = render(<NewsTableOfContents headings={HEADINGS} />)
    expect(disconnects).toHaveLength(2)
    expect(disconnects[1]).not.toHaveBeenCalled()

    secondView.rerender(<NewsTableOfContents headings={[]} />)
    expect(disconnects[1]).toHaveBeenCalledOnce()
    secondView.unmount()
  })
})
