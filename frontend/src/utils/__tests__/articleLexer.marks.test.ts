import { Lexer, type Token, type Tokens } from "marked"
import { afterEach, describe, expect, it, vi } from "vitest"

import { lexArticle, MAX_RUN_MARKS } from "@/utils/articleLexer"

afterEach(() => {
  vi.restoreAllMocks()
})

// The documented limit, written out so that a changed limit is a decision.
const LIMIT = 1_000

/** How often marked reads a part of an inline run or searches for its other end. */
const readsFor = (body: string): number => {
  const rules = Lexer.rules.inline.gfm
  const spies = [rules.text, rules.emStrongRDelimAst, rules.emStrongRDelimUnd, rules.delRDelim].map(
    (rule) => vi.spyOn(rule, "exec")
  )
  lexArticle(body)
  const reads = spies.reduce((total, spy) => total + spy.mock.calls.length, 0)
  vi.restoreAllMocks()
  return reads
}

const typesIn = (tokens: readonly Token[]): string[] =>
  tokens.flatMap((token) => {
    const { header = [], rows = [] } = token as Partial<Tokens.Table>
    const own = (token as { tokens?: Token[] }).tokens ?? []
    const cells = [...header, ...rows.flat()].flatMap((cell) => cell.tokens)
    return [token.type, ...typesIn([...own, ...cells])]
  })

const marksOf = (body: string) => typesIn(lexArticle(body))

describe("lexArticle emphasis marks", () => {
  it("keeps the documented limit", () => {
    expect(MAX_RUN_MARKS).toBe(LIMIT)
  })

  // Each of these has thousands of marks that open and never close.
  it.each(["*a_", "_a*", "**a_", "__a*", "~a_", "~~a_"])(
    "does not read a long run of %j",
    (unit) => {
      const body = unit.repeat(2_000)

      expect(readsFor(body)).toBe(0)
      expect(lexArticle(body)[0]).toMatchObject({
        type: "paragraph",
        tokens: [{ type: "text", text: body }],
      })
    }
  )

  it("reads an ordinary run", () => {
    expect(readsFor("Some *words* and ~~more~~ of them")).toBeGreaterThan(0)
  })

  it("formats a run that is just within the limit", () => {
    // Four marks in "**b**": the run has exactly the limit.
    const body = `${"a_".repeat(LIMIT - 8)} **b** ~~c~~`

    expect(body.split(/[*_~]/).length - 1).toBe(LIMIT)
    expect(marksOf(body)).toEqual(expect.arrayContaining(["strong", "del"]))
  })

  it("leaves a run with one mark more as it is written", () => {
    const body = `${"a_".repeat(LIMIT - 7)} **b** ~~c~~`

    expect(body.split(/[*_~]/).length - 1).toBe(LIMIT + 1)
    expect(marksOf(body)).not.toContain("strong")
    expect(marksOf(body)).not.toContain("del")
  })

  it("counts the marks of each paragraph, cell and title apart", () => {
    const heavy = "a_".repeat(LIMIT + 1)
    const body = `${heavy}\n\n# *title*\n\n| *head* |\n| - |\n| ~~cell~~ |\n\nlast **words**`

    expect(marksOf(body).filter((type) => ["em", "strong", "del"].includes(type))).toEqual([
      "em",
      "em",
      "del",
      "strong",
    ])
  })
})
