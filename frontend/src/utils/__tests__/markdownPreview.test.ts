import { describe, expect, it } from "vitest"
import { markdownToPreviewText } from "../markdownPreview"

describe("markdownToPreviewText", () => {
  it("returns an empty preview for empty or syntax-only content", () => {
    expect(markdownToPreviewText("")).toBe("")
    expect(markdownToPreviewText("---\n\n***\n|---|:---:|\n===\n```\n")).toBe("")
  })

  it("keeps plain text and joins its lines with single spaces", () => {
    expect(markdownToPreviewText("  First line\r\nsecond\t line \n\n third  ")).toBe(
      "First line second line third"
    )
  })

  it("turns the seeded rating article into readable prose", () => {
    // strip_html output: HTML tags removed, text serialized HTML-escaped.
    const sanitized = [
      "## Итоги рейтинга",
      "",
      "Университет занял **18-е место** среди вузов.",
      "",
      "| Показатель | Значение |",
      "|---|---|",
      "| Общий балл | 87.4 |",
      "",
      "- **Стоимость диплома** — работодатели ценят выпускников",
      "",
      "&gt; Ректор поблагодарил студентов.",
      "",
      "### Методология",
      "",
      "Рейтинг [RAEX](https://raex-rr.com) учитывает *качество образования*.",
      "",
      "---",
    ].join("\n")

    expect(markdownToPreviewText(sanitized)).toBe(
      "Итоги рейтинга Университет занял 18-е место среди вузов. " +
        "Показатель Значение Общий балл 87.4 " +
        "Стоимость диплома — работодатели ценят выпускников " +
        "Ректор поблагодарил студентов. Методология " +
        "Рейтинг RAEX учитывает качество образования."
    )
  })

  it("removes nested block markers but keeps hashtags, signs and numbers", () => {
    expect(markdownToPreviewText("> - [x] done\n> > deep\n+ plus\n1) one\n12. twelve")).toBe(
      "done deep plus one twelve"
    )
    expect(markdownToPreviewText("#hashtag -5 градусов, 2026 год")).toBe(
      "#hashtag -5 градусов, 2026 год"
    )
  })

  it("collapses links, images and code to their text and drops fences and definitions", () => {
    expect(
      markdownToPreviewText(
        [
          "![Обложка](/media/cover.webp) Читайте [документ][ref] и `npm run build`.",
          "```ts",
          "const value = 1",
          "~~~",
          "[ref]: https://example.com/doc",
        ].join("\n")
      )
    ).toBe("Обложка Читайте документ и npm run build. const value = 1")
  })

  it("unwraps every emphasis style, including nested emphasis", () => {
    expect(
      markdownToPreviewText("***оба*** __жирный__ _курсив_ ~~зачёркнуто~~ **жирный *и курсив***")
    ).toBe("оба жирный курсив зачёркнуто жирный и курсив")
  })

  it("leaves arithmetic, spaced asterisks and identifiers untouched", () => {
    expect(markdownToPreviewText("5 * 3 * 2, 2*3*4, snake_case_name и file_name_")).toBe(
      "5 * 3 * 2, 2*3*4, snake_case_name и file_name_"
    )
  })

  it("decodes the sanitizer's entities exactly once and keeps no-break spaces", () => {
    expect(markdownToPreviewText("R&amp;D &lt;b&gt; &amp;lt; 18&nbsp;мест")).toBe(
      "R&D <b> &lt; 18\u00a0мест"
    )
  })

  it("reads only the start of a long body", () => {
    const preview = markdownToPreviewText(`**${"слово ".repeat(500)}**`)
    expect(preview).toHaveLength(1999)
    expect(preview.startsWith("**слово слово")).toBe(true)
    // Unclosed delimiters on one long line: the bound keeps the scan short.
    expect(markdownToPreviewText(`${"*a ".repeat(5000)}*`)).toHaveLength(2000)
  })

  it("keeps backslash-escaped punctuation literal", () => {
    expect(markdownToPreviewText("\\*не курсив\\* и \\# не заголовок, \\| \\\\")).toBe(
      "*не курсив* и # не заголовок, | \\"
    )
    expect(markdownToPreviewText("\\- не список")).toBe("- не список")
  })
})
