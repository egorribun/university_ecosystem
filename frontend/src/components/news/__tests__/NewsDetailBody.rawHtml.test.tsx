import { act, render, screen } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NewsDetailBody } from "@/components/news/NewsDetailBody"
import { deferred } from "@/tests/helpers/testHarness"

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

const VOID_TAGS = [
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
] as const

const DROPPED_CONTENT_TAGS = [
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "object",
  "script",
  "style",
  "template",
  "textarea",
  "title",
  "xmp",
] as const

describe("NewsDetailBody raw inline HTML handling", () => {
  beforeEach(() => {
    ensureWasmSanitizerInitialized.mockReset().mockResolvedValue(false)
    sanitizeArticleFragment.mockReset()
    if (sanitizerState.real) {
      sanitizeArticleFragment.mockImplementation(sanitizerState.real)
    }
  })

  it.each(VOID_TAGS)(
    "treats inline HTML void tag <%s> as standalone so an enclosed link stays intact",
    (tag) => {
      render(
        <NewsDetailBody
          content={[
            "| Section | Note |",
            "| --- | --- |",
            `| Prefix <${tag}><a href="https://example.edu">read </${tag}>more</a> | ok |`,
          ].join("\n")}
        />
      )

      expect(screen.getByRole("link", { name: "read more" })).toHaveAttribute(
        "href",
        "https://example.edu"
      )
    }
  )

  it.each(DROPPED_CONTENT_TAGS)("omits enclosed text inside inline <%s> elements", (tag) => {
    render(<NewsDetailBody content={`# Article\n\nPrefix <${tag}>hidden secret</${tag}> suffix`} />)

    expect(screen.getByText(/Prefix/)).toBeInTheDocument()
    expect(screen.getByText(/suffix/)).toBeInTheDocument()
    expect(screen.queryByText(/hidden secret/)).not.toBeInTheDocument()
  })

  it("renders every one of many sibling raw elements", () => {
    const words = Array.from({ length: 120 }, (_, index) => `word${index}`)
    const { container } = render(
      <NewsDetailBody
        content={`# Article\n\n${words.map((word) => `<em>${word}</em>`).join(" ")}`}
      />
    )

    expect(Array.from(container.querySelectorAll("em"), (node) => node.textContent)).toEqual(words)
  })

  it("treats a self-closing inline container tag as standalone", () => {
    render(
      <NewsDetailBody
        content={'# Article\n\nPrefix <span/><a href="https://example.edu">read </span>more</a>'}
      />
    )

    expect(screen.getByRole("link", { name: "read more" })).toHaveAttribute(
      "href",
      "https://example.edu"
    )
  })

  it("does not mistake a slash-angle sequence inside an attribute value for a self-closing tag", () => {
    render(
      <NewsDetailBody
        content={'# Article\n\n<a href="https://example.edu" title="a/>b">Read **docs**</a>'}
      />
    )

    const link = screen.getByRole("link", { name: "Read docs" })
    expect(link).toHaveAttribute("href", "https://example.edu")
    expect(link).toHaveAttribute("title", "a/>b")
  })

  it("ignores closing tag markup embedded inside an HTML comment", () => {
    render(
      <NewsDetailBody
        content={'# Article\n\n<a href="https://example.edu">first <!-- </a> --> second</a>'}
      />
    )

    expect(screen.getByRole("link", { name: "first second" })).toHaveAttribute(
      "href",
      "https://example.edu"
    )
  })

  it("ignores plain text starting with a closing tag prefix when pairing inline HTML", () => {
    render(
      <NewsDetailBody
        content={'# Article\n\n<a href="https://example.edu">*emphasis*</a incomplete</a>'}
      />
    )

    expect(screen.getByRole("link", { name: "emphasis</a incomplete" })).toHaveAttribute(
      "href",
      "https://example.edu"
    )
  })

  it("keeps nested dropped raw elements balanced so trailing inner content never leaks", () => {
    render(
      <NewsDetailBody
        content={"# Article\n\nPrefix <script>outer <script>inner</script> leaked</script> tail"}
      />
    )

    expect(screen.getByText(/Prefix/)).toBeInTheDocument()
    expect(screen.getByText(/tail/)).toBeInTheDocument()
    expect(screen.queryByText(/leaked/)).not.toBeInTheDocument()
  })

  it("does not push an inner self-closing tag with the same name onto the open-tag stack", () => {
    render(
      <NewsDetailBody
        content={"# Article\n\nPrefix <script>first <script/> second</script> tail"}
      />
    )

    expect(screen.getByText(/Prefix/)).toBeInTheDocument()
    expect(screen.getByText(/tail/)).toBeInTheDocument()
    expect(screen.queryByText(/first/)).not.toBeInTheDocument()
    expect(screen.queryByText(/second/)).not.toBeInTheDocument()
  })

  it("preserves text immediately following a leading unclosed raw tag", () => {
    render(<NewsDetailBody content="<strong>Opening **text**" />)

    expect(screen.getByText(/Opening/)).toBeInTheDocument()
    expect(screen.getByText("text")).toBeInTheDocument()
  })

  it("preserves text immediately following a leading standalone raw void tag", () => {
    render(<NewsDetailBody content="<br/>After **break**" />)

    expect(screen.getByText(/After/)).toBeInTheDocument()
    expect(screen.getByText("break")).toBeInTheDocument()
  })

  it("skips async WASM sanitizer initialization when synchronous sanitization succeeds", () => {
    render(<NewsDetailBody content={'# Heading\n\n<a href="https://example.edu">Docs</a>'} />)

    expect(screen.getByRole("link", { name: "Docs" })).toHaveAttribute(
      "href",
      "https://example.edu"
    )
    expect(ensureWasmSanitizerInitialized).not.toHaveBeenCalled()
  })

  it("recovers and upgrades raw HTML after an initial sanitization error once WASM initializes", async () => {
    const initialization = deferred<boolean>()
    ensureWasmSanitizerInitialized.mockReturnValue(initialization.promise)
    sanitizeArticleFragment.mockImplementationOnce(() => {
      throw new Error("sanitizer unavailable")
    })

    render(<NewsDetailBody content={'# Heading\n\n<a href="https://example.edu">Docs</a>'} />)

    expect(screen.queryByRole("link", { name: "Docs" })).not.toBeInTheDocument()
    expect(screen.getByText("Docs")).toBeInTheDocument()

    await act(async () => {
      initialization.resolve(true)
      await initialization.promise
    })

    expect(screen.getByRole("link", { name: "Docs" })).toHaveAttribute(
      "href",
      "https://example.edu"
    )
  })

  it("keeps plain-text fallback without retrying when WASM initialization reports false", async () => {
    const initialization = deferred<boolean>()
    ensureWasmSanitizerInitialized.mockReturnValue(initialization.promise)
    sanitizeArticleFragment.mockImplementationOnce(() => null)

    render(<NewsDetailBody content={'# Heading\n\n<a href="https://example.edu">Docs</a>'} />)

    expect(screen.queryByRole("link", { name: "Docs" })).not.toBeInTheDocument()
    expect(screen.getByText("Docs")).toBeInTheDocument()

    await act(async () => {
      initialization.resolve(false)
      await initialization.promise
    })

    expect(screen.queryByRole("link", { name: "Docs" })).not.toBeInTheDocument()
    expect(screen.getByText("Docs")).toBeInTheDocument()
  })

  it("renders enclosed Markdown unwrapped when sanitization yields multiple sibling nodes", () => {
    sanitizeArticleFragment.mockImplementationOnce(() => {
      const fragment = document.createDocumentFragment()
      const firstLink = document.createElement("a")
      firstLink.setAttribute("href", "https://example.edu")
      const secondLink = document.createElement("a")
      secondLink.setAttribute("href", "https://example.edu/second")
      fragment.append(firstLink, secondLink)
      return fragment
    })

    render(
      <NewsDetailBody content={'# Heading\n\n<a href="https://example.edu">Read **more**</a>'} />
    )

    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(screen.getByText(/Read/)).toBeInTheDocument()
    expect(screen.getByText("more")).toBeInTheDocument()
  })

  it("strips tags from block raw HTML during SSR and when sanitization returns null", () => {
    const rawBlockHtml = "# Heading\n\n<div>Hello <b>world</b></div>"
    const ssrHtml = renderToString(<NewsDetailBody content={rawBlockHtml} />)
    const ssrDoc = new DOMParser().parseFromString(ssrHtml, "text/html")
    expect(ssrDoc.body.textContent).toContain("Hello world")
    expect(ssrDoc.body.textContent).not.toContain("<div>")
    expect(ssrDoc.body.textContent).not.toContain("<b>")

    sanitizeArticleFragment.mockReturnValueOnce(null)
    const { container } = render(<NewsDetailBody content={rawBlockHtml} />)
    expect(screen.getByText("Hello world")).toBeInTheDocument()
    expect(container.textContent).not.toContain("<div>")
    expect(container.textContent).not.toContain("<b>")
  })

  it("sanitizes each nested raw tag once, not once more for every tag around it", () => {
    const depth = 100
    // The titles make every tag a source of its own.
    const opening = Array.from({ length: depth }, (_, level) => `<b title="${level}">`).join("")
    const { container } = render(
      <NewsDetailBody content={`# Article\n\n${opening}<br>deep${"</b>".repeat(depth)}`} />
    )

    // Every <b> and the <br> inside the innermost one.
    expect(sanitizeArticleFragment).toHaveBeenCalledTimes(depth + 1)
    expect(container.querySelector(`p > ${Array(depth).fill("b").join(" > ")} > br`)).not.toBeNull()
    expect(screen.getByText("deep")).toBeInTheDocument()
  })

  it("removes unsafe elements and attributes at every level of nested raw tags", () => {
    const { container } = render(
      <NewsDetailBody
        content={[
          "# Article",
          "",
          '<b onclick="x()"><i><a href="javascript:alert(1)">link <img src="/p.png" onerror="x()">' +
            '<span onmouseover="x()">span</span><script>hidden</script></a></i></b>',
        ].join("\n")}
      />
    )

    expect(container.querySelector("p > b > i > a > img")).toHaveAttribute("src", "/p.png")
    expect(container.querySelector("p > b > i > a")).not.toHaveAttribute("href")
    expect(container.querySelector("script, span")).toBeNull()
    const attributes = [...container.querySelectorAll("p, p *")].flatMap((element) =>
      element.getAttributeNames()
    )
    expect(attributes.filter((name) => name.startsWith("on"))).toEqual([])
    expect(screen.getByText(/span/)).toBeInTheDocument()
    expect(screen.queryByText(/hidden/)).not.toBeInTheDocument()
  })
})

/** How often the raw token "<b>" is read while the article with `body` renders. */
const tagReads = (body: string): number => {
  const exec = RegExp.prototype.exec
  let reads = 0
  const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (
    this: RegExp,
    text: string
  ) {
    if (text === "<b>") reads += 1
    return exec.call(this, text)
  })
  try {
    render(<NewsDetailBody content={`# Article\n\n${body}`} />).unmount()
  } finally {
    spy.mockRestore()
  }
  return reads
}

describe("NewsDetailBody with many raw tags in one paragraph", () => {
  it.each([
    ["never closed", (size: number) => "<b>w ".repeat(size)],
    ["nested", (size: number) => "<b>".repeat(size) + "w" + "</b>".repeat(size)],
  ])("reads each tag a few times, not once per earlier tag, when %s", (_shape, body) => {
    expect(tagReads(body(200))).toBeLessThanOrEqual(2.5 * tagReads(body(100)))
  })
})
