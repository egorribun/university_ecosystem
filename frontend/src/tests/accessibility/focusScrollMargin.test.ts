import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import postcss, { type AtRule, type Declaration, type Rule } from "postcss"
import { describe, expect, it } from "vitest"

describe("mobile focus-visible scroll margin", () => {
  it("offsets focused elements above the bottom navigation bar on narrow viewports", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/tailwind.css"), "utf8")
    const root = postcss.parse(css)
    const matchingDeclarations: string[] = []

    root.walkAtRules("media", (atRule: AtRule) => {
      if (!atRule.params.includes("(width < 48rem)")) return
      atRule.walkRules((rule: Rule) => {
        if (!rule.selectors.includes(":focus-visible")) return
        rule.walkDecls("scroll-margin-bottom", (decl: Declaration) => {
          matchingDeclarations.push(decl.value)
        })
      })
    })

    expect(
      matchingDeclarations.some(
        (value) => value.includes("--bottom-nav-h") && value.includes("--safe-area-bottom")
      )
    ).toBe(true)
  })
})
