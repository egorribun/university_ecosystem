import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const scheduleCss = readFileSync(resolve(process.cwd(), "src/styles/tokens/schedule.css"), "utf8")
const printStart = scheduleCss.indexOf("@media print {")
const reducedMotionStart = scheduleCss.indexOf("/* ═", printStart)
const printCss = scheduleCss.slice(printStart, reducedMotionStart)
const rules = Array.from(printCss.matchAll(/([^{}]+)\{([^{}]*)\}/g))

const LESSON_CARD_SELECTORS = [
  ".schedule-theme.schedule-theme .sched-card-item",
  ".schedule-theme.schedule-theme .sched-column-item",
]
const DECORATIVE_SELECTOR = '.schedule-theme.schedule-theme [aria-hidden="true"]:not([role])'

const selectorParts = (selector: string | undefined) =>
  selector?.split(",").map((part) => part.trim()) ?? []

describe("schedule print CSS", () => {
  it("keeps lesson cards visible while suppressing only decorative layers", () => {
    const lessonCardHideRule = rules.some(
      ([_, selector, declarations]) =>
        selectorParts(selector).some((part) => LESSON_CARD_SELECTORS.includes(part)) &&
        /display:\s*none/.test(declarations ?? "")
    )
    expect(lessonCardHideRule).toBe(false)

    const lessonCardRule = rules.find(([, selector]) => {
      const parts = selectorParts(selector)
      return LESSON_CARD_SELECTORS.every((card) => parts.includes(card))
    })?.[2]
    expect(lessonCardRule).toMatch(/animation:\s*none/)
    expect(lessonCardRule).toMatch(/opacity:\s*1/)

    const decorativeRule = rules.find(([, selector]) =>
      selectorParts(selector).includes(DECORATIVE_SELECTOR)
    )?.[2]
    expect(decorativeRule).toMatch(/display:\s*none/)
  })
})
