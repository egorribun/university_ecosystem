import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import postcss, { type AtRule, type Declaration, type Rule } from "postcss"
import { describe, expect, it } from "vitest"

const stylesheetPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../styles/tailwind.css"
)

describe("mobile focus-visible scroll margin", () => {
  it("offsets focused elements above the bottom navigation bar on narrow viewports", () => {
    const css = readFileSync(stylesheetPath, "utf8")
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
