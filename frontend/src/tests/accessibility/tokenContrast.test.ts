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
const messenger = sheet("tokens/messenger.css")
const activity = sheet("tokens/activity.css")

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

/**
 * A color-mix() stop: a colour with an optional trailing "<n>%" weight or a
 * token-driven "calc(var(--opacity-*) * 100%)" weight.
 */
function colorStop(
  stop: string,
  tokens: ReadonlyMap<string, string>
): { color: string; weight: number | undefined } {
  const calcWeight = /^(.*) calc\(var\((--[\w-]+)\) \* 100%\)$/.exec(stop)
  if (calcWeight) {
    return { color: calcWeight[1]!, weight: resolveNumber(`var(${calcWeight[2]!})`, tokens) }
  }
  const space = stop.lastIndexOf(" ")
  const suffix = space === -1 ? "" : stop.slice(space + 1)
  if (!suffix.endsWith("%")) return { color: stop, weight: undefined }
  const weight = Number(suffix.slice(0, -1))
  if (!Number.isFinite(weight)) throw new Error(`Unsupported color-mix weight "${stop}"`)
  return { color: stop.slice(0, space), weight: weight / 100 }
}

function resolveColor(value: string, tokens: ReadonlyMap<string, string>): Rgba {
  // Multi-line declarations: collapse the formatter's line breaks.
  const source = value.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim()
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
    const firstPart = colorStop(firstStop, tokens)
    const secondPart = colorStop(secondStop, tokens)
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

describe.each(THEMES)("map popup building badge in %s mode", (theme) => {
  // BuildingMarker fills the badge with the building's badge shade; the letter
  // takes the .map-popup-badge colour, which must not turn dark with the theme.
  const tokens = themeTokens(theme, [[map, ".map-theme"]])
  const letter = opaque(declarations(map, ".map-popup-badge").get("color") ?? "", tokens)

  it.each(Object.entries(BUILDING_COLORS))(
    "keeps the %s letter at least 4.5:1 on its badge shade",
    (_id, colors) => {
      expect(contrast(letter, opaque(colors.badgeVar, tokens))).toBeGreaterThanOrEqual(4.5)
    }
  )
})

describe.each(THEMES)("map popup structure id in %s mode", (theme) => {
  // Muted by its colour on the popup card, never faded with opacity.
  const tokens = themeTokens(theme, [[map, ".map-theme"]])
  const card = declarations(map, ".map-popup-premium .maplibregl-popup-content")
  const structure = declarations(map, ".map-popup-structure")

  it("keeps the structure id at least 4.5:1 on the popup card", () => {
    expect(structure.get("opacity") ?? "1").toBe("1")
    const text = opaque(structure.get("color") ?? "", tokens)
    const surface = opaque(card.get("background") ?? "", tokens)
    expect(contrast(text, surface)).toBeGreaterThanOrEqual(4.5)
  })
})

describe("map event count badge", () => {
  const badge = declarations(map, ".map-event-badge")

  it.each(THEMES)("keeps the count at least 4.5:1 on the event amber in %s mode", (theme) => {
    const tokens = themeTokens(theme, [[map, ".map-theme"]])
    const text = opaque(badge.get("color") ?? "", tokens)
    const fill = opaque(badge.get("background") ?? "", tokens)
    expect(contrast(text, fill)).toBeGreaterThanOrEqual(4.5)
  })

  it("sets the count in the shared badge type size", () => {
    expect(badge.get("font-size")).toBe("var(--fs-badge)")
  })
})

describe("map attribution link", () => {
  // The OpenStreetMap link floats over the tiles, so it carries an opaque
  // surface instead of fading into whatever the imagery shows.
  const link = declarations(map, ".map-attribution")
  const hovered = new Map([...link, ...declarations(map, ".map-attribution:hover")])

  describe.each(THEMES)("in %s mode", (theme) => {
    const tokens = themeTokens(theme, [[map, ".map-theme"]])
    const surface = opaque(link.get("background") ?? "", tokens)

    it.each([
      ["resting", link],
      ["hovered", hovered],
    ] as const)("keeps the %s link at least 4.5:1 on its surface", (_state, style) => {
      expect(style.get("opacity") ?? "1").toBe("1")
      const text = opaque(style.get("color") ?? "", tokens)
      expect(contrast(text, surface)).toBeGreaterThanOrEqual(4.5)
    })
  })

  it("keeps a 24px minimum target height (WCAG 2.5.8)", () => {
    expect(link.get("min-height")).toBe("24px")
  })
})

const LESSON_CARD_FILLS = [
  "--sched-card-bg",
  "--lt-lecture-bg",
  "--lt-practice-bg",
  "--lt-lab-bg",
  "--lt-project-bg",
  "--sched-conflict-bg",
]

describe.each(THEMES)("lesson card copy in %s mode", (theme) => {
  const tokens = themeTokens(theme, [[schedule, ".schedule-theme"]])

  describe.each(["--text-primary", "--text-secondary"])("%s", (text) => {
    it.each(LESSON_CARD_FILLS)("keeps at least 4.5:1 on %s", (fill) => {
      const color = opaque(`var(${text})`, tokens)
      expect(contrast(color, opaque(`var(${fill})`, tokens))).toBeGreaterThanOrEqual(4.5)
    })
  })
})

describe("dark lesson-type tints", () => {
  const tokens = themeTokens("dark", [[schedule, ".schedule-theme"]])
  const card = opaque("var(--sched-card-bg)", tokens)
  const tints = ["--lt-lecture-bg", "--lt-practice-bg", "--lt-lab-bg", "--lt-project-bg"]

  // The cool blue-400 and emerald-400 washes drifted up to 18 levels off the
  // graphite card and leaned blue-grey and bottle-green on the warm palette.
  it.each(tints)("keeps %s within 14 levels of the card on every channel", (tint) => {
    const color = opaque(`var(${tint})`, tokens)
    for (const index of [0, 1, 2] as const) {
      expect(Math.abs(color[index] - card[index])).toBeLessThanOrEqual(14)
    }
  })

  it.each(tints)("keeps %s from leaning cool by more than 3 levels", (tint) => {
    const [red, green, blue] = opaque(`var(${tint})`, tokens)
    expect(Math.max(green, blue) - red).toBeLessThanOrEqual(3)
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

describe.each(THEMES)("shared page-header badge and filter chips in %s mode", (theme) => {
  const tokens = themeTokens(theme)

  // PageHeader badges sit on --bg-surface; idle FilterChips fill with
  // --bg-surface-mix and hover to --bg-surface-hover.
  it.each(["--bg-surface", "--bg-surface-mix", "--bg-surface-hover"])(
    "keeps badge and idle chip copy at least 4.5:1 on %s",
    (fill) => {
      const copy = opaque("var(--text-secondary)", tokens)
      expect(contrast(copy, opaque(`var(${fill})`, tokens))).toBeGreaterThanOrEqual(4.5)
    }
  )

  it("keeps the selected chip label at least 4.5:1 on the brand fill", () => {
    const label = opaque("var(--text-on-primary)", tokens)
    expect(contrast(label, opaque("var(--primary-solid)", tokens))).toBeGreaterThanOrEqual(4.5)
  })
})

describe("map page palette", () => {
  it("leaves the title badge and category chips to the shared styles", () => {
    for (const selector of [".map-theme", ".dark .map-theme"]) {
      const names = [...declarations(map, selector).keys()]
      expect(names.filter((name) => /^--map-(?:badge|chip)-/.test(name))).toEqual([])
    }
    const chipSelectors: string[] = []
    map.walkRules((rule) => {
      if (rule.selector.includes("category-chip")) chipSelectors.push(rule.selector)
    })
    expect(chipSelectors).toEqual([])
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

describe("active segment pill on the hover-fill track", () => {
  // The events tab capsule is a --bg-surface-hover track under a sliding pill
  // filled with --bg-popover: white on the stone track in light, and a lighter
  // graphite step in dark so the active tab is raised, not sunken.
  it("keeps the white pill on the light track", () => {
    const tokens = themeTokens("light")
    expect(opaque("var(--bg-popover)", tokens)).toEqual(opaque("var(--bg-surface)", tokens))
    expect(opaque("var(--bg-popover)", tokens)).toEqual([255, 255, 255])
  })

  it("lifts the dark pill above its track", () => {
    const tokens = themeTokens("dark")
    const pill = opaque("var(--bg-popover)", tokens)
    const track = opaque("var(--bg-surface-hover)", tokens)
    expect(luminance(pill)).toBeGreaterThan(luminance(track))
    expect(luminance(opaque("var(--bg-surface)", tokens))).toBeLessThan(luminance(track))
  })
})

/*
 * Palette key pairs (redesign stage 2: warm stone light theme, warm graphite
 * dark theme). Every text pair keeps 4.5:1 and every control boundary 3:1 on
 * each opaque surface it is drawn over; translucent fills are composited
 * over those surfaces first.
 */
const TEXT_SURFACES = [
  "--bg-page",
  "--bg-surface",
  "--bg-surface-hover",
  "--bg-surface-raised",
  "--bg-surface-mix",
]

/** A token's colour composited over an opaque backdrop token. */
function onBackdrop(token: string, backdrop: string, tokens: ReadonlyMap<string, string>): Rgb {
  return over(resolveColor(`var(${token})`, tokens), opaque(`var(${backdrop})`, tokens))
}

describe.each(THEMES)("palette text tokens in %s mode", (theme) => {
  const tokens = themeTokens(theme)

  describe.each(["--text-primary", "--text-secondary", "--text-tertiary", "--primary-main"])(
    "%s",
    (text) => {
      it.each(TEXT_SURFACES)("keeps at least 4.5:1 on %s", (surface) => {
        const color = opaque(`var(${text})`, tokens)
        expect(contrast(color, opaque(`var(${surface})`, tokens))).toBeGreaterThanOrEqual(4.5)
      })
    }
  )

  it.each(["--bg-surface", "--input-bg"])("keeps placeholders at least 4.5:1 on %s", (field) => {
    const placeholder = opaque("var(--input-placeholder)", tokens)
    expect(contrast(placeholder, opaque(`var(${field})`, tokens))).toBeGreaterThanOrEqual(4.5)
  })

  it("keeps the disabled label at least 4.5:1 on the disabled fill", () => {
    const label = opaque("var(--text-disabled)", tokens)
    expect(contrast(label, opaque("var(--bg-disabled)", tokens))).toBeGreaterThanOrEqual(4.5)
  })

  it.each(["--text-primary", "--text-secondary"])(
    "keeps %s at least 4.5:1 on the disabled fill",
    (text) => {
      const label = opaque(`var(${text})`, tokens)
      expect(contrast(label, opaque("var(--bg-disabled)", tokens))).toBeGreaterThanOrEqual(4.5)
    }
  )
})

describe.each(THEMES)("palette control boundaries in %s mode", (theme) => {
  const tokens = themeTokens(theme)
  const controlSurfaces = ["--bg-page", "--bg-surface", "--bg-surface-hover"]

  describe.each([
    "--border-control",
    "--border-control-hover",
    "--input-border",
    "--input-border-hover",
    "--border-focus",
    "--primary-main",
    "--primary-solid",
    "--notif-badge",
  ])("%s", (boundary) => {
    it.each(controlSurfaces)("keeps at least 3:1 against %s", (surface) => {
      const color = opaque(`var(${boundary})`, tokens)
      expect(contrast(color, opaque(`var(${surface})`, tokens))).toBeGreaterThanOrEqual(3)
    })
  })

  it("keeps the focus ring at least 3:1 on the double-ring gap", () => {
    const ring = opaque("var(--primary-main)", tokens)
    expect(contrast(ring, opaque("var(--bg-page)", tokens))).toBeGreaterThanOrEqual(3)
  })
})

describe.each(THEMES)("palette fills and their copy in %s mode", (theme) => {
  const tokens = themeTokens(theme)

  it.each(["--primary-solid", "--primary-solid-hover"])(
    "keeps primary button copy at least 4.5:1 on %s",
    (fill) => {
      const copy = opaque("var(--text-on-primary)", tokens)
      expect(contrast(copy, opaque(`var(${fill})`, tokens))).toBeGreaterThanOrEqual(4.5)
    }
  )

  it.each(["--primary-main", "--error-text", "--warning-text"])(
    "keeps inverse copy at least 4.5:1 on the %s fill",
    (fill) => {
      const copy = opaque("var(--text-inverse)", tokens)
      expect(contrast(copy, opaque(`var(${fill})`, tokens))).toBeGreaterThanOrEqual(4.5)
    }
  )

  it("keeps the white notification count at least 4.5:1 on its badge", () => {
    expect(contrast([255, 255, 255], opaque("var(--notif-badge)", tokens))).toBeGreaterThanOrEqual(
      4.5
    )
  })

  it.each(["--bg-page", "--bg-surface"])(
    "keeps soft accent chips at least 4.5:1 over %s",
    (backdrop) => {
      const text = opaque("var(--primary-subtle-text)", tokens)
      for (const fill of ["--primary-subtle", "--primary-subtle-bg"]) {
        expect(contrast(text, onBackdrop(fill, backdrop, tokens))).toBeGreaterThanOrEqual(4.5)
      }
      // The selected bottom-nav pill carries the accent and primary text.
      for (const copy of ["--primary-main", "--text-primary"]) {
        const fill = onBackdrop("--bottom-pill-bg", backdrop, tokens)
        expect(contrast(opaque(`var(${copy})`, tokens), fill)).toBeGreaterThanOrEqual(4.5)
      }
    }
  )
})

describe.each(THEMES)("palette status colours in %s mode", (theme) => {
  const tokens = themeTokens(theme)

  describe.each([
    ["success", "--success-text", "--success-bg"],
    ["warning", "--warning-text", "--warning-bg"],
    ["danger", "--error-text", "--error-bg"],
    ["info", "--primary-subtle-text", "--primary-subtle"],
  ])("%s", (_status, text, fill) => {
    it.each(["--bg-page", "--bg-surface"])(
      "keeps the status copy at least 4.5:1 on its own fill over %s",
      (backdrop) => {
        const copy = opaque(`var(${text})`, tokens)
        expect(contrast(copy, onBackdrop(fill, backdrop, tokens))).toBeGreaterThanOrEqual(4.5)
      }
    )
  })

  describe.each(["--success-text", "--warning-text", "--error-text"])("%s", (text) => {
    it.each(TEXT_SURFACES)("keeps the status copy at least 4.5:1 on %s", (surface) => {
      const copy = opaque(`var(${text})`, tokens)
      expect(contrast(copy, opaque(`var(${surface})`, tokens))).toBeGreaterThanOrEqual(4.5)
    })
  })
})

describe.each(THEMES)("category badges in %s mode", (theme) => {
  const tokens = themeTokens(theme)

  describe.each(["blue", "purple", "amber", "emerald", "sky", "rose", "slate"])(
    "%s badge",
    (category) => {
      // The category colour is drawn straight on the neutral surfaces; the
      // selected filter chip uses the shared brand fill, not a category tint.
      it.each(["--bg-page", "--bg-surface", "--bg-surface-hover"])(
        "keeps its colour at least 4.5:1 on %s",
        (surface) => {
          const copy = opaque(`var(--cat-${category}-text)`, tokens)
          expect(contrast(copy, opaque(`var(${surface})`, tokens))).toBeGreaterThanOrEqual(4.5)
        }
      )
    }
  )
})

describe("warm neutral scales", () => {
  const scale = (family: string) =>
    [...declarations(primitives, ":root")].filter(([name]) => name.startsWith(`--color-${family}-`))

  it.each(["stone", "graphite"])("keeps every %s step free of a blue cast", (family) => {
    const steps = scale(family)
    expect(steps.length).toBeGreaterThan(8)
    for (const [name, value] of steps) {
      const [red, green, blue] = opaque(value, themeTokens("light"))
      expect(blue, name).toBeLessThanOrEqual(green)
      expect(green, name).toBeLessThanOrEqual(red)
    }
  })

  it("routes every theme neutral through the warm scales, never slate", () => {
    for (const block of [":root", ".dark"]) {
      for (const [name, value] of declarations(semantics, block)) {
        expect(value, `${block} ${name}`).not.toMatch(/--color-(?:slate|gray|zinc|neutral)-/)
      }
    }
  })
})

describe("owner palette decisions (2026-12-03)", () => {
  const hex = (token: string, theme: Theme) => {
    const [red, green, blue] = opaque(`var(${token})`, themeTokens(theme))
    return `#${[red, green, blue].map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`
  }

  it.each([
    ["--bg-page", "#100f0e"],
    ["--bg-surface", "#1a1917"],
    ["--bg-surface-raised", "#22201e"],
    ["--bg-surface-hover", "#22201e"],
    ["--border-subtle", "#2e2b28"],
    ["--text-primary", "#eeebe7"],
    ["--text-secondary", "#aea8a1"],
    ["--text-tertiary", "#8f8981"],
    ["--primary-solid", "#2f6bed"],
    ["--text-on-primary", "#ffffff"],
    ["--primary-main", "#7aa7ff"],
    ["--border-focus", "#7aa7ff"],
    ["--nav-active-color", "#7aa7ff"],
    ["--primary-subtle", "#1c2438"],
    ["--primary-subtle-text", "#a9c4ff"],
  ])("dark %s is %s", (token, value) => {
    expect(hex(token, "dark")).toBe(value)
  })

  it.each([
    ["--bg-page", "#fafaf9"],
    ["--bg-surface", "#ffffff"],
    ["--bg-surface-hover", "#f5f5f4"],
    ["--border-subtle", "#e7e5e4"],
    ["--border-strong", "#d6d3d1"],
    ["--text-primary", "#1c1917"],
    ["--text-secondary", "#57534e"],
    ["--primary-main", "#2563eb"],
    ["--primary-solid", "#2563eb"],
    ["--primary-hover", "#1d4ed8"],
  ])("light %s is %s", (token, value) => {
    expect(hex(token, "light")).toBe(value)
  })
})

describe.each(THEMES)("messenger online text and activity chart labels in %s mode", (theme) => {
  it("keeps --messenger-status-online-text at least 4.5:1 on --bg-surface", () => {
    const tokens = themeTokens(theme, [[messenger, ".messenger-theme"]])
    const text = opaque("var(--messenger-status-online-text)", tokens)
    const surface = opaque("var(--bg-surface)", tokens)
    expect(contrast(text, surface)).toBeGreaterThanOrEqual(4.5)
  })

  it("keeps --activity-chart-label at least 4.5:1 on --bg-surface", () => {
    const tokens = themeTokens(theme, [[activity, ".activity-theme"]])
    const text = opaque("var(--activity-chart-label)", tokens)
    const surface = opaque("var(--bg-surface)", tokens)
    expect(contrast(text, surface)).toBeGreaterThanOrEqual(4.5)
  })
})
