import type { Tokens } from "marked"
import { describe, expect, it } from "vitest"
import { MAX_ARTICLE_NESTING, getRawHtmlTag, matchRawHtmlTags } from "@/utils/rawHtmlTags"

const html = (raw: string): Tokens.Tag => ({
  type: "html",
  raw,
  inLink: false,
  inRawBlock: false,
  text: raw,
  block: false,
})

const text = (raw: string): Tokens.Text => ({
  type: "text",
  raw,
  text: raw,
})

describe("MAX_ARTICLE_NESTING", () => {
  it("caps article nesting depth at 100", () => {
    expect(MAX_ARTICLE_NESTING).toBe(100)
  })
})

describe("getRawHtmlTag", () => {
  it.each([
    "",
    "text <b>",
    " <b>",
    "<>",
    "</>",
    "<1a>",
    "<-a>",
    "<:a>",
    "<!DOCTYPE html>",
    '<?xml version="1.0"?>',
  ])("returns null for non-tag source %j", (source) => {
    expect(getRawHtmlTag(source)).toBeNull()
  })

  it("parses single-letter, uppercase, digit, hyphen, and colon tag names", () => {
    expect(getRawHtmlTag("<b>")).toEqual({ name: "b", closing: false, selfClosing: false })
    expect(getRawHtmlTag("<X1-Y:Z>")).toEqual({
      name: "x1-y:z",
      closing: false,
      selfClosing: false,
    })
  })

  it("allows multiple whitespace characters before or after the closing slash", () => {
    expect(getRawHtmlTag("<\t\n /strong>")).toEqual({
      name: "strong",
      closing: true,
      selfClosing: false,
    })
    expect(getRawHtmlTag("</\t\n strong>")).toEqual({
      name: "strong",
      closing: true,
      selfClosing: false,
    })
  })

  it("recognizes self-closing syntax only on opening tags ending with slash and angle", () => {
    expect(getRawHtmlTag("<span/>")).toEqual({ name: "span", closing: false, selfClosing: true })
    expect(getRawHtmlTag("<span/\t\n>")).toEqual({
      name: "span",
      closing: false,
      selfClosing: true,
    })
    expect(getRawHtmlTag("</span/>")).toEqual({ name: "span", closing: true, selfClosing: false })
    expect(getRawHtmlTag("<span/> trailing")).toEqual({
      name: "span",
      closing: false,
      selfClosing: false,
    })
    expect(getRawHtmlTag("<span/")).toEqual({ name: "span", closing: false, selfClosing: false })
    expect(getRawHtmlTag('<a href="https://e.edu/">')).toEqual({
      name: "a",
      closing: false,
      selfClosing: false,
    })
  })
})

describe("matchRawHtmlTags", () => {
  it.each([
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
  ])("does not pair void element %j even without a self-closing slash", (tag) => {
    expect(matchRawHtmlTags([html(`<${tag}>`), text("x"), html(`</${tag}>`)]).size).toBe(0)
  })

  it("matches tags case-insensitively and ignores uppercase void elements", () => {
    const tokens = [html("<IMG>"), html("</IMG>"), html("<SPAN>"), html("</Span>")]
    const closes = matchRawHtmlTags(tokens)
    expect(closes.size).toBe(1)
    expect(closes.get(2)).toBe(3)
  })

  it("ignores non-html tokens whose raw text looks like a closing tag", () => {
    const tokens = [html("<span>"), text("</span>"), html("</span>")]
    const closes = matchRawHtmlTags(tokens)
    expect(closes.size).toBe(1)
    expect(closes.get(0)).toBe(2)
  })

  it("ignores self-closing non-void tags when pairing enclosing tags", () => {
    const tokens = [html("<span>"), html("<span/>"), html("<span/\t\n>"), html("</span>")]
    const closes = matchRawHtmlTags(tokens)
    expect(closes.size).toBe(1)
    expect(closes.get(0)).toBe(3)
  })

  it("closes the innermost matching open tag when the same name is nested", () => {
    const tokens = [
      html("<span>"),
      html("<span>"),
      text("x"),
      html("</span>"),
      text("y"),
      html("</span>"),
    ]
    const closes = matchRawHtmlTags(tokens)
    expect(closes.size).toBe(2)
    expect(closes.get(1)).toBe(3)
    expect(closes.get(0)).toBe(5)
  })

  it("abandons every inner tag opened after the matched tag", () => {
    const tokens = [
      html("<b>"),
      html("<i>"),
      html("<em>"),
      html("</b>"),
      html("</i>"),
      html("</em>"),
      html("</b>"),
    ]
    const closes = matchRawHtmlTags(tokens)
    expect(closes.size).toBe(1)
    expect(closes.get(0)).toBe(3)
  })

  it("keeps outer open tags aligned when closing a tag abandons a nested duplicate name", () => {
    const tokens = [html("<i>"), html("<b>"), html("<i>"), html("</b>"), html("</i>")]
    const closes = matchRawHtmlTags(tokens)
    expect(closes.size).toBe(2)
    expect(closes.get(1)).toBe(3)
    expect(closes.get(0)).toBe(4)
  })

  it("ignores an extra closing tag after an earlier tag of the same name already closed", () => {
    const tokens = [html("<b>"), html("</b>"), html("<em>"), html("</b>"), html("</em>")]
    const closes = matchRawHtmlTags(tokens)
    expect(closes.size).toBe(2)
    expect(closes.get(0)).toBe(1)
    expect(closes.get(2)).toBe(4)
  })
})
