import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import postcss, { type AnyNode, type Root } from "postcss"
import { describe, expect, it } from "vitest"

import { BUILDING_COLORS } from "@/data/campusBuildings"
import enSchedule from "@/i18n/locales/en/schedule.json"
import ruSchedule from "@/i18n/locales/ru/schedule.json"
import { parseBuildingRoom } from "@/utils/buildingIcons"

/**
 * WCAG 2.2 AA contracts for colour tokens that carry small text or control
 * boundaries. Values are resolved from the authored token sheets, so a palette
 * edit cannot silently fall back below 4.5:1 (text) or 3:1 (WCAG 1.4.11).
 */

type Rgb = [number, number, number]
type Rgba = { rgb: Rgb; alpha: number }
type Theme = "light" | "dark"

const sheet = (path: string) =>
  postcss.parse(readFileSync(resolve(process.cwd(), "src/styles", path), "utf8"))

const primitives = sheet("tokens/primitives.css")
const semantics = sheet("tokens/semantics.css")
const components = sheet("tokens/components.css")
const schedule = sheet("tokens/schedule.css")
const map = sheet("tokens/map.css")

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

function themeTokens(theme: Theme, scopes: ReadonlyArray<[Root, string]> = []) {
  const layers: Array<[Root, string]> = [
    [primitives, ":root"],
    [semantics, ":root"],
    [components, ":root"],
    ...scopes,
  ]
  const tokens = new Map<string, string>()
  for (const [root, selector] of layers) {
    for (const [name, value] of declarations(root, selector)) tokens.set(name, value)
    if (theme === "dark") {
      const darkSelector = selector === ":root" ? ".dark" : `.dark ${selector}`
      for (const [name, value] of declarations(root, darkSelector)) tokens.set(name, value)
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
    expect(firstWeight + secondWeight).toBeCloseTo(1)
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

function opaque(value: string, tokens: ReadonlyMap<string, string>): Rgb {
  const color = resolveColor(value, tokens)
  expect(color.alpha, `${value} must be opaque`).toBe(1)
  return color.rgb
}

const THEMES: Theme[] = ["light", "dark"]

describe.each(THEMES)("on-accent badge text in %s mode", (theme) => {
  const tokens = themeTokens(theme, [[schedule, ".schedule-theme"]])
  const onAccent = opaque("var(--sched-on-accent)", tokens)

  const lessonTypeColors = (
    [
      ["en", enSchedule],
      ["ru", ruSchedule],
    ] as const
  ).flatMap(([language, locale]) =>
    Object.entries(locale.lessonTypes.items).map(
      ([id, item]) => [`${language} ${id}`, item.color] as const
    )
  )

  it.each([...lessonTypeColors, ["fallback", "var(--lesson-type-default)"] as const])(
    "keeps the %s lesson-type badge at least 4.5:1",
    (_id, color) => {
      expect(contrast(onAccent, opaque(color, tokens))).toBeGreaterThanOrEqual(4.5)
    }
  )

  it.each([
    ...Object.entries(BUILDING_COLORS).map(([id, colors]) => [id, colors.badgeVar] as const),
    ["unknown building", parseBuildingRoom("ZZ-1")!.badgeVar] as const,
  ])("keeps the %s building badge at least 4.5:1", (_id, badgeVar) => {
    expect(contrast(onAccent, opaque(badgeVar, tokens))).toBeGreaterThanOrEqual(4.5)
  })
})

describe.each(THEMES)("control boundaries in %s mode", (theme) => {
  const tokens = themeTokens(theme)

  it.each(["--bg-page", "--bg-surface"])(
    "keeps the unchecked checkbox border at least 3:1 against %s",
    (surface) => {
      const border = opaque("var(--border-control)", tokens)
      expect(contrast(border, opaque(`var(${surface})`, tokens))).toBeGreaterThanOrEqual(3)
    }
  )
})

describe.each(THEMES)("map title badge in %s mode", (theme) => {
  const tokens = themeTokens(theme, [[map, ".map-theme"]])

  it.each(["--bg-page", "--bg-surface", "--map-badge-bg"])(
    "keeps the badge copy at least 4.5:1 against %s",
    (surface) => {
      const text = opaque("var(--map-badge-text)", tokens)
      expect(contrast(text, opaque(`var(${surface})`, tokens))).toBeGreaterThanOrEqual(4.5)
    }
  )
})

describe.each(THEMES)("selected map category chip in %s mode", (theme) => {
  const tokens = themeTokens(theme, [[map, ".map-theme"]])
  const selector = '.map-category-chip[data-active="true"]'

  it("keeps the chip label at least 4.5:1 on its own fill", () => {
    const chip = declarations(map, selector)
    const label = opaque(chip.get("color") ?? "", tokens)
    const fill = opaque(chip.get("background") ?? "", tokens)
    expect(contrast(label, fill)).toBeGreaterThanOrEqual(4.5)
  })

  it("leaves both themes to the token pair instead of a raw override", () => {
    expect(declarations(map, selector).get("color")).toBe("var(--map-badge-text)")
    expect(declarations(map, `.dark ${selector}`).size).toBe(0)
  })
})

describe.each(THEMES)("messenger sidebar actions in %s mode", (theme) => {
  const tokens = themeTokens(theme)
  const brand = opaque("var(--primary-main)", tokens)
  const subtleFill = resolveColor("var(--primary-subtle-bg)", tokens)
  // The sticky header and the load-more row are translucent, so check every
  // surface the sidebar can show through.
  const backdrops = ["--bg-page", "--bg-surface", "--msg-sidebar-bg"]

  it.each(backdrops)(
    "keeps the new-chat icon at least 3:1 on its brand-subtle fill over %s",
    (backdrop) => {
      const fill = over(subtleFill, opaque(`var(${backdrop})`, tokens))
      expect(contrast(brand, fill)).toBeGreaterThanOrEqual(3)
    }
  )

  it("keeps the new-chat icon at least 3:1 on its hover fill", () => {
    expect(contrast(brand, opaque("var(--msg-sidebar-hover)", tokens))).toBeGreaterThanOrEqual(3)
  })

  it.each(backdrops)("keeps the load-more label at least 4.5:1 over %s", (backdrop) => {
    expect(contrast(brand, opaque(`var(${backdrop})`, tokens))).toBeGreaterThanOrEqual(4.5)
  })

  it.each(backdrops)("keeps the disabled load-more label perceivable over %s", (backdrop) => {
    // Disabled controls are exempt from WCAG 1.4.3/1.4.11; this floor only
    // keeps the dimmed label clearly present instead of fading into the
    // surface the way the old background-token label (~1.15:1) did.
    const surface = opaque(`var(${backdrop})`, tokens)
    const dimmed = over(
      { rgb: brand, alpha: resolveNumber("var(--opacity-medium)", tokens) },
      surface
    )
    expect(contrast(dimmed, surface)).toBeGreaterThanOrEqual(2)
  })
})

describe("profile surfaces", () => {
  it.each(THEMES)("ends the cover fade on a dark scrim behind white copy in %s mode", (theme) => {
    const tokens = themeTokens(theme)
    const scrim = resolveColor("var(--cover-scrim)", tokens)
    // Worst case: a pure white cover image under the scrim's end stop.
    const backdrop = over(scrim, [255, 255, 255])
    expect(contrast([255, 255, 255], backdrop)).toBeGreaterThanOrEqual(4.5)
  })
})

/** The `bg-footer` utility's fill: its own declaration, or its `.dark &` one. */
function footerFill(theme: Theme): string {
  const tailwind = sheet("tailwind.css")
  let fill: string | undefined
  tailwind.walkAtRules("utility", (rule) => {
    if (rule.params !== "bg-footer") return
    rule.each((node) => {
      if (theme === "light" && node.type === "decl" && node.prop === "background-color") {
        fill = node.value
      }
      if (theme === "dark" && node.type === "rule" && node.selector === ".dark &") {
        node.walkDecls("background-color", (declaration) => {
          fill = declaration.value
        })
      }
    })
  })
  if (fill === undefined) throw new Error(`No ${theme} bg-footer fill`)
  return fill
}

describe.each(THEMES)("footer copy in %s mode", (theme) => {
  const tokens = themeTokens(theme)
  const footer = opaque(footerFill(theme), tokens)

  it.each(["--opacity-hover", "--opacity-heavy"])(
    "keeps white footer copy at %s at least 4.5:1",
    (opacity) => {
      const copy = over(
        {
          rgb: opaque("var(--text-on-footer)", tokens),
          alpha: resolveNumber(`var(${opacity})`, tokens),
        },
        footer
      )
      expect(contrast(copy, footer)).toBeGreaterThanOrEqual(4.5)
    }
  )
})

describe("brand mark plate", () => {
  it.each(THEMES)(
    "stays light in %s mode, so the navy half of the mark keeps its contrast",
    (theme) => {
      const plate = opaque("var(--brand-mark-plate)", themeTokens(theme))
      expect(luminance(plate)).toBeGreaterThanOrEqual(0.85)
    }
  )

  it.each(["--bg-page", "--bg-surface"])("reads as a distinct tile on the dark %s", (surface) => {
    const tokens = themeTokens("dark")
    const plate = opaque("var(--brand-mark-plate)", tokens)
    expect(contrast(plate, opaque(`var(${surface})`, tokens))).toBeGreaterThanOrEqual(3)
  })
})

describe.each(THEMES)("raised popover in %s mode", (theme) => {
  const tokens = themeTokens(theme)

  it.each(["--bg-popover", "--bg-popover-hover"])(
    "keeps the menu text and its secondary icons at least 4.5:1 on %s",
    (fill) => {
      for (const text of ["--text-primary", "--text-secondary"]) {
        expect(
          contrast(opaque(`var(${text})`, tokens), opaque(`var(${fill})`, tokens))
        ).toBeGreaterThanOrEqual(4.5)
      }
    }
  )
})

describe("raised popover over dark cards", () => {
  // The account menu opens over the slate-800 hero card: its fill steps up a
  // slate shade and its border another, instead of matching the card.
  const tokens = themeTokens("dark")
  const card = opaque("var(--bg-surface)", tokens)

  it("lifts the fill and the border off the card", () => {
    expect(contrast(opaque("var(--bg-popover)", tokens), card)).toBeGreaterThanOrEqual(1.3)
    expect(contrast(opaque("var(--border-popover)", tokens), card)).toBeGreaterThanOrEqual(1.8)
    expect(
      contrast(opaque("var(--bg-popover-hover)", tokens), opaque("var(--bg-popover)", tokens))
    ).toBeGreaterThan(1.2)
  })
})
