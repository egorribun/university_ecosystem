import { act, render, waitFor } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NewsDetailBody } from "@/components/news/NewsDetailBody"
import { deferred } from "@/tests/helpers/testHarness"
import { estimateReadingTime } from "@/utils/readingTime"
import { sanitizeNewsText } from "@/utils/sanitize"
import { markdownToPreviewText } from "@/utils/markdownPreview"
// The values the API stores, verified against the backend by
// tests/test_news_body_escaping.py.
import corpus from "./storedNewsBodies.json"

const { ensureWasmSanitizerInitialized, sanitizeArticleFragment, sanitizerState } = vi.hoisted(
  () => ({
    ensureWasmSanitizerInitialized: vi.fn<() => Promise<boolean>>(),
    sanitizeArticleFragment:
      vi.fn<(html: string, headingIds?: readonly string[]) => DocumentFragment | null>(),
    sanitizerState: {
      real: undefined as
        ((html: string, headingIds?: readonly string[]) => DocumentFragment | null) | undefined,
    },
  })
)

vi.mock("@/utils/wasmSanitizer", () => ({ ensureWasmSanitizerInitialized }))
vi.mock("@/utils/sanitizeArticleHtml", async () => {
  const actual = await vi.importActual<typeof import("@/utils/sanitizeArticleHtml")>(
    "@/utils/sanitizeArticleHtml"
  )
  sanitizerState.real = actual.sanitizeArticleFragment
  sanitizeArticleFragment.mockImplementation(actual.sanitizeArticleFragment)
  return { ...actual, sanitizeArticleFragment }
})

const RAW_HTML_CORPUS_NAMES = new Set([
  "nested tags",
  "event handler",
  "javascript links",
  "attribute breakout",
  "multiline allowed link",
  "same line formatting comparison",
  "block email",
  "block generic list",
  "block url",
  "block comparison",
  "block active unknown prose",
])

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
  beforeEach(() => {
    ensureWasmSanitizerInitialized.mockReset().mockResolvedValue(true)
    sanitizeArticleFragment.mockReset()
    if (sanitizerState.real) {
      sanitizeArticleFragment.mockImplementation(sanitizerState.real)
    }
  })

  // The heading switches the body to the Markdown renderer; without it the
  // legacy plain-text renderer shows the value.
  it.each(corpus)("renders $name without live markup", async ({ name, stored: body }) => {
    const realSanitizer = sanitizerState.real
    if (!realSanitizer) throw new Error("real sanitizeArticleFragment was not loaded")
    for (const content of [body, `## Title\n\n${body}`]) {
      const expectsSanitizer = content.startsWith("## Title\n\n") && RAW_HTML_CORPUS_NAMES.has(name)
      const init = deferred<boolean>()
      let sanitizerReady = !expectsSanitizer
      let sanitizedCount = 0
      if (expectsSanitizer) {
        ensureWasmSanitizerInitialized.mockReturnValue(init.promise)
        sanitizeArticleFragment.mockImplementation((html, headingIds) => {
          if (!sanitizerReady) return null
          const fragment = realSanitizer(html, headingIds)
          if (fragment) sanitizedCount += 1
          return fragment
        })
      }
      const { container, unmount } = render(<NewsDetailBody content={content} />)
      try {
        if (expectsSanitizer) {
          await waitFor(() => expect(sanitizeArticleFragment).toHaveBeenCalled())
          await act(async () => {
            sanitizerReady = true
            init.resolve(true)
            await init.promise
          })
          expect(sanitizedCount).toBeGreaterThan(0)
        }
        expectInert(container)
      } finally {
        ensureWasmSanitizerInitialized.mockReset().mockResolvedValue(true)
        sanitizeArticleFragment.mockReset().mockImplementation(realSanitizer)
        unmount()
      }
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

  it("keeps paragraphs and unclosed comparisons in plain text, Markdown, and preview", async () => {
    const body = stored("unclosed comparison")
    const expected = [
      "Если x <y, то запишитесь.",
      "Собрание в пятницу в 18:00.",
      "Адрес: корпус 3.",
    ]

    for (const content of [body, `## Title\n\n${body}`]) {
      const { container, unmount } = render(<NewsDetailBody content={content} />)
      const paragraphs = Array.from(container.querySelectorAll("p")).map((node) => node.textContent)
      expect(paragraphs).toEqual(expected)
      expect(container.textContent).toContain("x <y")
      expectInert(container)
      unmount()
    }

    const preview = markdownToPreviewText(await sanitizeNewsText(body))
    expect(preview).toContain("x <y")
    expect(preview).toContain("Собрание в пятницу в 18:00.")
    expect(preview).toContain("Адрес: корпус 3.")
  })

  it("renders generic type syntax in inline code, paragraph text, and preview", async () => {
    const body = stored("generic type")
    const { container } = render(<NewsDetailBody content={`## Title\n\n${body}`} />)
    expect(container.querySelector("code")?.textContent).toBe("List<String>")
    expect(container.querySelector("p")?.textContent).toBe(
      "Use List<String> and List<String> here."
    )
    expectInert(container)
    expect(markdownToPreviewText(await sanitizeNewsText(body))).toBe(
      "Use List<String> and List<String> here."
    )
  })

  it("renders email autolinks as visible text without mailto links", async () => {
    const body = stored("email autolink")
    const markdown = render(<NewsDetailBody content={`## Title\n\n${body}`} />)
    expect(markdown.container.querySelector("a[href^='mailto:']")).toBeNull()
    expect(markdown.container.querySelector("p span")?.textContent).toBe("ivanov@guu.ru")
    expect(markdown.container.textContent).toContain("ivanov@guu.ru")
    expectInert(markdown.container)
    markdown.unmount()

    const plain = render(<NewsDetailBody content={body} />)
    expect(plain.container.textContent).toContain("<ivanov@guu.ru>")
    expectInert(plain.container)
    plain.unmount()

    expect(markdownToPreviewText(await sanitizeNewsText(body))).toContain("<ivanov@guu.ru>")
  })

  it("renders URL autolinks as links in Markdown and text in plain text and preview", async () => {
    const body = stored("url autolink")
    const markdown = render(<NewsDetailBody content={`## Title\n\n${body}`} />)
    const link = markdown.container.querySelector("a")
    expect(link?.getAttribute("href")).toBe("https://guu.ru/schedule")
    expect(link?.textContent).toBe("https://guu.ru/schedule")
    expectInert(markdown.container)
    markdown.unmount()

    const plain = render(<NewsDetailBody content={body} />)
    expect(plain.container.textContent).toContain("<https://guu.ru/schedule>")
    expectInert(plain.container)
    plain.unmount()

    expect(markdownToPreviewText(await sanitizeNewsText(body))).toContain(
      "<https://guu.ru/schedule>"
    )
  })

  it("keeps unknown block tags visible and parses following Markdown", () => {
    for (const content of [stored("block unknown tag"), `   ${stored("block unknown tag")}`]) {
      const { container, unmount } = render(<NewsDetailBody content={content} />)
      expect(container.textContent).toContain("<String>")
      expect(container.querySelector("strong")?.textContent).toBe("bold")
      expectInert(container)
      unmount()
    }
  })

  it("keeps multiline comparisons as visible text without opening a bold tag", () => {
    const { container } = render(
      <NewsDetailBody content={`## Title\n\n${stored("multiline comparison")}`} />
    )
    expect(container.querySelector("b")).toBeNull()
    expect(container.textContent).toContain("x <b")
    expect(container.textContent).toContain("then> y")
    expectInert(container)
  })

  it("upgrades allowed inline links with safe rel attributes", async () => {
    const { container } = render(
      <NewsDetailBody content={`## Title\n\n${stored("multiline allowed link")}`} />
    )
    await waitFor(() => {
      const link = container.querySelector("a")
      expect(link?.getAttribute("href")).toBe("https://example.edu")
      expect(link?.getAttribute("rel")).toBe("noopener noreferrer")
      expect(link?.textContent).toBe("link")
    })
    expectInert(container)
  })

  it("renders stored active unknown tags inertly while keeping visible text", () => {
    const { container } = render(
      <NewsDetailBody content={`## Title\n\n${stored("active unknown tag")}`} />
    )
    expect(container.querySelector("h2")?.textContent).toBe("Title")
    expect(container.querySelector("x-foo")).toBeNull()
    expect(container.querySelector("[onclick]")).toBeNull()
    expect(container.textContent).toContain("kept")
    expectInert(container)
  })

  it("renders same-line formatting tags inertly around their content", async () => {
    const { container } = render(
      <NewsDetailBody content={`## Title\n\n${stored("same line formatting comparison")}`} />
    )
    await waitFor(() => {
      expect(container.querySelector("b")?.textContent).toBe(" tail")
    })
    expectInert(container)
  })

  it.each([
    ["block email", "p", ["Пишите <ivanov@guu.ru> до пятницы."]],
    ["block generic list", "li", ["Тип List<String> и ещё текст", "второй пункт"]],
    ["block url", "blockquote", ["Сайт: <https://guu.ru/a> открыт"]],
    ["block comparison", "p", ["Если x <y, то да."]],
    ["block active unknown prose", "p", ["Если a <y id = 5 и далее"]],
  ])("keeps every word of the raw %s", async (name, selector, texts) => {
    const body = stored(name)
    const content = `## Title\n\n${body}`
    const { container } = render(<NewsDetailBody content={content} />)
    // The block element appears once the raw HTML is sanitized.
    await waitFor(() => expect(container.querySelector(selector)).not.toBeNull())
    const shown = Array.from(container.querySelectorAll(selector)).map((node) => node.textContent)
    expect(shown).toEqual(texts)
    expectInert(container)
    const server = document.createElement("template")
    server.innerHTML = renderToString(<NewsDetailBody content={content} />)
    for (const text of texts) expect(server.content.textContent).toContain(text)
    expectInert(server.content)
    const preview = markdownToPreviewText(await sanitizeNewsText(body))
    for (const text of texts) expect(preview).toContain(text)
  })

  it("keeps the whole article after a formatting letter in prose", async () => {
    const body = stored("formatting letter in prose")
    for (const content of [body, `## Title\n\n${body}`]) {
      const { container, unmount } = render(<NewsDetailBody content={content} />)
      expect(container.textContent).toContain("a <b и c = d всё так.")
      expect(container.textContent).toContain("Собрание в пятницу в 18:00.")
      expectInert(container)
      unmount()
    }
    const preview = markdownToPreviewText(await sanitizeNewsText(body))
    expect(preview).toContain("a <b и c = d всё так.")
    expect(preview).toContain("Собрание в пятницу в 18:00.")
  })

  it("keeps the whole article after a formatting letter with an unclosed quote", async () => {
    const body = stored("formatting quote in prose")
    for (const content of [body, `## Title\n\n${body}`]) {
      const { container, unmount } = render(<NewsDetailBody content={content} />)
      expect(container.textContent).toContain('a <b и c = "d > 0')
      expect(container.textContent).toContain("Собрание в пятницу.")
      expectInert(container)
      unmount()
    }
    const preview = markdownToPreviewText(await sanitizeNewsText(body))
    expect(preview).toContain('a <b и c = "d > 0')
    expect(preview).toContain("Собрание в пятницу.")
  })

  it("counts all words in unclosed comparisons and after angle text", () => {
    expect(estimateReadingTime(stored("unclosed comparison"))).toBe(1)
    expect(estimateReadingTime(`x <y ${"word ".repeat(660)} > tail`)).toBe(3)
  })

  it.each([
    "List<A>",
    "List<B>",
    "List<I>",
    "List<S>",
    "List<U>",
    "List<P>",
    "List<Q>",
    "Type<Em>",
    "Список<A>",
  ])("keeps word-adjacent bare tag %j visible across render modes and preview", async (token) => {
    const body = `Use ${token} here.`
    for (const content of [body, `## Title\n\n${body}`]) {
      const { container, unmount } = render(<NewsDetailBody content={content} />)
      expect(container.textContent).toContain(token)
      expectInert(container)
      unmount()

      const server = document.createElement("template")
      server.innerHTML = renderToString(<NewsDetailBody content={content} />)
      expect(server.content.textContent).toContain(token)
      expectInert(server.content)
    }

    expect(markdownToPreviewText(await sanitizeNewsText(body))).toContain(token)
  })

  it("keeps word-adjacent bare tag visible inside block HTML across render modes and preview", async () => {
    const body = "<p>Type List<P> here</p>"
    const markdown = render(<NewsDetailBody content={`## Title\n\n${body}`} />)
    await waitFor(() => expect(markdown.container.querySelector("p")).not.toBeNull())
    expect(markdown.container.querySelector("p")?.textContent).toBe("Type List<P> here")
    expectInert(markdown.container)
    markdown.unmount()

    const plain = render(<NewsDetailBody content={body} />)
    expect(plain.container.textContent).toContain("List<P>")
    expectInert(plain.container)
    plain.unmount()

    const server = document.createElement("template")
    server.innerHTML = renderToString(<NewsDetailBody content={`## Title\n\n${body}`} />)
    expect(server.content.textContent).toContain("List<P>")
    expectInert(server.content)

    expect(markdownToPreviewText(await sanitizeNewsText(body))).toContain("List<P>")
  })

  it("renders ordinary bold and italic tags while keeping word-adjacent bare tags visible", async () => {
    const bold = render(<NewsDetailBody content={"## Title\n\n<b>bold</b>"} />)
    await waitFor(() => expect(bold.container.querySelector("b")?.textContent).toBe("bold"))
    expectInert(bold.container)
    bold.unmount()

    const italic = render(<NewsDetailBody content={"## Title\n\n<i>italic</i>"} />)
    await waitFor(() => expect(italic.container.querySelector("i")?.textContent).toBe("italic"))
    expectInert(italic.container)
    italic.unmount()

    const mixed = render(
      <NewsDetailBody content={"## Title\n\n<b>Use List<B> and <i>List<I></i></b>"} />
    )
    await waitFor(() => expect(mixed.container.querySelector("b i")).not.toBeNull())
    expect(mixed.container.querySelector("b")?.textContent).toContain("Use List<B> and ")
    expect(mixed.container.querySelector("b i")?.textContent).toBe("List<I>")
    expect(mixed.container.textContent).toContain("List<B>")
    expect(mixed.container.textContent).toContain("List<I>")
    expectInert(mixed.container)
    mixed.unmount()
  })

  it.each([
    ['List<A href="javascript:alert(1)">x</a>', null],
    ['List<B onclick="alert(1)">x', null],
    ["List<A<script>alert(1)</script>>", null],
    ["List<B><script>alert(1)</script>", "List<B>"],
    ["List<B></b", "List<B>"],
  ] as const)("keeps dangerous or broken word-adjacent tag %j inert", async (body, visible) => {
    for (const content of [body, `## Title\n\n${body}`]) {
      const { container, unmount } = render(<NewsDetailBody content={content} />)
      await act(async () => {
        await Promise.resolve()
      })
      if (visible !== null) expect(container.textContent).toContain(visible)
      expectInert(container)
      unmount()

      const server = document.createElement("template")
      server.innerHTML = renderToString(<NewsDetailBody content={content} />)
      if (visible !== null) expect(server.content.textContent).toContain(visible)
      expectInert(server.content)
    }
  })
})
