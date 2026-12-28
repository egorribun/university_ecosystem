import { Lexer } from "marked"
import { afterEach, describe, expect, it, vi } from "vitest"

import { lexArticle, MAX_TABLE_CELLS } from "@/utils/articleLexer"

afterEach(() => {
  vi.restoreAllMocks()
})

// The documented limit, written out so that a changed limit is a decision.
const LIMIT = 10_000

/** A table of `columns` and `rows`, the header row being the first of them. */
const table = (columns: number, rows: number, row = "x") =>
  [`|${"h|".repeat(columns)}`, `|${"-|".repeat(columns)}`, ...Array(rows - 1).fill(row)].join("\n")

/** How many cells marked queued to be read while lexing `body`. */
const lexCounting = (body: string) => {
  const cells = vi.spyOn(Lexer.prototype, "inline")
  const tokens = lexArticle(body)
  return { tokens, cells: cells.mock.calls.length }
}

describe("lexArticle tables", () => {
  it("keeps the documented limit", () => {
    expect(MAX_TABLE_CELLS).toBe(LIMIT)
  })

  it("does not make the cells of a wide table over short rows", () => {
    // 500 columns by 500 rows: a quarter of a million cells from 3 kB.
    const body = table(500, 500)

    const { tokens, cells } = lexCounting(body)

    expect([...tokens]).toEqual([{ type: "code", raw: body, text: body }])
    // Only the header, which tells whether this is a table at all.
    expect(cells).toBe(500)
  })

  it("builds a table that has exactly the limit of cells", () => {
    const { tokens, cells } = lexCounting(table(100, LIMIT / 100))

    expect(tokens.map((token) => token.type)).toEqual(["table"])
    // The header is read twice: once to ask marked whether this is a table.
    expect(cells).toBe(LIMIT + 100)
  })

  it("counts the cells of all tables of an article together", () => {
    const half = table(100, LIMIT / 200)

    const { tokens, cells } = lexCounting([half, half, table(2, 2)].join("\n\n"))

    const types = tokens.map((token) => token.type).filter((type) => type !== "space")
    expect(types).toEqual(["table", "table", "code"])
    // Each built table reads its header twice, the last one only asks about it.
    expect(cells).toBe(LIMIT + 2 * 100 + 2)
    // The next article starts from nothing.
    expect(lexArticle(table(2, 2)).map((token) => token.type)).toEqual(["table"])
  })

  it.each([
    ["lines underlined as headings", "a\n--\n"],
    ["a header and a delimiter of different widths", "a\n|-|-\n"],
  ])("does not read on to the end for %s", (_name, lines) => {
    const wholeTable = vi.spyOn(Lexer.rules.block.gfm.table, "exec")

    lexArticle(lines.repeat(20))

    expect(wholeTable).not.toHaveBeenCalled()
  })

  it("builds a table of a header alone at the end of an article", () => {
    expect(lexArticle("|a|\n|-|").map((token) => token.type)).toEqual(["table"])
  })

  it("leaves a table with one row more as it is written", () => {
    const body = table(100, LIMIT / 100 + 1)

    expect(lexArticle(body).map((token) => token.type)).toEqual(["code"])
  })

  it("goes on after a table it leaves as written", () => {
    const body = `${table(200, 200)}\n\n**after**`

    const tokens = lexArticle(body)

    expect(tokens.map((token) => token.type)).toEqual(["code", "paragraph"])
    expect(tokens[0]).toMatchObject({ text: table(200, 200) })
  })

  it("does not take for a table what marked does not", () => {
    // One column more under the header than in it.
    const body = [`|${"h|".repeat(200)}`, `|${"-|".repeat(201)}`, ...Array(200).fill("x")].join(
      "\n"
    )

    expect(lexArticle(body).map((token) => token.type)).toEqual(["paragraph"])
  })

  it("limits a table inside a quote too", () => {
    const body = table(200, 200)
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")

    const [quote] = lexArticle(body)

    expect(quote).toMatchObject({ type: "blockquote", tokens: [{ type: "code" }] })
  })
})
