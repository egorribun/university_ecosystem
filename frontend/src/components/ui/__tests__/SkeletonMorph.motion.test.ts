import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import postcss, { type AnyNode } from "postcss"
import { describe, expect, it } from "vitest"

const microInteractionsCss = postcss.parse(
  readFileSync(resolve(process.cwd(), "src/styles/partials/_micro-interactions.css"), "utf8")
)

function normalizeSelector(selector: string): string {
  return selector.replace(/\s+/g, " ").trim()
}

/** Final effective declarations for one selector outside prefers-reduced-motion media rules. */
function declarationsFor(selector: string): Map<string, string> {
  const values = new Map<string, { value: string; important: boolean }>()
  microInteractionsCss.walkRules((rule) => {
    if (!rule.selectors.some((part) => normalizeSelector(part) === selector)) return
    for (let parent: AnyNode | undefined = rule.parent; parent; parent = parent.parent) {
      if (
        parent.type === "atrule" &&
        parent.name === "media" &&
        /prefers-reduced-motion/i.test(parent.params)
      ) {
        return
      }
    }
    rule.walkDecls((declaration) => {
      const prop = declaration.prop.toLowerCase()
      const current = values.get(prop)
      const important = Boolean(declaration.important)
      if (!current || important || !current.important) {
        values.set(prop, { value: declaration.value.trim().toLowerCase(), important })
      }
    })
  })
  return new Map([...values.entries()].map(([prop, entry]) => [prop, entry.value]))
}

describe("SkeletonMorph motion contract", () => {
  it("keeps loaded content compositor-safe with opacity-only motion", () => {
    const content = declarationsFor(".skeleton-morph-content")
    const loaded = declarationsFor('.skeleton-morph-content[data-loaded="true"]')

    expect(content.get("opacity")).toBe("0")
    const contentTransition = content.get("transition") ?? ""
    expect(contentTransition).toMatch(/^opacity\b/)
    expect(
      contentTransition.split(/,(?![^(]*\))/).every((part) => /^opacity\b/.test(part.trim()))
    ).toBe(true)
    expect(content.has("filter")).toBe(false)
    expect([...content.values()].some((value) => /\bblur\(/.test(value))).toBe(false)
    expect(loaded.get("opacity")).toBe("1")
    expect(loaded.has("filter")).toBe(false)
    expect([...loaded.values()].some((value) => /\bblur\(/.test(value))).toBe(false)
  })

  it("keeps the faded skeleton from taking pointer events without changing its dissolve", () => {
    const skeleton = declarationsFor(".skeleton-morph-skeleton")
    const faded = declarationsFor('.skeleton-morph-skeleton[data-loaded="true"]')

    expect(faded.get("opacity")).toBe("0")
    expect(faded.get("pointer-events")).toBe("none")
    expect(skeleton.get("transition")).toMatch(/(?:^|,)\s*opacity\b/)
    expect(skeleton.has("pointer-events")).toBe(false)
  })
})
