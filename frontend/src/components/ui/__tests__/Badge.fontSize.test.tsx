import { render } from "@testing-library/react"
import postcss from "postcss"
import { describe, expect, it } from "vitest"

import { Badge } from "@/components/ui/Badge"
import compiledCss from "@/styles/tailwind.css?inline"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const stylesheet = postcss.parse(compiledCss)

/** Every declaration the compiled base utilities give an element's classes. */
function declarationsOf(element: Element) {
  const selectors = new Set(Array.from(element.classList, (name) => `.${CSS.escape(name)}`))
  const found: string[] = []
  stylesheet.walkRules((rule) => {
    if (!rule.selectors.some((selector) => selectors.has(selector))) return
    rule.walkDecls((declaration) => {
      found.push(`${declaration.prop}: ${declaration.value}`)
    })
  })
  return found
}

const SIZES = [
  ["pill", "xs", "--fs-badge"],
  ["pill", "sm", "--fs-badge-sm"],
  ["pill", "md", "--fs-sm"],
  ["circle", "xs", "--fs-badge"],
  ["circle", "sm", "--fs-sm"],
  ["circle", "md", "--fs-base"],
] as const

const TONES = ["default", "primary", "success", "danger", "info"] as const

describe("Badge font sizes", () => {
  it.each(SIZES)("sets the %s %s font size from %s", (shape, size, token) => {
    for (const variant of ["solid", "outline"] as const) {
      for (const tone of TONES) {
        const { container, unmount } = render(
          <Badge shape={shape} size={size} variant={variant} tone={tone}>
            probe
          </Badge>
        )
        const badge = container.firstElementChild as HTMLElement
        // The tone's text colour must not swallow the size: both survive cn().
        expect(badge).toHaveClass(`text-(length:${token})`)
        expectBaseUtility(badge, "font-size", `var(${token})`)
        unmount()
      }
    }
  })

  it("defaults to the small pill size", () => {
    const { container } = render(<Badge label="New" />)
    const badge = container.firstElementChild as HTMLElement
    expect(badge).toHaveClass("min-h-7", "text-(length:--fs-badge-sm)")
    expectBaseUtility(badge, "font-size", "var(--fs-badge-sm)")
  })

  it("keeps its size beside a call-site text colour", () => {
    const { container } = render(
      <Badge size="xs" variant="outline" className="border-brand text-brand">
        12
      </Badge>
    )
    const badge = container.firstElementChild as HTMLElement
    expect(badge).toHaveClass("text-brand", "text-(length:--fs-badge)")
    expectBaseUtility(badge, "font-size", "var(--fs-badge)")
  })

  it("lets a call site choose another type size", () => {
    const { container } = render(
      <Badge size="sm" className="text-base">
        +20°
      </Badge>
    )
    const badge = container.firstElementChild as HTMLElement
    expect(badge).toHaveClass("text-base")
    expect(badge).not.toHaveClass("text-(length:--fs-badge-sm)")
    expectBaseUtility(badge, "font-size", "var(--text-base)")
    // The badge's tight line height still applies to the chosen size.
    expectBaseUtility(badge, "line-height", "1")
  })

  it("never compiles a size token into a text colour", () => {
    for (const [shape, size] of SIZES) {
      const { container, unmount } = render(
        <Badge shape={shape} size={size}>
          probe
        </Badge>
      )
      const declarations = declarationsOf(container.firstElementChild!)
      expect(declarations.filter((entry) => /^color: var\(--fs-/.test(entry))).toEqual([])
      expect(declarations.some((entry) => /^font-size: var\(--fs-/.test(entry))).toBe(true)
      unmount()
    }
  })
})

describe("Badge label wrapping", () => {
  // A wrapped label broke the pill into a two-line blob; a caller with
  // free-length text opts back in with whitespace-normal.
  it("keeps the label on one line", () => {
    const { container } = render(<Badge>Лабораторная работа</Badge>)
    const badge = container.firstElementChild as HTMLElement
    expect(badge).toHaveClass("whitespace-nowrap")
    expectBaseUtility(badge, "white-space", "nowrap")
  })

  it("lets a caller wrap free-length text", () => {
    const { container } = render(<Badge className="whitespace-normal">Проф. Смирнов</Badge>)
    const badge = container.firstElementChild as HTMLElement
    expect(badge).toHaveClass("whitespace-normal")
    expect(badge).not.toHaveClass("whitespace-nowrap")
    expectBaseUtility(badge, "white-space", "normal")
  })
})
