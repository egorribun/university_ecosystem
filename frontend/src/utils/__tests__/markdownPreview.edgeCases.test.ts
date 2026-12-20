import { describe, expect, it } from "vitest"
import { markdownToPreviewText } from "../markdownPreview"

describe("markdownToPreviewText edge cases", () => {
  it("keeps lines starting with inline backtick code spans instead of dropping them as fences", () => {
    expect(markdownToPreviewText("`code` at start of line")).toBe("code at start of line")
    expect(markdownToPreviewText("``two`` backticks at start")).toBe("two backticks at start")
  })

  it("keeps lines starting with one or two tildes instead of dropping them as fences", () => {
    expect(markdownToPreviewText("~~struck~~ at start of line")).toBe("struck at start of line")
    expect(markdownToPreviewText("~approx ten minutes")).toBe("~approx ten minutes")
  })

  it("strips standalone ordered list and task markers that end at the line boundary", () => {
    expect(markdownToPreviewText("1.")).toBe("")
    expect(markdownToPreviewText("- [x]")).toBe("")
    expect(markdownToPreviewText("1.\nNext paragraph")).toBe("Next paragraph")
  })

  it("strips blockquote markers without a following space while preserving the quoted words", () => {
    expect(markdownToPreviewText(">compact quote")).toBe("compact quote")
    expect(markdownToPreviewText(">compact\n>second line")).toBe("compact second line")
  })

  it("treats only lines starting with optional whitespace and a pipe as table rows", () => {
    expect(markdownToPreviewText("Alpha | Beta\ncontinued")).toBe("Alpha | Beta continued")
    expect(markdownToPreviewText("A|B")).toBe("A|B")
    expect(markdownToPreviewText("  | Indented | Row |")).toBe("Indented Row")
  })

  it("separates adjacent table cells with a space when pipes have no surrounding whitespace", () => {
    expect(markdownToPreviewText("|CellA|CellB|")).toBe("CellA CellB")
  })

  it("unwraps multi-backtick inline code spans cleanly without stray delimiters", () => {
    expect(markdownToPreviewText("Run ``npm test`` now")).toBe("Run npm test now")
  })

  it("unwraps triple-underscore emphasis and nested underscore emphasis", () => {
    expect(markdownToPreviewText("___bold italic___")).toBe("bold italic")
    expect(markdownToPreviewText("__bold *and italic*__")).toBe("bold and italic")
  })
})
