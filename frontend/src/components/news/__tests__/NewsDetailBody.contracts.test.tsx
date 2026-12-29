import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { NewsDetailBody } from "@/components/news/NewsDetailBody"

const LIMIT = 100

const nestingOf = (root: Element, selector: string): number => {
  let most = 0
  for (const element of root.querySelectorAll(selector)) {
    let count = 0
    let node: Element | null = element
    while (node) {
      count += 1
      node = node.parentElement?.closest(selector) ?? null
    }
    most = Math.max(most, count)
  }
  return most
}

describe("NewsDetailBody contracts", () => {
  it("caches raw block HTML per depth so flattening does not affect top-level blocks", () => {
    const rawBlock = "<blockquote><blockquote>alpha</blockquote></blockquote>"
    const content = `*T*\n\n${"> ".repeat(LIMIT - 1)}${rawBlock}\n\n${rawBlock}`

    const { container } = render(<NewsDetailBody content={content} />)

    expect(nestingOf(container, "blockquote")).toBe(LIMIT)
    const topQuotes = container.querySelectorAll(".news-article-body > blockquote")
    expect(topQuotes).toHaveLength(2)
    expect(topQuotes[1]?.querySelector("blockquote")).toHaveTextContent("alpha")
  })

  it("propagates nesting depth into headings, paragraphs, tables, and tight list items", () => {
    const quotePrefix = "> ".repeat(LIMIT - 1)
    const content = [
      `${quotePrefix}## x <b>**hdg**</b>`,
      "",
      `${quotePrefix}x <b>**par**</b>`,
      "",
      `${quotePrefix}| x <b>**hdr**</b> | c |`,
      `${quotePrefix}| --- | --- |`,
      `${quotePrefix}| x <b>**cel**</b> | d |`,
      "",
      `${"- ".repeat(LIMIT - 1)}x <b>**itm**</b>`,
    ].join("\n")

    const { container } = render(<NewsDetailBody content={content} />)

    expect(container.querySelector("h2 b")).toHaveTextContent("hdg")
    expect(container.querySelector("h2 strong")).toBeNull()
    expect(container.querySelector("blockquote p b")).toHaveTextContent("par")
    expect(container.querySelector("blockquote p strong")).toBeNull()
    expect(container.querySelector("th b")).toHaveTextContent("hdr")
    expect(container.querySelector("th strong")).toBeNull()
    expect(container.querySelector("td b")).toHaveTextContent("cel")
    expect(container.querySelector("td strong")).toBeNull()
    expect(container.querySelector("li b")).toHaveTextContent("itm")
    expect(container.querySelector("li strong")).toBeNull()
  })
})
