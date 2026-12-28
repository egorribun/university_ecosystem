import { render } from "@testing-library/react"
import { isValidElement } from "react"
import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { NewsDetailBody } from "@/components/news/NewsDetailBody"
import { articleFragmentToReactNodes } from "@/utils/sanitizeArticleHtml"

const { sanitized } = vi.hoisted(() => ({ sanitized: vi.fn<(html: string) => void>() }))

vi.mock("@/utils/sanitizeArticleHtml", async () => {
  const actual = await vi.importActual<typeof import("@/utils/sanitizeArticleHtml")>(
    "@/utils/sanitizeArticleHtml"
  )
  return {
    ...actual,
    sanitizeArticleFragment: (html: string) => {
      sanitized(html)
      return actual.sanitizeArticleFragment(html)
    },
  }
})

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
  // A run may hold 1000 emphasis marks: these 800 make 200 levels.
  [
    "Markdown emphasis",
    "strong, em:not(p:first-child > em)",
    `*T*\n\n${wrapped("*", "*", WORDS, 400)}`,
  ],
  ["block raw HTML", "blockquote", `*T*\n\n${wrapped("<blockquote>", "</blockquote>")}`],
  // A lazy continuation line makes the lexer read a quote or list again itself.
  ["a continued quote", "blockquote", `*T*\n\n${">".repeat(DEEP)} ${WORDS}\nmore`],
  ["a continued list", "blockquote, ul", `*T*\n\n${"> - ".repeat(DEEP)}${WORDS}\nmore`],
] as const

// Each mixes two of the ways an article nests; together they pass the limit.
const MIXED = [
  [
    "raw tags around emphasis",
    "b, strong",
    wrapped("<b>", "</b>", wrapped("**", "**", WORDS, 99), 99),
  ],
  [
    "a quote around block HTML",
    "blockquote",
    `${"> ".repeat(99)}${wrapped("<blockquote>", "</blockquote>", WORDS, LIMIT)}`,
  ],
  [
    "a list around raw tags and emphasis",
    "ul, b, strong",
    `${"- ".repeat(60)}${wrapped("<b>", "</b>", wrapped("**", "**", WORDS, 60), 60)}`,
  ],
] as const

describe("NewsDetailBody deeply nested bodies", () => {
  it.each(CASES)("formats %s to a fixed depth and keeps the text below it", (_, selector, body) => {
    const { container } = render(<NewsDetailBody content={body} />)

    expect(container.textContent).toContain(WORDS)
    expect(nestingOf(container, selector)).toBe(LIMIT)
  })

  it.each(MIXED)("counts %s against one limit", (_, selector, body) => {
    const { container } = render(<NewsDetailBody content={`*T*\n\n${body}`} />)

    // The leading emphasis is not part of the body under test.
    container.querySelector("em")?.closest("p")?.remove()

    expect(container.textContent).toContain(WORDS)
    expect(nestingOf(container, selector)).toBe(LIMIT)
  })

  it("adds no element past the limit that could hold another one", () => {
    const tail = `<i>unclosed <img src="/x.png" alt="pixel"><br>${WORDS}</u>`

    const { container } = render(
      <NewsDetailBody content={`*T*\n\n${wrapped("<b>", "</b>", tail, LIMIT)}`} />
    )

    expect(container.querySelector("i, u")).toBeNull()
    expect(container.querySelector("b".concat(" > b".repeat(LIMIT - 1), " > img"))).not.toBeNull()
    expect(container.textContent).toContain(`unclosed ${WORDS}`)
  })

  it("asks the sanitizer only about the tags it formats", () => {
    const opening = Array.from({ length: DEEP }, (_, level) => `<b title="${level}">`).join("")

    sanitized.mockClear()
    render(<NewsDetailBody content={`*T*\n\n${opening}${WORDS}${"</b>".repeat(DEEP)}`} />)

    expect(sanitized).toHaveBeenCalledTimes(LIMIT)
  })

  it("keeps the text of an element the converter meets past the limit, but no script", () => {
    const template = document.createElement("template")
    template.innerHTML = "<p>deep <em>text</em></p><br><script>hidden()</script>"

    const nodes = articleFragmentToReactNodes(template.content, LIMIT)

    expect(nodes.map((node) => (isValidElement(node) ? node.type : node))).toEqual([
      "deep text",
      "br",
      null,
    ])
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
