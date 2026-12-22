import { isValidElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  articleFragmentToReactNodes,
  articleHtmlToText,
  decodeArticleAttribute,
  decodeArticleText,
  sanitizeArticleFragment,
  sanitizeArticleHtml,
  sanitizeArticleUrl,
} from "../sanitizeArticleHtml"

type SetHtmlFn = (
  html: string,
  options: { sanitizer: { elements: string[]; attributes: string[] } }
) => void

describe("sanitizeArticleHtml edge cases", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    delete (HTMLTemplateElement.prototype as HTMLTemplateElement & { setHTML?: SetHtmlFn }).setHTML
    const win = window as Window & { trustedTypes?: unknown; __ttAppPolicy?: unknown }
    delete win.trustedTypes
    delete win.__ttAppPolicy
    vi.restoreAllMocks()
  })

  it("passes the full editorial elements and attributes allowlist to native template.setHTML", () => {
    let capturedOptions: { sanitizer: { elements: string[]; attributes: string[] } } | undefined
    const setHTML: SetHtmlFn = function (this: HTMLTemplateElement, html, options) {
      capturedOptions = options
      this.innerHTML = html
    }
    ;(HTMLTemplateElement.prototype as HTMLTemplateElement & { setHTML?: SetHtmlFn }).setHTML =
      setHTML

    const html = sanitizeArticleHtml('<h2 id="intro">Title</h2><p><a href="/about">Link</a></p>')
    expect(html).toContain('<h2 id="intro">Title</h2>')
    expect(capturedOptions).toBeDefined()
    expect(capturedOptions?.sanitizer.elements).toEqual(
      expect.arrayContaining(["p", "a", "img", "table", "h1", "h6", "code", "pre"])
    )
    expect(capturedOptions?.sanitizer.attributes).toEqual(
      expect.arrayContaining(["id", "href", "src", "colspan", "rowspan", "class", "loading"])
    )
  })

  it("allows colons in non-leading segments of relative image URLs and trims sanitized URLs", () => {
    expect(sanitizeArticleUrl("src", "/images/campus:2026.png")).toBe("/images/campus:2026.png")
    expect(sanitizeArticleUrl("href", "  https://example.com/news  ")).toBe(
      "https://example.com/news"
    )
  })

  it("keeps an inline image whose data URL is wrapped in whitespace", () => {
    expect(sanitizeArticleUrl("src", "\n  data:image/png;base64,iVBORw0KGgo=\t ")).toBe(
      "data:image/png;base64,iVBORw0KGgo="
    )
    expect(sanitizeArticleUrl("src", " data:text/html;base64,PGI+")).toBeNull()
  })

  it("preserves raw CRLF text without entity references and preserves < in decoded attributes", () => {
    expect(decodeArticleText("line1\r\nline2")).toBe("line1\r\nline2")
    expect(decodeArticleAttribute("&amp;<tag>")).toBe("&<tag>")
  })

  it("strips noscript subtrees from articleHtmlToText", () => {
    expect(articleHtmlToText("<noscript>hidden fallback</noscript><p>Visible</p>")).toBe("Visible")
  })

  it("avoids double-decoding DOM URL attributes and writes normalized trimmed URLs back", () => {
    const doubleEncoded = sanitizeArticleHtml(
      '<a href="https://example.com/?x=&amp;lt;1&amp;gt;">Link</a>'
    )
    expect(doubleEncoded).toContain('href="https://example.com/?x=&amp;lt;1&amp;gt;"')

    const trimmed = sanitizeArticleHtml('<a href="  https://example.com/path  ">Trim</a>')
    expect(trimmed).toContain('href="https://example.com/path"')
  })

  it("keeps existing heading ids intact when restoreHeadingIds receives override ids", () => {
    const fragment = sanitizeArticleFragment('<h2 id="keep-me">Heading</h2>', ["override-id"])
    expect(fragment).not.toBeNull()
    expect(fragment?.querySelector("h2")?.getAttribute("id")).toBe("keep-me")
  })

  it("parses article HTML when document exists without a global window", () => {
    vi.stubGlobal("window", undefined)
    expect(sanitizeArticleHtml("<p>Server DOM</p>")).toBe("<p>Server DOM</p>")
  })

  it("re-sanitizes raw DocumentFragments and enforces numeric attribute patterns in React nodes", () => {
    const template = document.createElement("template")
    template.innerHTML =
      '<a href="javascript:alert(1)" onclick="evil()">Safe</a>' +
      '<table><tbody><tr><td colspan="12" rowspan="x2">Cell</td></tr></tbody></table>' +
      '<img src="/pic.png" width="120" height="80" alt="Pic" />' +
      '<img src="/bad.png" width="x120" height="x80" alt="Bad" />'

    const nodes = articleFragmentToReactNodes(template.content)
    const link = nodes[0]
    expect(isValidElement<{ href?: string; onclick?: string }>(link)).toBe(true)
    if (isValidElement<{ href?: string; onclick?: string }>(link)) {
      expect(link.props.href).toBeUndefined()
      expect(link.props.onclick).toBeUndefined()
    }

    const table = nodes[1]
    expect(isValidElement<{ children?: unknown }>(table)).toBe(true)
    const serializedTable = JSON.stringify(table)
    expect(serializedTable).toContain('"colSpan":12')
    expect(serializedTable).not.toContain("rowSpan")

    const validImg = nodes[2]
    expect(isValidElement<{ width?: number; height?: number }>(validImg)).toBe(true)
    if (isValidElement<{ width?: number; height?: number }>(validImg)) {
      expect(validImg.props.width).toBe(120)
      expect(validImg.props.height).toBe(80)
    }

    const badImg = nodes[3]
    expect(isValidElement<{ width?: number; height?: number }>(badImg)).toBe(true)
    if (isValidElement<{ width?: number; height?: number }>(badImg)) {
      expect(badImg.props.width).toBeUndefined()
      expect(badImg.props.height).toBeUndefined()
    }
  })

  it("escapes double and single quotes when falling back to plain text under enforced Trusted Types", () => {
    const win = window as Window & { trustedTypes?: unknown; __ttAppPolicy?: unknown }
    win.trustedTypes = {}
    win.__ttAppPolicy = false
    const result = sanitizeArticleHtml("<p>Say \"hi\" & 'bye'</p>")
    expect(result).toBe("Say &quot;hi&quot; &amp; &#39;bye&#39;")
  })

  it("excludes template text inside foreign SVG and MathML containers in articleHtmlToText", () => {
    expect(articleHtmlToText("<svg><template>hidden-svg</template></svg>")).toBe("")
    expect(articleHtmlToText("<math><template>hidden-math</template></math>")).toBe("")
  })
})
