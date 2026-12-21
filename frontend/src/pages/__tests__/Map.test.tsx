import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <div data-testid="layout">{children}</div>,
}))
vi.mock("@/components/motion/PageFadeIn", () => ({
  default: ({ children }: { children: ReactNode }) => <div data-testid="page-fade">{children}</div>,
}))
vi.mock("@/components/error/FeatureErrorBoundary", () => ({
  FeatureErrorBoundary: ({
    children,
    featureName,
  }: {
    children: ReactNode
    featureName: string
  }) => <div data-feature={featureName}>{children}</div>,
}))
vi.mock("@/features/map/MapFeature", () => ({
  MapFeature: () => <div data-testid="map-feature">interactive map</div>,
}))

/**
 * MapPage lazy-loads MapFeature, and React keeps a resolved lazy component for
 * the life of its module. Each test imports a fresh page module so the loading
 * state is observable, and the loaded state reachable, in any order.
 */
async function renderFreshMapPage() {
  const { default: MapPage } = await import("../Map")
  return render(<MapPage />)
}

describe("MapPage", () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it("holds MapFeature's layout while the feature loads, so the page does not shift", async () => {
    await renderFreshMapPage()

    // The real page header, not a differently sized stand-in.
    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument()
    // The bordered map card: content-box sizing with a 1px border, like .map-viewport in MapFeature.
    expect(screen.getByTestId("map-skeleton-viewport")).toHaveClass(
      "map-viewport",
      "box-content",
      "border"
    )
    // Weather pill row and the 44px search-and-chips row above the map.
    const bars = Array.from(document.querySelectorAll(".skeleton.h-11"))
    expect(bars).toHaveLength(3)
    expect(bars[1]).toHaveClass("sm:w-64", "lg:w-72")

    expect(await screen.findByTestId("map-feature")).toBeInTheDocument()
  })

  it("loads the map feature inside the page layout and its error boundary", async () => {
    await renderFreshMapPage()

    expect(await screen.findByTestId("map-feature")).toHaveTextContent("interactive map")
    expect(screen.getByTestId("layout")).toBeInTheDocument()
    expect(screen.getByTestId("page-fade")).toBeInTheDocument()
    expect(screen.getByTestId("map-feature").parentElement).toHaveAttribute("data-feature", "map")
  })
})
