import { render, waitFor } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { NewsDetailBody } from "@/components/news/NewsDetailBody"
import { estimateReadingTime } from "@/utils/readingTime"
import { sanitizeNewsText } from "@/utils/sanitize"
import { markdownToPreviewText } from "@/utils/markdownPreview"
// The values the API stores, verified against the backend by
// tests/test_news_body_escaping.py.
import corpus from "./storedNewsBodies.json"

const stored = (name: string): string => {
  const entry = corpus.find((item) => item.name === name)
  if (!entry) throw new Error(`unknown stored body ${name}`)
  return entry.stored
}

// The renderer works in React nodes: nothing here may become live markup.
const expectInert = (root: ParentNode) => {
  expect(root.querySelector("script, svg, iframe, object, embed, style, form")).toBeNull()
  for (const element of root.querySelectorAll("*")) {
    for (const attribute of element.getAttributeNames()) {
      expect(attribute.startsWith("on")).toBe(false)
    }
    for (const name of ["href", "src"]) {
      const url = element.getAttribute(name)
      if (url !== null) expect(url).toMatch(/^(https?:|\/|#)/)
    }
  }
}

describe("stored news bodies", () => {
  // The heading switches the body to the Markdown renderer; without it the
  // legacy plain-text renderer shows the value.
  it.each(corpus)("renders $name without live markup", async ({ stored: body }) => {
    for (const content of [body, `## Title\n\n${body}`]) {
      const { container, unmount } = render(<NewsDetailBody content={content} />)
      // Raw HTML is sanitized in an effect.
      await waitFor(() => expectInert(container))
      unmount()
      const server = document.createElement("template")
      server.innerHTML = renderToString(<NewsDetailBody content={content} />)
      expectInert(server.content)
    }
  })

  it("shows ampersands, comparisons and quotes as typed", () => {
    const { container } = render(<NewsDetailBody content={stored("quote")} />)
    expect(container.querySelector("blockquote")?.textContent?.trim()).toBe("Fish & chips\na -> b")
    expect(container.textContent).not.toMatch(/&(amp|gt|lt);/)
  })

  it("renders every line of a plain-text quote without its marker", () => {
    const { container } = render(<NewsDetailBody content={"> one & two\n> a -> b"} />)
    expect(container.querySelector("blockquote")?.textContent).toBe("one & two\na -> b")
  })

  it("shows code and link targets without entity references", () => {
    const code = render(<NewsDetailBody content={stored("code")} />)
    expect(code.container.querySelector("pre code")?.textContent).toBe("if (a && b < 2) {}")
    code.unmount()
    const link = render(<NewsDetailBody content={"*x* [open](https://example.com/?a=1&b=2)"} />)
    expect(link.container.querySelector("a")?.getAttribute("href")).toBe(
      "https://example.com/?a=1&b=2"
    )
  })

  it("keeps a typed script tag as visible text", () => {
    const { container } = render(
      <NewsDetailBody content={`## Title\n\n${stored("literal references")}`} />
    )
    expect(container.textContent).toContain("<script>alert(1)</script>")
    expectInert(container)
  })

  it("previews the words of a stored body", async () => {
    expect(markdownToPreviewText(await sanitizeNewsText(stored("comparison")))).toBe(
      "2 < 3 and 5 > 4, I <3 it"
    )
    expect(markdownToPreviewText(await sanitizeNewsText(stored("ampersand")))).toBe(
      "Q&A: R&D at AT&T, fish & chips"
    )
  })

  it("counts the words around comparison signs", () => {
    const words = `a < ${"word ".repeat(660)} > b`
    expect(estimateReadingTime(words)).toBe(3)
    expect(estimateReadingTime(`<p title="x">${"word ".repeat(220)}</p>`)).toBe(1)
  })
})
