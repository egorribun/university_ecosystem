import type { Token, Tokens } from "marked"
import { describe, expect, it } from "vitest"

import { lexArticle } from "@/utils/articleLexer"

const NESTING_LIMIT = 100
const TABLE_LIMIT = 10_000

const childTokensOf = (token: Token | undefined): readonly Token[] =>
  (token as { tokens?: Token[] } | undefined)?.tokens ?? []

const firstBlockAtDepth = (tokens: readonly Token[], depth: number): Token | undefined => {
  let current: Token | undefined = tokens[0]
  for (let level = 0; level < depth; level += 1) {
    current = childTokensOf(current)[0]
  }
  return current
}

const listItemTokens = (token: Token | undefined): readonly Token[] =>
  token?.type === "list" ? ((token as Tokens.List).items[0]?.tokens ?? []) : []

const nestedList = (depth: number, leaf: string): string =>
  Array.from(
    { length: depth },
    (_, level) => `${"  ".repeat(level)}- ${level === depth - 1 ? leaf : "a"}`
  ).join("\n")

const table = (columns: number, rows: number, delimiter = "-"): string =>
  [
    `|${"h|".repeat(columns)}`,
    `|${`${delimiter}|`.repeat(columns)}`,
    ...Array(rows - 1).fill("x"),
  ].join("\n")

describe("lexArticle nesting", () => {
  it("parses blockquotes nested to the limit and leaves deeper ones as plain text", () => {
    const within = `${"> ".repeat(NESTING_LIMIT - 1)}**ok**`
    expect(firstBlockAtDepth(lexArticle(within), NESTING_LIMIT - 1)).toMatchObject({
      type: "paragraph",
      tokens: [{ type: "strong", text: "ok" }],
    })

    const atLimit = `${"> ".repeat(NESTING_LIMIT)}**ok**`
    expect(firstBlockAtDepth(lexArticle(atLimit), NESTING_LIMIT)).toEqual({
      type: "text",
      raw: "**ok**",
      text: "**ok**",
      escaped: false,
      tokens: [{ type: "text", raw: "**ok**", text: "**ok**", escaped: false }],
    })

    const tooDeep = `${"> ".repeat(NESTING_LIMIT + 1)}**deep**`
    expect(firstBlockAtDepth(lexArticle(tooDeep), NESTING_LIMIT)).toEqual({
      type: "text",
      raw: "> **deep**",
      text: "> **deep**",
      escaped: false,
      tokens: [{ type: "text", raw: "> **deep**", text: "> **deep**", escaped: false }],
    })
  })

  it("parses lists nested to the limit and leaves deeper ones as plain text", () => {
    const descend = (tokens: readonly Token[], levels: number): Token | undefined => {
      let current = tokens[0]
      for (let level = 1; level < levels; level += 1) {
        current = listItemTokens(current).at(-1)
      }
      return current
    }

    const within = descend(lexArticle(nestedList(NESTING_LIMIT - 1, "**ok**")), NESTING_LIMIT - 1)
    expect(within?.type).toBe("list")
    expect(listItemTokens(within)[0]).toMatchObject({
      type: "text",
      tokens: [{ type: "strong", text: "ok" }],
    })

    const atLimit = descend(lexArticle(nestedList(NESTING_LIMIT, "**ok**")), NESTING_LIMIT)
    expect(atLimit?.type).toBe("list")
    expect(listItemTokens(atLimit)[0]).toEqual({
      type: "text",
      raw: "**ok**",
      text: "**ok**",
      escaped: false,
      tokens: [{ type: "text", raw: "**ok**", text: "**ok**", escaped: false }],
    })

    const tooDeep = descend(lexArticle(nestedList(NESTING_LIMIT + 1, "**deep**")), NESTING_LIMIT)
    expect(tooDeep?.type).toBe("list")
    expect(listItemTokens(tooDeep).at(-1)).toEqual({
      type: "text",
      raw: "a\n- **deep**",
      text: "a\n- **deep**",
      escaped: false,
      tokens: [{ type: "text", raw: "a\n- **deep**", text: "a\n- **deep**", escaped: false }],
    })
  })

  it("limits a list continued directly from a blockquote at the nesting limit", () => {
    const leafList = (outerQuotes: number) => {
      const prefix = "> ".repeat(outerQuotes)
      return `${prefix}> - a\n${prefix}    - c`
    }

    const within = firstBlockAtDepth(lexArticle(leafList(NESTING_LIMIT - 3)), NESTING_LIMIT - 2)
    expect(within?.type).toBe("list")
    expect(listItemTokens(within).at(-1)?.type).toBe("list")

    const beyond = firstBlockAtDepth(lexArticle(leafList(NESTING_LIMIT - 2)), NESTING_LIMIT - 1)
    expect(beyond?.type).toBe("list")
    expect(listItemTokens(beyond).at(-1)).toEqual({
      type: "text",
      raw: "a\n  - c",
      text: "a\n  - c",
      escaped: false,
      tokens: [{ type: "text", raw: "a\n  - c", text: "a\n  - c", escaped: false }],
    })
  })

  it("restores nesting depth after a sibling container closes", () => {
    const prefix = "> ".repeat(50)
    const blank = `${"> ".repeat(49)}>`
    const body = [
      `${prefix}> first`,
      blank,
      `${prefix}${"> ".repeat(49)}**ok**`,
      blank,
      `${prefix}${"> ".repeat(51)}**deep**`,
    ].join("\n")

    const container = firstBlockAtDepth(lexArticle(body), 49)
    expect(container?.type).toBe("blockquote")
    const blocks = childTokensOf(container).filter((token) => token.type !== "space")
    expect(blocks).toHaveLength(3)
    expect(firstBlockAtDepth(blocks.slice(1, 2), 49)).toMatchObject({
      type: "paragraph",
      tokens: [{ type: "strong", text: "ok" }],
    })
    expect(firstBlockAtDepth(blocks.slice(2, 3), 50)).toEqual({
      type: "text",
      raw: "> **deep**",
      text: "> **deep**",
      escaped: false,
      tokens: [{ type: "text", raw: "> **deep**", text: "> **deep**", escaped: false }],
    })
  })

  it("stops parsing nested inline emphasis past the nesting limit", () => {
    const nestedEm = (depth: number) => `${"*a ".repeat(depth)}\`x\`${" a*".repeat(depth)}`
    const innerAt = (body: string, depth: number) => {
      let current = childTokensOf(lexArticle(body)[0])[0]
      for (let level = 1; level < depth; level += 1) {
        current = childTokensOf(current).find((token) => token.type === "em")
      }
      return current
    }

    const within = innerAt(nestedEm(NESTING_LIMIT - 1), NESTING_LIMIT - 1)
    expect(within?.type).toBe("em")
    expect(childTokensOf(within).map((token) => token.type)).toEqual(["text", "codespan", "text"])

    const beyond = innerAt(nestedEm(NESTING_LIMIT), NESTING_LIMIT)
    expect(beyond?.type).toBe("em")
    expect(childTokensOf(beyond)).toEqual([
      { type: "text", raw: "a `x` a", text: "a `x` a", escaped: false },
    ])
  })
})

describe("lexArticle angle brackets and options", () => {
  it("keeps indented text angles as paragraphs while preserving real HTML blocks", () => {
    expect(lexArticle("   <String>").map((token) => token.type)).toEqual(["paragraph"])
    expect(lexArticle("   <div>x</div> ").map((token) => token.type)).toEqual(["html"])
  })

  it("keeps inline text angles as text while preserving real inline HTML tags", () => {
    const textAngleTokens = childTokensOf(lexArticle("List<String>")[0])
    expect(textAngleTokens.map((token) => token.type)).toEqual(["text"])
    expect(textAngleTokens[0]).toMatchObject({ text: "List<String>" })

    const realTagTokens = childTokensOf(lexArticle("a <b>bold</b> c")[0])
    expect(realTagTokens.map((token) => token.type)).toEqual([
      "text",
      "html",
      "text",
      "html",
      "text",
    ])
  })

  it("restores the outer angle judge after nested block and inline runs", () => {
    const blockTokens = lexArticle("> <String> padding text here\n\n<div>after</div>").filter(
      (token) => token.type !== "space"
    )
    expect(blockTokens.map((token) => token.type)).toEqual(["blockquote", "html"])

    const inlineTokens = childTokensOf(lexArticle("*<String> padding text here* <b>after</b>")[0])
    expect(inlineTokens.map((token) => token.type)).toEqual(["em", "text", "html", "text", "html"])
  })

  it("keeps single line breaks as plain text instead of hard breaks", () => {
    const tokens = childTokensOf(lexArticle("line one\nline two")[0])
    expect(tokens.map((token) => token.type)).toEqual(["text"])
    expect(tokens[0]).toMatchObject({ text: "line one\nline two" })
  })
})

describe("lexArticle table boundaries", () => {
  it("builds a header-only table at the cell limit without counting a phantom row", () => {
    expect(lexArticle(table(TABLE_LIMIT, 1)).map((token) => token.type)).toEqual(["table"])
  })

  it("counts each run of dashes as one column and enforces a one-cell overrun", () => {
    const body = [table(100, TABLE_LIMIT / 100, "---"), "|h|\n|-|"].join("\n\n")
    const types = lexArticle(body)
      .map((token) => token.type)
      .filter((type) => type !== "space")

    expect(types).toEqual(["table", "code"])
  })

  it("does not charge a rejected table against later tables", () => {
    const body = [table(100, TABLE_LIMIT / 100 + 1), table(2, 2)].join("\n\n")
    const types = lexArticle(body)
      .map((token) => token.type)
      .filter((type) => type !== "space")

    expect(types).toEqual(["code", "table"])
  })
})
