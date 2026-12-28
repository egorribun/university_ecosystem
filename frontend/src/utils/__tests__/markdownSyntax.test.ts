import { describe, expect, it } from "vitest"

import { hasMarkdownSyntax } from "@/utils/markdownSyntax"

/** What the single pass stands in for: it answers alike, in cubic time. */
const LINK = /\[.+\]\(.+\)/m

/** Every string of up to `length` of these characters. */
function* strings(alphabet: readonly string[], length: number): Generator<string> {
  yield ""
  if (length === 0) return
  for (const head of alphabet) {
    for (const tail of strings(alphabet, length - 1)) yield head + tail
  }
}

describe("hasMarkdownSyntax", () => {
  it("finds a link exactly where the pattern finds one", () => {
    const differing: string[] = []
    let found = 0
    for (const text of strings(["[", "]", "(", ")", "a", "\n"], 7)) {
      const answer = hasMarkdownSyntax(text)
      if (answer) found += 1
      if (answer !== LINK.test(text)) differing.push(text)
    }

    expect(differing).toEqual([])
    expect(found).toBeGreaterThan(0)
  })

  it.each([
    ["on one line", "see [the page](/page)", true],
    ["with brackets around the text", "[[a]](b)", true],
    ["split by a line feed", "[a](\nb)", false],
    ["split by a carriage return", "[a]\r(b)", false],
    ["split by a line separator", "[a](b\u2028)", false],
    ["split by a paragraph separator", "[a\u2029](b)", false],
    ["on the second of two lines", "plain\r\n[a](b)", true],
    ["without any text", "[](b)", false],
    ["without any address", "[a]()", false],
  ])("reads a link %s", (_case, text, expected) => {
    expect(hasMarkdownSyntax(text)).toBe(expected)
    expect(LINK.test(text)).toBe(expected)
  })

  it.each(["# Title", "*emphasis*", "- item", "1. item", "```", "|a|b|", "---"])(
    "still knows %j",
    (text) => {
      expect(hasMarkdownSyntax(text)).toBe(true)
    }
  )

  it("leaves plain text to the plain renderer", () => {
    expect(hasMarkdownSyntax("Just words.\n\n> A quote")).toBe(false)
  })
})
