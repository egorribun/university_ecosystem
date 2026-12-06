import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import postcss, { type AtRule } from "postcss"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import compiledCss from "@/styles/tailwind.css?inline"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"
import type { StoryItem } from "@/types/Story"
import { StoryProgressSegments, type StoryRun } from "../StoryProgressSegments"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { index?: number; total?: number; title?: string }) =>
      key === "stories.viewer.aria.progress"
        ? `Story ${options?.index} of ${options?.total}: ${options?.title}`
        : key,
  }),
}))

const stories: StoryItem[] = ["One", "Two", "Three"].map((title) => ({
  id: title.toLowerCase(),
  title,
  short_text: title,
  created_at: "2026-09-01T00:00:00Z",
  published_at: "2026-09-01T00:00:00Z",
  expires_at: "2026-10-01T00:00:00Z",
  is_active: true,
}))

const playing: StoryRun = { key: "two#1:0", offsetMs: 0, durationMs: 6500, paused: false }

const segments = () => screen.getAllByRole("progressbar")
const fill = (index: number) => segments()[index]!.firstElementChild as HTMLElement

function renderSegments(
  props: Partial<{ activeIndex: number; progress: number; run: StoryRun; reducedMotion: boolean }>
) {
  const ui = (next: typeof props) => (
    <StoryProgressSegments
      stories={stories}
      activeIndex={next.activeIndex ?? 1}
      progress={next.progress ?? 0}
      run={next.run ?? playing}
      reducedMotion={next.reducedMotion ?? false}
    />
  )
  const view = render(ui(props))
  return { ...view, update: (next: typeof props) => view.rerender(ui({ ...props, ...next })) }
}

describe("StoryProgressSegments", () => {
  it("fills finished stories, empties upcoming ones and labels every segment", () => {
    renderSegments({ progress: 40 })

    expect(segments().map((bar) => bar.getAttribute("aria-valuenow"))).toEqual(["100", "40", "0"])
    expect(segments().map((bar) => bar.getAttribute("aria-label"))).toEqual([
      "Story 1 of 3: One",
      "Story 2 of 3: Two",
      "Story 3 of 3: Three",
    ])
    for (const bar of segments()) {
      expect(bar).toHaveAttribute("aria-valuemin", "0")
      expect(bar).toHaveAttribute("aria-valuemax", "100")
    }
    // Only the active segment is a live region.
    expect(segments().map((bar) => bar.getAttribute("aria-live"))).toEqual([null, "polite", null])
    expect([0, 1, 2].map((index) => fill(index).style.transform)).toEqual([
      "scaleX(1)",
      "scaleX(0.4)",
      "scaleX(0)",
    ])
    expect(
      [0, 1, 2].map((index) => fill(index).classList.contains("animate-story-progress"))
    ).toEqual([false, true, false])
  })

  it("runs the active fill from the clock's elapsed time and holds it in place while paused", () => {
    const { update } = renderSegments({
      progress: 20,
      run: { ...playing, key: "two#1:1", offsetMs: 1300 },
    })
    const running = fill(1)
    expect(running).toHaveClass("origin-left", "animate-story-progress")
    expect(running.style.animationDuration).toBe("6500ms")
    expect(running.style.animationDelay).toBe("-1300ms")
    expect(running.style.animationPlayState).toBe("running")

    update({ run: { ...playing, key: "two#1:1", offsetMs: 1300, paused: true } })
    // The same element freezes where it is; nothing restarts or rewinds.
    expect(fill(1)).toBe(running)
    expect(running.style.animationPlayState).toBe("paused")
    expect(running.style.animationDelay).toBe("-1300ms")

    update({ progress: 28, run: { ...playing, key: "two#1:2", offsetMs: 1950 } })
    // A resumed run starts a fresh animation at the clock's elapsed time.
    expect(fill(1)).not.toBe(running)
    expect(fill(1).style.animationDelay).toBe("-1950ms")
    expect(fill(1).style.animationPlayState).toBe("running")
  })

  it("starts a replayed story from an empty fill instead of animating backwards", () => {
    const { update } = renderSegments({ progress: 60, run: { ...playing, key: "two#1:0" } })
    const firstPlay = fill(1)

    update({ progress: 0, run: { ...playing, key: "two#2:0" } })

    expect(fill(1)).not.toBe(firstPlay)
    expect(fill(1).style.animationDelay).toBe("0ms")
    expect(fill(1).style.transform).toBe("scaleX(0)")
    expect(segments()[1]).toHaveAttribute("aria-valuenow", "0")
  })

  it("shows a finished story as a static full segment when the next one starts", () => {
    const { update } = renderSegments({ progress: 96 })

    update({ activeIndex: 2, progress: 0, run: { ...playing, key: "three#2:0" } })

    expect(fill(1)).not.toHaveClass("animate-story-progress")
    expect(fill(1).style.transform).toBe("scaleX(1)")
    expect(fill(1).style.animationName).toBe("")
    expect(fill(2)).toHaveClass("animate-story-progress")
    expect(segments().map((bar) => bar.getAttribute("aria-live"))).toEqual([null, null, "polite"])
  })

  it("steps the active fill through real progress without animation under reduced motion", () => {
    const { update } = renderSegments({ progress: 40, reducedMotion: true })
    const stepped = fill(1)

    expect(stepped).not.toHaveClass("animate-story-progress")
    expect(stepped.getAttribute("style")).toBe("transform: scaleX(0.4);")
    expect(segments()[1]).toHaveAttribute("aria-valuenow", "40")
    expect(segments()[1]).toHaveAttribute("aria-live", "polite")

    update({ progress: 44, run: { ...playing, key: "two#1:1", offsetMs: 2860 } })
    // Steps replace the transform in place; there is no animation to restart.
    expect(fill(1)).toBe(stepped)
    expect(stepped.getAttribute("style")).toBe("transform: scaleX(0.44);")
  })

  it("draws a half-white track and a white fill on the dark cover scrim", () => {
    renderSegments({ progress: 40 })
    const strip = segments()[0]!.parentElement!

    expect(strip).toHaveClass("bg-cover-scrim", "rounded-full")
    expectBaseUtility(strip, "background-color", "var(--color-cover-scrim)")
    for (const bar of segments()) {
      expect(bar).toHaveClass("bg-white/[calc(var(--opacity-medium)*100%)]", "overflow-hidden")
      expect(bar.firstElementChild).toHaveClass("bg-white")
    }
  })

  it("keeps the track and fill readable over white and black covers", () => {
    const read = (file: string, token: string) => {
      const css = readFileSync(resolve(process.cwd(), `src/styles/tokens/${file}`), "utf8")
      const start = css.indexOf(`${token}:`)
      expect(start, token).toBeGreaterThanOrEqual(0)
      return css.slice(start + token.length + 1, css.indexOf(";", start)).trim()
    }
    expect(read("semantics.css", "--cover-scrim")).toBe(
      "color-mix(in srgb, var(--color-graphite-950) 92%, transparent)"
    )
    const graphite = read("primitives.css", "--color-graphite-950")
    const trackAlpha = Number(read("primitives.css", "--opacity-medium"))
    const scrimRgb = [1, 3, 5].map((start) => parseInt(graphite.slice(start, start + 2), 16))
    const over = (top: number[], alpha: number, bottom: number[]) =>
      top.map((channel, index) => channel * alpha + bottom[index]! * (1 - alpha))
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map((channel) => {
        const value = channel / 255
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    const contrast = (a: number[], b: number[]) => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
      return (light! + 0.05) / (dark! + 0.05)
    }
    const white = [255, 255, 255]

    for (const cover of [white, [0, 0, 0]]) {
      const strip = over(scrimRgb, 0.92, cover)
      const track = over(white, trackAlpha, strip)
      // WCAG 1.4.11: the empty track against its strip, and the fill against the track.
      expect(contrast(track, strip)).toBeGreaterThanOrEqual(3)
      expect(contrast(white, track)).toBeGreaterThanOrEqual(3)
    }
  })

  it("compiles a transform-only keyframe that reduced motion switches off", () => {
    const stylesheet = postcss.parse(compiledCss)
    const keyframes: string[] = []
    stylesheet.walkAtRules("keyframes", (rule) => {
      if (rule.params !== "story-progress") return
      rule.walkDecls((declaration) => {
        keyframes.push(`${declaration.prop}: ${declaration.value}`)
      })
    })
    expect(keyframes).toEqual(["transform: scaleX(0)", "transform: scaleX(1)"])

    const animate = document.createElement("div")
    animate.className = "animate-story-progress"
    expectBaseUtility(animate, "animation", "var(--animate-story-progress)")

    const reducedSelectors: string[] = []
    stylesheet.walkAtRules("media", (media: AtRule) => {
      if (!/prefers-reduced-motion:\s*reduce/.test(media.params)) return
      media.walkDecls("animation", (declaration) => {
        if (declaration.value === "none" && declaration.important) {
          reducedSelectors.push(...(declaration.parent as postcss.Rule).selectors)
        }
      })
    })
    expect(reducedSelectors).toContain(".animate-story-progress")
  })
})
