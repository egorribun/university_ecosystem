import { render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import Layout from "@/components/Layout"

describe("Layout outside a RouterProvider", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("renders standalone content without emitting a missing-router warning", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    render(
      <Layout>
        <p>Standalone content</p>
      </Layout>
    )

    expect(screen.getByText("Standalone content")).toBeInTheDocument()
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
