import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import postcss, { type AnyNode } from "postcss"
import { describe, expect, it } from "vitest"

const modernCss = readFileSync(
  resolve(process.cwd(), "src/styles/partials/_modern-css.css"),
  "utf8"
)

function readStaggerItemDeclarations(css: string) {
  const root = postcss.parse(css)
  const directDecls = new Map<string, string>()
  const startingStyleDecls = new Map<string, string>()
  let matchedRuleCount = 0

  root.walkRules((rule) => {
    if (!rule.selectors.includes(".css-stagger-item")) return
    for (let parent: AnyNode | undefined = rule.parent; parent; parent = parent.parent) {
      if (parent.type === "atrule" && parent.name !== "layer") return
    }
    matchedRuleCount += 1
    for (const node of rule.nodes ?? []) {
      if (node.type === "decl") {
        directDecls.set(node.prop, node.value)
      } else if (node.type === "atrule" && node.name === "starting-style") {
        for (const child of node.nodes ?? []) {
          if (child.type === "decl") {
            startingStyleDecls.set(child.prop, child.value)
          }
        }
      }
    }
  })

  return { matchedRuleCount, directDecls, startingStyleDecls }
}

function assertStaggerItemContract(css: string) {
  const { matchedRuleCount, directDecls, startingStyleDecls } = readStaggerItemDeclarations(css)
  expect(matchedRuleCount).toBeGreaterThan(0)
  expect(directDecls.get("overflow-anchor")).toBe("none")
  expect(startingStyleDecls.get("transform")).toBe("translateY(16px)")
}

describe("staggered row entrance", () => {
  it("never becomes the scroll anchor, so WebKit does not scroll the page while a row enters", () => {
    assertStaggerItemContract(modernCss)
  })

  it("checks the final direct declaration and nested @starting-style block", () => {
    const valid = `
      /* overflow-anchor: auto; */
      .css-stagger-item {
        overflow-anchor: none;
        @starting-style {
          transform: translateY(16px);
        }
      }
    `
    expect(() => assertStaggerItemContract(valid)).not.toThrow()
    expect(() =>
      assertStaggerItemContract(
        ".css-stagger-item { @starting-style { transform: translateY(16px); } }"
      )
    ).toThrow()
    expect(() =>
      assertStaggerItemContract(
        ".css-stagger-item { /* overflow-anchor: none; */ @starting-style { transform: translateY(16px); } }"
      )
    ).toThrow()
    expect(() =>
      assertStaggerItemContract(
        ".css-stagger-item { overflow-anchor: none; overflow-anchor: auto; @starting-style { transform: translateY(16px); } }"
      )
    ).toThrow()
    expect(() =>
      assertStaggerItemContract(
        ".css-stagger-item { overflow-anchor: none; @starting-style { transform: translateY(16px); } } .css-stagger-item { overflow-anchor: auto; }"
      )
    ).toThrow()
    expect(() =>
      assertStaggerItemContract(
        ".css-stagger-item { @starting-style { overflow-anchor: none; transform: translateY(16px); } }"
      )
    ).toThrow()
    expect(() =>
      assertStaggerItemContract(
        "@media (prefers-reduced-motion: reduce) { .css-stagger-item { overflow-anchor: none; @starting-style { transform: translateY(16px); } } }"
      )
    ).toThrow()
    expect(() =>
      assertStaggerItemContract(
        ".css-stagger-item { overflow-anchor: none; @starting-style { transform: translateY(8px); } }"
      )
    ).toThrow()
  })
})
