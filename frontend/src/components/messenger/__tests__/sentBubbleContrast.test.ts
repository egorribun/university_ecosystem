import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import postcss, { type AnyNode, type Root } from "postcss"
import { describe, expect, it } from "vitest"

/**
 * AUD-073 contrast contract for the flat sent bubble. Own messages paint the
 * solid accent (`bg-brand`) under the inverse text token (`text-inverse-text`),
 * so the pair must reach WCAG AA (4.5:1) in both themes, including the hover
 * accent of the attachment chip, the faint inverse veil of the reply quote and
 * the translucent action glyphs (3:1, WCAG 1.4.11). Values are resolved from
 * the authored token sheets, so a palette retune cannot silently regress it.
 */

type Rgb = [number, number, number]
type Rgba = { rgb: Rgb; alpha: number }
type Theme = "light" | "dark"

const primitives = postcss.parse(
  readFileSync(resolve(process.cwd(), "src/styles/tokens/primitives.css"), "utf8")
)
const semantics = postcss.parse(
  readFileSync(resolve(process.cwd(), "src/styles/tokens/semantics.css"), "utf8")
)
const tailwind = postcss.parse(
  readFileSync(resolve(process.cwd(), "src/styles/tailwind.css"), "utf8")
)

/** Unconditional declarations of one selector (media/supports variants excluded). */
function declarations(root: Root, selector: string) {
  const values = new Map<string, string>()
  root.walkRules((rule) => {
    if (!rule.selectors.includes(selector)) return
    for (let parent: AnyNode | undefined = rule.parent; parent; parent = parent.parent) {
      if (parent.type === "atrule" && parent.name !== "layer") return
    }
    rule.walkDecls((declaration) => {
      values.set(declaration.prop, declaration.value)
    })
  })
  return values
}

function themeTokens(theme: Theme) {
  const tokens = new Map<string, string>()
  for (const root of [primitives, semantics]) {
    for (const [name, value] of declarations(root, ":root")) tokens.set(name, value)
    if (theme === "dark") {
      for (const [name, value] of declarations(root, ".dark")) tokens.set(name, value)
    }
  }
  return tokens
}

const NAMED: Record<string, Rgba> = {
  white: { rgb: [255, 255, 255], alpha: 1 },
  black: { rgb: [0, 0, 0], alpha: 1 },
  transparent: { rgb: [0, 0, 0], alpha: 0 },
}

/** Split a CSS argument list on commas that are not nested inside parentheses. */
function splitTopLevel(args: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < args.length; index += 1) {
    const character = args[index]
    if (character === "(") depth += 1
    else if (character === ")") depth -= 1
    else if (character === "," && depth === 0) {
      parts.push(args.slice(start, index).trim())
      start = index + 1
    }
  }
  parts.push(args.slice(start).trim())
  return parts
}

/** A color-mix() stop: a colour with an optional trailing "<n>%" weight. */
function colorStop(stop: string): { color: string; weight: number | undefined } {
  const space = stop.lastIndexOf(" ")
  const suffix = space === -1 ? "" : stop.slice(space + 1)
  if (!suffix.endsWith("%")) return { color: stop, weight: undefined }
  const weight = Number(suffix.slice(0, -1))
  if (!Number.isFinite(weight)) throw new Error(`Unsupported color-mix weight "${stop}"`)
  return { color: stop.slice(0, space), weight: weight / 100 }
}

function resolveColor(value: string, tokens: ReadonlyMap<string, string>): Rgba {
  const source = value.trim()
  const named = NAMED[source]
  if (named) return named
  if (/^#[0-9a-f]{6}$/i.test(source)) {
    const channel = (offset: number) => Number.parseInt(source.slice(offset, offset + 2), 16)
    return { rgb: [channel(1), channel(3), channel(5)], alpha: 1 }
  }
  const reference = /^var\((--[\w-]+)\)$/.exec(source)
  if (reference) {
    const next = tokens.get(reference[1]!)
    if (next === undefined) throw new Error(`Undefined token ${reference[1]}`)
    return resolveColor(next, tokens)
  }
  const mixPrefix = "color-mix(in srgb, "
  if (source.startsWith(mixPrefix) && source.endsWith(")")) {
    const [firstStop, secondStop, ...extra] = splitTopLevel(source.slice(mixPrefix.length, -1))
    if (!firstStop || !secondStop || extra.length > 0) {
      throw new Error(`Unsupported color-mix "${source}"`)
    }
    const firstPart = colorStop(firstStop)
    const secondPart = colorStop(secondStop)
    const first = resolveColor(firstPart.color, tokens)
    const second = resolveColor(secondPart.color, tokens)
    const firstWeight = firstPart.weight ?? 1 - (secondPart.weight ?? 0.5)
    const secondWeight = secondPart.weight ?? 1 - firstWeight
    // CSS Color 5 mixes premultiplied colours.
    const alpha = first.alpha * firstWeight + second.alpha * secondWeight
    const channel = (index: 0 | 1 | 2) =>
      alpha === 0
        ? 0
        : (first.rgb[index] * first.alpha * firstWeight +
            second.rgb[index] * second.alpha * secondWeight) /
          alpha
    return { rgb: [channel(0), channel(1), channel(2)], alpha }
  }
  throw new Error(`Unsupported colour value "${source}"`)
}

function resolveNumber(value: string, tokens: ReadonlyMap<string, string>): number {
  const reference = /^var\((--[\w-]+)\)$/.exec(value.trim())
  if (!reference) return Number(value)
  const next = tokens.get(reference[1]!)
  if (next === undefined) throw new Error(`Undefined token ${reference[1]}`)
  return resolveNumber(next, tokens)
}

function opaque(value: string, tokens: ReadonlyMap<string, string>): Rgb {
  const color = resolveColor(value, tokens)
  expect(color.alpha, `${value} must be opaque`).toBe(1)
  return color.rgb
}

function over(foreground: Rgba, background: Rgb): Rgb {
  const channel = (index: 0 | 1 | 2) =>
    foreground.rgb[index] * foreground.alpha + background[index] * (1 - foreground.alpha)
  return [channel(0), channel(1), channel(2)]
}

function luminance([red, green, blue]: Rgb): number {
  const linear = (channel: number) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
}

function contrast(first: Rgb, second: Rgb): number {
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a) as [
    number,
    number,
  ]
  return (light + 0.05) / (dark + 0.05)
}

describe("sent message bubble utilities", () => {
  it.each([
    ["--color-brand", "var(--primary-main)"],
    ["--color-brand-hover", "var(--primary-hover)"],
    ["--color-inverse-text", "var(--text-inverse)"],
  ])("maps %s to the %s semantic token", (utilityToken, semanticToken) => {
    const values: string[] = []
    tailwind.walkAtRules("theme", (theme) => {
      theme.walkDecls(utilityToken, (declaration) => {
        values.push(declaration.value)
      })
    })
    expect(values).toEqual([semanticToken])
  })

  it("rejects colour values the resolver cannot measure", () => {
    const tokens = themeTokens("light")
    expect(() => resolveColor("var(--missing-token)", tokens)).toThrow("Undefined token")
    expect(() => resolveColor("color-mix(in srgb, white)", tokens)).toThrow("color-mix")
    expect(() => resolveColor("color-mix(in srgb, white x%, black)", tokens)).toThrow("weight")
    expect(() => resolveColor("oklch(0.5 0.1 200)", tokens)).toThrow("Unsupported colour")
    expect(() => resolveNumber("var(--missing-number)", tokens)).toThrow("Undefined token")
    expect(resolveNumber("0.25", tokens)).toBe(0.25)
    expect(resolveColor("transparent", tokens).alpha).toBe(0)
    expect(resolveColor("color-mix(in srgb, transparent, transparent)", tokens)).toEqual({
      rgb: [0, 0, 0],
      alpha: 0,
    })
    expect(resolveColor("color-mix(in srgb, white, black)", tokens).rgb).toEqual([
      127.5, 127.5, 127.5,
    ])
  })
})

describe.each<Theme>(["light", "dark"])("sent message bubble contrast in %s mode", (theme) => {
  const tokens = themeTokens(theme)
  const text = opaque("var(--text-inverse)", tokens)
  const accent = opaque("var(--primary-main)", tokens)
  const accentHover = opaque("var(--primary-hover)", tokens)

  it("keeps the inverse text at WCAG AA on the solid accent fill", () => {
    expect(contrast(text, accent)).toBeGreaterThanOrEqual(4.5)
  })

  it("keeps attachment chip text at WCAG AA on the hover accent", () => {
    expect(contrast(text, accentHover)).toBeGreaterThanOrEqual(4.5)
  })

  it("keeps quoted reply text at WCAG AA over the faint inverse veil", () => {
    const veil = { rgb: text, alpha: resolveNumber("var(--opacity-faint)", tokens) }
    expect(contrast(text, over(veil, accent))).toBeGreaterThanOrEqual(4.5)
  })

  it("keeps the translucent action glyphs at least 3:1 on the accent", () => {
    const glyph = { rgb: text, alpha: resolveNumber("var(--opacity-hover)", tokens) }
    expect(contrast(over(glyph, accent), accent)).toBeGreaterThanOrEqual(3)
  })
})
