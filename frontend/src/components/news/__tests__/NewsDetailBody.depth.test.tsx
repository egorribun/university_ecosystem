import { render } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { NewsDetailBody } from "@/components/news/NewsDetailBody"

// Deep enough to overflow the call stack where nothing limits the nesting.
const DEEP = 5000
// The documented limit, written out so that a changed limit is a decision.
const LIMIT = 100
const WORDS = "kept words"

const wrapped = (open: string, close: string, inner = WORDS, depth = DEEP) =>
  `${open.repeat(depth)}${inner}${close.repeat(depth)}`

/** How many elements matching `selector` lie inside one another, at most. */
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

// The leading emphasis puts each body on the Markdown path.
const CASES = [
  ["inline raw tags", "b", `*T*\n\n${wrapped("<b>", "</b>")}`],
  ["Markdown quotes", "blockquote", `*T*\n\n${">".repeat(DEEP)} ${WORDS}`],
  ["Markdown lists", "ul", `*T*\n\n${"- ".repeat(DEEP)}${WORDS}`],
  ["Markdown emphasis", "strong, em:not(p:first-child > em)", `*T*\n\n${wrapped("*", "*")}`],
  ["block raw HTML", "blockquote", `*T*\n\n${wrapped("<blockquote>", "</blockquote>")}`],
] as const

describe("NewsDetailBody deeply nested bodies", () => {
  it.each(CASES)("formats %s to a fixed depth and keeps the text below it", (_, selector, body) => {
    const { container } = render(<NewsDetailBody content={body} />)

    expect(container.textContent).toContain(WORDS)
    expect(nestingOf(container, selector)).toBe(LIMIT)
  })

  it.each(CASES)("renders %s on the server", (_, _selector, body) => {
    expect(renderToString(<NewsDetailBody content={body} />)).toContain(WORDS)
  })

  it.each([
    ["strong", "**", "**"],
    ["em", "*", "*"],
    ["del", "~~", "~~"],
    ["a", "[", "](/news)"],
  ])("keeps counting through Markdown %s between raw tags", (tag, open, close) => {
    const half = LIMIT * 0.6
    const inner = `${open}${wrapped("<i>", "</i>", WORDS, half)}${close}`

    const { container } = render(
      <NewsDetailBody content={`*T*\n\n${wrapped("<b>", "</b>", inner, half)}`} />
    )

    const selector = ["b", "i", tag].map((name) => `p + p ${name}`).join()
    expect(nestingOf(container, selector)).toBe(LIMIT)
  })

  it("limits how deeply blocks lie in one another, not how many there are", () => {
    const { container } = render(
      <NewsDetailBody content={"> <b>word</b> **word**\n\n".repeat(LIMIT * 2)} />
    )

    expect(container.querySelectorAll("blockquote > p > b")).toHaveLength(LIMIT * 2)
    expect(container.querySelectorAll("blockquote > p > strong")).toHaveLength(LIMIT * 2)
  })

  it.each([
    ["inline", (inner: string) => `*T*\n\n${wrapped("<b>", "</b>", inner, LIMIT * 2)}`],
    [
      "block",
      (inner: string) => `*T*\n\n${wrapped("<blockquote>", "</blockquote>", inner, LIMIT * 2)}`,
    ],
  ])("lets nothing unsafe through below the limit of %s HTML", (_, body) => {
    const unsafe =
      '<script>hidden()</script><a href="javascript:run()" onclick="run()">link text</a>' +
      '<img src="x.png" onerror="run()"><iframe src="https://example.org">framed</iframe> tail'

    const { container } = render(<NewsDetailBody content={body(unsafe)} />)

    expect(container.textContent).toContain("link text")
    expect(container.textContent).toContain("tail")
    expect(container.textContent).not.toMatch(/hidden|framed|run\(\)/)
    expect(container.querySelector("script, iframe, [onclick], [onerror]")).toBeNull()
    expect(container.querySelector('a[href^="javascript"]')).toBeNull()
  })
})
