import { fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NewsDetailBody } from "@/components/news/NewsDetailBody"
import { createMediaQueryList } from "@/tests/helpers/matchMedia"

describe("NewsDetailBody heading id allocation edge cases", () => {
  let originalMatchMedia: typeof window.matchMedia

  beforeEach(() => {
    originalMatchMedia = window.matchMedia
    window.matchMedia = (query: string) =>
      createMediaQueryList(query, query === "(min-width: 1024px)")
  })

  afterEach(() => {
    window.matchMedia = originalMatchMedia
  })

  it("assigns sequential suffixes and section fallback ids for colliding headings", () => {
    render(
      <NewsDetailBody
        content={[
          "# Overview",
          "",
          "## Overview",
          "",
          "## Overview 2",
          "",
          "## Overview",
          "",
          "## ???",
          "",
          "## !!!",
        ].join("\n")}
      />
    )

    const headings = screen.getAllByRole("heading")
    expect(headings.map((heading) => heading.id)).toEqual([
      "overview",
      "overview-2",
      "overview-2-2",
      "overview-3",
      "section",
      "section-2",
    ])
  })

  it("keeps whitespace-only linked heading ids empty without taking section", () => {
    render(<NewsDetailBody content={"## [   ](/news/empty)\n\n## ???"} />)

    const headings = screen.getAllByRole("heading", { level: 2 })
    expect(headings).toHaveLength(2)
    expect(headings[0]).toHaveAttribute("id", "")
    expect(headings[1]).toHaveAttribute("id", "section")
  })

  it("recomputes heading ids when content changes from plain text to headings", () => {
    const { rerender } = render(<NewsDetailBody content="Plain initial article" />)

    rerender(<NewsDetailBody content={"## First\n\n## Second\n\n## Third"} />)

    const headings = screen.getAllByRole("heading", { level: 2 })
    expect(headings.map((heading) => heading.id)).toEqual(["first", "second", "third"])

    const secondHeading = headings[1]
    if (!secondHeading) {
      throw new Error("Expected second heading")
    }
    const scrollSpy = vi.fn()
    secondHeading.scrollIntoView = scrollSpy

    const toc = screen.getByRole("navigation", { name: "Table of contents" })
    fireEvent.click(within(toc).getByRole("button", { name: "Second" }))

    expect(secondHeading).toHaveFocus()
    expect(scrollSpy).toHaveBeenCalledOnce()
  })
})
