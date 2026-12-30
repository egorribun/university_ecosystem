import type { Token } from "marked"
import { describe, expect, it } from "vitest"
import { getRawHtmlTag, matchRawHtmlTags } from "@/utils/rawHtmlTags"

const htmlToken = (raw: string): Token => ({
  type: "html",
  raw,
  text: raw,
  pre: false,
  block: false,
})

const textToken = (raw: string): Token => ({
  type: "text",
  raw,
  text: raw,
})

describe("getRawHtmlTag", () => {
  it.each([
    ["<a href=https://example.com/>", "a"],
    ["<img src=https://example.com/>", "img"],
    ["<div data-x=foo/>", "div"],
    ["<div data-x=/>", "div"],
    ["<a href=https://example.com/<x/>", "a"],
  ])("returns selfClosing: false for unquoted attribute ending in slash in %j", (source, name) => {
    expect(getRawHtmlTag(source)).toEqual({ name, closing: false, selfClosing: false })
  })

  it.each([
    ['<a title="a /> b">', "a"],
    ['<a title="/>">', "a"],
  ])("returns selfClosing: false for non-terminal slash-angle in %j", (source, name) => {
    expect(getRawHtmlTag(source)).toEqual({ name, closing: false, selfClosing: false })
  })

  it.each([
    ["<b/>", "b"],
    ["<h1/>", "h1"],
    ["< span/>", "span"],
    ["<span/ >", "span"],
    ["<custom-el:foo/>", "custom-el:foo"],
    ["<div data-x=foo />", "div"],
    ['<a href="x"/>', "a"],
    ["<a href='x'/>", "a"],
  ])("returns selfClosing: true for valid self-closing tag %j", (source, name) => {
    expect(getRawHtmlTag(source)).toEqual({ name, closing: false, selfClosing: true })
  })

  it.each([
    ["</div/>", "div"],
    ["</a>", "a"],
  ])("returns closing: true and selfClosing: false for closing tag %j", (source, name) => {
    expect(getRawHtmlTag(source)).toEqual({ name, closing: true, selfClosing: false })
  })

  it.each(["plain text", "<123>", "<>"])("returns null for non-tag string %j", (source) => {
    expect(getRawHtmlTag(source)).toBeNull()
  })
})

describe("matchRawHtmlTags", () => {
  it("pairs an opening tag whose unquoted attribute ends in a slash with its closing tag", () => {
    const tokens = [
      htmlToken("<a href=https://example.com/>"),
      textToken("link"),
      htmlToken("</a>"),
    ]
    const closes = matchRawHtmlTags(tokens)

    expect(closes.get(0)).toBe(2)
    expect(closes.size).toBe(1)
  })

  it("ignores void tags", () => {
    const tokens = [htmlToken("<br>"), textToken("line"), htmlToken("</br>")]

    expect(matchRawHtmlTags(tokens).size).toBe(0)
  })

  it("ignores self-closing tags", () => {
    const tokens = [htmlToken("<span/>"), textToken("text"), htmlToken("</span>")]

    expect(matchRawHtmlTags(tokens).size).toBe(0)
  })

  it("abandons inner unclosed tags when an outer tag closes", () => {
    const tokens = [
      htmlToken("<div>"),
      htmlToken("<span>"),
      htmlToken("<em>"),
      textToken("x"),
      htmlToken("</div>"),
      htmlToken("</span>"),
    ]
    const closes = matchRawHtmlTags(tokens)

    expect(closes.get(0)).toBe(4)
    expect(closes.has(1)).toBe(false)
    expect(closes.has(2)).toBe(false)
    expect(closes.size).toBe(1)
  })

  it("pairs nested tags of the same name from innermost to outermost", () => {
    const tokens = [
      htmlToken("<span>"),
      htmlToken("<span>"),
      textToken("x"),
      htmlToken("</span>"),
      htmlToken("</span>"),
    ]
    const closes = matchRawHtmlTags(tokens)

    expect(closes.get(1)).toBe(3)
    expect(closes.get(0)).toBe(4)
    expect(closes.size).toBe(2)
  })

  it("ignores non-html tokens, non-tag html tokens, and unmatched closing tags", () => {
    const tokens = [
      textToken("<b>"),
      htmlToken("plain text"),
      htmlToken("</div>"),
      htmlToken("<b>"),
      textToken("bold"),
      htmlToken("</b>"),
    ]
    const closes = matchRawHtmlTags(tokens)

    expect(closes.get(3)).toBe(5)
    expect(closes.size).toBe(1)
  })
})
