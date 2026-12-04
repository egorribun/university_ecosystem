import { describe, expect, it } from "vitest"
import { markdownToPreviewText } from "../markdownPreview"

describe("markdownToPreviewText", () => {
  it("returns an empty preview for empty or syntax-only content", () => {
    expect(markdownToPreviewText("")).toBe("")
    expect(markdownToPreviewText("---\n\n***\n|---|:---:|\n===\n```\n")).toBe("")
  })

  it("joins a paragraph's lines with single spaces and closes it before the next one", () => {
    expect(markdownToPreviewText("  First line\r\nsecond\t line \n\n third  ")).toBe(
      "First line second line. third"
    )
  })

  it("closes a heading without punctuation instead of running it into the text below", () => {
    // The seeded news card: "Итоги рейтинга По результатам…" read as one sentence.
    expect(
      markdownToPreviewText("## Итоги рейтинга\n\nПо результатам года вуз вошёл в топ-20")
    ).toBe("Итоги рейтинга. По результатам года вуз вошёл в топ-20")
    // A heading is a block of its own even without a blank line, ATX or setext.
    expect(markdownToPreviewText("# Новости\nТекст без точки")).toBe("Новости. Текст без точки")
    expect(markdownToPreviewText("Итоги\n=====\nТекст")).toBe("Итоги. Текст")
    // The final block keeps its own ending: nothing follows it.
    expect(markdownToPreviewText("### Методология")).toBe("Методология")
  })

  it("keeps soft line breaks, list continuations and quote paragraphs in one sentence", () => {
    expect(markdownToPreviewText("Первая строка\nвторая строка\n\nНовый абзац")).toBe(
      "Первая строка вторая строка. Новый абзац"
    )
    expect(
      markdownToPreviewText(
        "- пункт один\n  продолжение\n- пункт два\n* пункт три\n1. пункт четыре"
      )
    ).toBe("пункт один продолжение. пункт два. пункт три. пункт четыре")
    // A quote interrupts a paragraph; its own lines, lazy ones included, continue it.
    expect(
      markdownToPreviewText(
        "Абзац\n> цитата\n> дальше\nленивое продолжение\n\n> вторая цитата\n- пункт"
      )
    ).toBe("Абзац. цитата дальше ленивое продолжение. вторая цитата. пункт")
    // Every table row is a block, and so is the text right after the table.
    expect(markdownToPreviewText("| A | B |\n|---|---|\n| 1 | 2 |\nПосле таблицы")).toBe(
      "A B. 1 2. После таблицы"
    )
  })

  it("adds no full stop after a block that already ends in punctuation", () => {
    const blocks = [
      "# Почему это важно?",
      "Ответ!",
      "Итак…",
      "Программа:",
      "- первое;",
      "- второе,",
      "Тире —",
      "Диапазон 10–",
      "Цитата «Как дела?»",
      '> Он сказал: "да."',
      "Мнение 'ok!'",
      "Кавычки “так.”",
      "Апостроф ‘так.’",
      "(см. ниже.)",
      "[1.]",
      "Итоги\\.",
      "Последний",
    ]
    expect(markdownToPreviewText(blocks.join("\n\n"))).toBe(
      "Почему это важно? Ответ! Итак… Программа: первое; второе, Тире — Диапазон 10– " +
        "Цитата «Как дела?» Он сказал: \"да.\" Мнение 'ok!' Кавычки “так.” Апостроф ‘так.’ " +
        "(см. ниже.) [1.] Итоги. Последний"
    )
  })

  it("closes a block that ends in a closing quote or bracket without punctuation", () => {
    expect(markdownToPreviewText("### Курс «Этика ИИ»\n\nНабор (2026)\n\nКонец")).toBe(
      "Курс «Этика ИИ». Набор (2026). Конец"
    )
  })

  it("skips blocks that keep no words", () => {
    expect(
      markdownToPreviewText(
        "# ![](/media/a.webp)\n\nТекст\n![](/media/c.webp)\n\n![](/media/b.webp)\n\nЕщё"
      )
    ).toBe("Текст. Ещё")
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
      "Итоги рейтинга. Университет занял 18-е место среди вузов. " +
        "Показатель Значение. Общий балл 87.4. " +
        "Стоимость диплома — работодатели ценят выпускников. " +
        "Ректор поблагодарил студентов. Методология. " +
        "Рейтинг RAEX учитывает качество образования."
    )
  })

  it("removes nested block markers but keeps hashtags, signs and numbers", () => {
    expect(markdownToPreviewText("> - [x] done\n> > deep\n+ plus\n1) one\n12. twelve")).toBe(
      "done. deep. plus. one. twelve"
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
