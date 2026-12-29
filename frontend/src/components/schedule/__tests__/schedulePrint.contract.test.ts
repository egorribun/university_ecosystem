import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import postcss from "postcss"
import { describe, expect, it } from "vitest"

const scheduleCss = postcss.parse(
  readFileSync(resolve(process.cwd(), "src/styles/tokens/schedule.css"), "utf8")
)

const LESSON_CARD_CANDIDATES = [
  [
    ".sched-card-item",
    ".schedule-theme .sched-card-item",
    ".schedule-theme.schedule-theme .sched-card-item",
  ],
  [
    ".sched-column-item",
    ".schedule-theme .sched-column-item",
    ".schedule-theme.schedule-theme .sched-column-item",
  ],
] as const

const DECORATIVE_CANDIDATES = [
  '[aria-hidden="true"]:not([role])',
  '.schedule-theme [aria-hidden="true"]:not([role])',
  '.schedule-theme.schedule-theme [aria-hidden="true"]:not([role])',
] as const

interface CascadedDecl {
  value: string
  important: boolean
  specificity: number
  order: number
}

function normalizeSelector(selector: string): string {
  return selector.replace(/\s+/g, " ").trim()
}

function isPrintMedia(params: string): boolean {
  return params.split(",").some((part) => part.trim().toLowerCase() === "print")
}

function beats(next: CascadedDecl, current: CascadedDecl | undefined): boolean {
  if (!current) return true
  if (next.important !== current.important) return next.important
  if (next.specificity !== current.specificity) return next.specificity > current.specificity
  return next.order >= current.order
}

function effectivePrintDeclarations(candidates: readonly string[]): Map<string, string> {
  const winners = new Map<string, CascadedDecl>()
  let order = 0

  scheduleCss.walkAtRules("media", (atRule) => {
    if (!isPrintMedia(atRule.params)) return
    atRule.walkRules((rule) => {
      let specificity = -1
      for (const selector of rule.selectors) {
        const tier = candidates.indexOf(normalizeSelector(selector))
        if (tier > specificity) specificity = tier
      }
      if (specificity < 0) return

      rule.walkDecls((declaration) => {
        const prop = declaration.prop.toLowerCase()
        const entry: CascadedDecl = {
          value: declaration.value.trim().toLowerCase(),
          important: Boolean(declaration.important),
          specificity,
          order,
        }
        order += 1
        if (beats(entry, winners.get(prop))) {
          winners.set(prop, entry)
        }
      })
    })
  })

  return new Map([...winners.entries()].map(([prop, entry]) => [prop, entry.value]))
}

describe("schedule print CSS", () => {
  it("keeps lesson cards visible while suppressing only decorative layers", () => {
    for (const candidates of LESSON_CARD_CANDIDATES) {
      const declarations = effectivePrintDeclarations(candidates)
      expect(declarations.get("display")).not.toBe("none")
      expect(declarations.get("animation")).toBe("none")
      expect(declarations.get("opacity")).toBe("1")
    }

    const decorativeDeclarations = effectivePrintDeclarations(DECORATIVE_CANDIDATES)
    expect(decorativeDeclarations.get("display")).toBe("none")
  })
})
