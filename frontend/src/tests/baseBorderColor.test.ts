import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import postcss, { type AnyNode, type AtRule, type Rule } from "postcss"
import { describe, expect, it } from "vitest"

import compiledCss from "@/styles/tailwind.css?inline"

const stylesheet = postcss.parse(compiledCss)
const authoredSource = readFileSync(resolve(process.cwd(), "src/styles/tailwind.css"), "utf8")
// Lightning CSS writes the preflight group as `*, :after, :before, ::backdrop`
// and `::file-selector-button` as two rules.
const SELECTORS = ["*", ":after", ":before", "::backdrop", "::file-selector-button"]

function layerOf(node: AnyNode): string | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "atrule" && (parent as AtRule).name === "layer") {
      return (parent as AtRule).params
    }
  }
  return null
}

/** Source positions of the rules for `selector` that declare `property: value`. */
function rulesFor(selector: string, property: string, value: string) {
  const found: { rule: Rule; index: number }[] = []
  let index = 0
  stylesheet.walkRules((rule) => {
    index += 1
    if (!rule.selectors.includes(selector)) return
    rule.walkDecls(property, (declaration) => {
      if (declaration.value === value) found.push({ rule, index })
    })
  })
  return found
}

describe("default border colour", () => {
  // Tailwind 4 preflight resets every border to `0 solid`, whose colour is
  // currentColor, so a bare `border` drew text-coloured lines. The base layer
  // gives every border the subtle divider after that reset.
  it.each(SELECTORS)("defaults %s borders to --border-subtle after the reset", (selector) => {
    const preflight = rulesFor(selector, "border", "0 solid")
    const subtle = rulesFor(selector, "border-color", "var(--border-subtle, currentColor)")
    expect(preflight).toHaveLength(1)
    expect(subtle).toHaveLength(1)
    expect(layerOf(preflight[0]!.rule)).toBe("base")
    expect(layerOf(subtle[0]!.rule)).toBe("base")
    expect(subtle[0]!.index).toBeGreaterThan(preflight[0]!.index)
  })

  it("declares the default in the authored base layer", () => {
    const authored = postcss.parse(authoredSource)
    const declarations: string[] = []
    authored.walkDecls("border-color", (declaration) => {
      const rule = declaration.parent
      if (rule?.type !== "rule") return
      if (!(rule as Rule).selectors.includes("::file-selector-button")) return
      if (layerOf(rule) === "base") declarations.push(declaration.value)
    })
    expect(declarations).toEqual(["var(--border-subtle, currentColor)"])
  })

  it("lets a border colour utility override the default", () => {
    let utilityLayer: string | null = null
    stylesheet.walkRules((rule) => {
      if (rule.selector === ".border-border-strong") utilityLayer = layerOf(rule)
    })
    expect(utilityLayer).toBe("utilities")
  })
})
