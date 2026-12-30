import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMediaQueryList } from "@/tests/helpers/matchMedia"
import { NewsDetailBody } from "@/components/news/NewsDetailBody"
import { createI18nInstance } from "@/i18n/config"

describe("NewsDetailBody Markdown rendering, ToC, and localization", () => {
  let originalMatchMedia: typeof window.matchMedia

  beforeEach(() => {
    originalMatchMedia = window.matchMedia
    window.matchMedia = (query: string) =>
      createMediaQueryList(query, query === "(min-width: 1024px)")
  })

  afterEach(() => {
    window.matchMedia = originalMatchMedia
  })

  it("removes only the quote markers from the lines of a plain-text quote", () => {
    const { container } = render(
      <NewsDetailBody content={[">", "  >  indented", ">tight", "a->b"].join("\n")} />
    )

    expect(container.querySelector("blockquote")?.textContent).toBe("indented\ntight\na->b")
  })

  it("builds ToC labels and heading ids from escaped characters, emphasis, strikethrough, formatted links, and ignores inline HTML comments", () => {
    render(
      <NewsDetailBody
        content={[
          "## \\*Milestone\\* and A\\-B",
          "",
          "## *Italic* and ~~archived~~ notes",
          "",
          "## [Campus **guide**](https://example.edu/guide) <!-- editorial --> update",
        ].join("\n")}
      />
    )

    const toc = screen.getByRole("navigation", { name: "Table of contents" })

    expect(within(toc).getByRole("button", { name: "*Milestone* and A-B" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 2, name: "*Milestone* and A-B" })).toHaveAttribute(
      "id",
      "milestone-and-a-b"
    )

    expect(
      within(toc).getByRole("button", { name: "Italic and archived notes" })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { level: 2, name: "Italic and archived notes" })
    ).toHaveAttribute("id", "italic-and-archived-notes")

    expect(within(toc).getByRole("button", { name: "Campus guide update" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 2, name: "Campus guide update" })).toHaveAttribute(
      "id",
      "campus-guide-update"
    )
  })

  it("trims decoded heading whitespace and truncates heading slugs to 64 characters", () => {
    render(
      <NewsDetailBody
        content={[
          "## &#32;Campus&#32;",
          "",
          "## Annual interdisciplinary university research symposium on sustainable urban robotics",
        ].join("\n")}
      />
    )

    expect(screen.getByRole("heading", { level: 2, name: "Campus" })).toHaveAttribute(
      "id",
      "campus"
    )
    expect(
      screen.getByRole("heading", { level: 2, name: /Annual interdisciplinary/ })
    ).toHaveAttribute("id", "annual-interdisciplinary-university-research-symposium-on-sustai")
  })

  it("includes h2 and h3 headings in the table of contents while excluding h1 and h4", () => {
    render(
      <NewsDetailBody
        content={"# Main Title\n\n## Overview\n\n### Details\n\n## Summary\n\n#### Footnote"}
      />
    )

    const toc = screen.getByRole("navigation", { name: "Table of contents" })

    expect(within(toc).getByRole("button", { name: "Overview" })).toBeInTheDocument()
    expect(within(toc).getByRole("button", { name: "Details" })).toBeInTheDocument()
    expect(within(toc).getByRole("button", { name: "Summary" })).toBeInTheDocument()
    expect(within(toc).queryByRole("button", { name: "Main Title" })).not.toBeInTheDocument()
    expect(within(toc).queryByRole("button", { name: "Footnote" })).not.toBeInTheDocument()
  })

  it("excludes whitespace-only linked headings from the table of contents count", () => {
    const { rerender } = render(
      <NewsDetailBody content={"## First\n\n## Second\n\n## [   ](/news/empty)"} />
    )

    expect(screen.getByRole("heading", { level: 2, name: "First" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 2, name: "Second" })).toBeInTheDocument()
    expect(screen.queryByRole("navigation", { name: "Table of contents" })).not.toBeInTheDocument()

    rerender(<NewsDetailBody content={"## [   ](/news/empty)\n\n## ???"} />)

    const headings = screen.getAllByRole("heading", { level: 2 })
    expect(headings).toHaveLength(2)
    expect(headings[0]).toHaveAttribute("id", "")
    expect(headings[1]).toHaveAttribute("id", "section")
    expect(screen.queryByRole("navigation", { name: "Table of contents" })).not.toBeInTheDocument()
  })

  it("updates the table of contents when article content changes to include three headings", () => {
    const { rerender } = render(<NewsDetailBody content="Plain initial article" />)

    expect(screen.queryByRole("navigation", { name: "Table of contents" })).not.toBeInTheDocument()

    rerender(<NewsDetailBody content={"## First\n\n## Second\n\n## Third"} />)

    const headings = screen.getAllByRole("heading", { level: 2 })
    expect(headings.map((heading) => heading.id)).toEqual(["first", "second", "third"])

    const toc = screen.getByRole("navigation", { name: "Table of contents" })
    expect(within(toc).getByRole("button", { name: "First" })).toBeInTheDocument()
    expect(within(toc).getByRole("button", { name: "Second" })).toBeInTheDocument()
    expect(within(toc).getByRole("button", { name: "Third" })).toBeInTheDocument()

    const secondHeading = headings[1]
    if (!secondHeading) {
      throw new Error("Expected second heading")
    }
    const scrollSpy = vi.fn()
    secondHeading.scrollIntoView = scrollSpy
    fireEvent.click(within(toc).getByRole("button", { name: "Second" }))
    expect(secondHeading).toHaveFocus()
    expect(scrollSpy).toHaveBeenCalledOnce()
  })

  it("does not generate a table of contents for legacy plain text with two-hyphen underlines", () => {
    render(
      <NewsDetailBody content={"First section\n--\n\nSecond section\n--\n\nThird section\n--"} />
    )

    expect(screen.queryByRole("navigation", { name: "Table of contents" })).not.toBeInTheDocument()
    expect(screen.getByText(/First section/)).toBeInTheDocument()
  })

  it("renders exact Markdown block text without extraneous content", () => {
    const { container } = render(<NewsDetailBody content={"## Title\n\nBody paragraph."} />)

    expect(container).toHaveTextContent(/^TitleBody paragraph\.$/)
  })

  it("drops the language attribute for malformed fenced code identifiers", () => {
    render(<NewsDetailBody content={"```ts!language-js\nconst value = 1\n```"} />)

    expect(screen.getByText("const value = 1")).not.toHaveAttribute("class")
  })

  it("labels completed and incomplete task checkboxes using the news translation namespace", () => {
    render(<NewsDetailBody content={"- [x] Publish agenda\n- [ ] Book auditorium"} />)

    expect(screen.getByRole("checkbox", { name: "Completed task" })).toBeChecked()
    expect(screen.getByRole("checkbox", { name: "Incomplete task" })).not.toBeChecked()
  })

  it("updates task checkbox accessible labels when the active language switches to English", async () => {
    const localI18n = createI18nInstance("ru")
    render(
      <I18nextProvider i18n={localI18n}>
        <NewsDetailBody content={"- [x] Publish agenda\n- [ ] Book auditorium"} />
      </I18nextProvider>
    )

    await act(async () => {
      await localI18n.changeLanguage("en")
    })

    expect(screen.getByRole("checkbox", { name: "Completed task" })).toBeChecked()
    expect(screen.getByRole("checkbox", { name: "Incomplete task" })).not.toBeChecked()
  })

  it("assigns distinct ids to duplicate and colliding headings and targets the matching h2 from the ToC", () => {
    const { container } = render(
      <NewsDetailBody
        content={[
          "# Overview",
          "",
          "## Overview",
          "",
          "## Overview",
          "",
          "## Overview 2",
          "",
          "## ???",
          "",
          "## !!!",
        ].join("\n")}
      />
    )

    const allHeadings = Array.from(container.querySelectorAll<HTMLHeadingElement>("h1, h2"))
    expect(allHeadings).toHaveLength(6)
    const allIds = allHeadings.map((heading) => heading.id)
    expect(allIds).toEqual([
      "overview",
      "overview-2",
      "overview-3",
      "overview-2-2",
      "section",
      "section-2",
    ])

    const scrollSpies = allHeadings.map((heading) => {
      const spy = vi.fn()
      heading.scrollIntoView = spy
      return spy
    })

    const h2Headings = allHeadings.filter((heading) => heading.tagName === "H2")
    const toc = screen.getByRole("navigation", { name: "Table of contents" })
    const tocButtons = within(within(toc).getByRole("list")).getAllByRole("button")

    expect(tocButtons.map((button) => button.textContent)).toEqual(
      h2Headings.map((heading) => heading.textContent)
    )

    const secondOverviewTocButton = tocButtons[1]
    const secondOverviewH2 = h2Headings[1]
    if (!secondOverviewTocButton || !secondOverviewH2) {
      throw new Error("Expected a second Overview heading and ToC button")
    }
    fireEvent.click(secondOverviewTocButton)

    expect(secondOverviewH2).toHaveFocus()
    expect(scrollSpies[2]).toHaveBeenCalledOnce()
    expect(scrollSpies[0]).not.toHaveBeenCalled()
    expect(scrollSpies[1]).not.toHaveBeenCalled()

    for (const [index, button] of tocButtons.entries()) {
      for (const spy of scrollSpies) spy.mockClear()
      fireEvent.click(button)
      expect(h2Headings[index]).toHaveFocus()
      for (const [headingIndex, spy] of scrollSpies.entries()) {
        if (headingIndex === index + 1) {
          expect(spy).toHaveBeenCalledOnce()
        } else {
          expect(spy).not.toHaveBeenCalled()
        }
      }
    }
  })

  it("assigns distinct ids to headings inside blockquotes and list items alongside matching h2 headings", () => {
    render(
      <NewsDetailBody
        content={["> ## Quoted", "", "## Quoted", "", "- ## Listed", "", "## Listed"].join("\n")}
      />
    )

    const headings = screen.getAllByRole("heading", { level: 2 })
    expect(headings).toHaveLength(4)
    const ids = headings.map((heading) => heading.id)
    expect(ids.every((id) => id.length > 0)).toBe(true)
    expect(new Set(ids).size).toBe(headings.length)
  })
})
