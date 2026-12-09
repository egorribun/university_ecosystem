import { expect, loginAs, test } from "./fixtures"
import type { Page } from "@playwright/test"
import {
  expectLivePreferences,
  pinLivePreferences,
  type LiveColorScheme,
  type LiveLocale,
} from "./live-preferences"

// R85 (§6 «Анимации и ресурсы: качественные, легковесные SVG-иконки и плавные
// микровзаимодействия»), at 390 and 1440, RU and EN, light and dark. The traceability row
// had no automated check; these bounds turn the review into browser measurements:
//
// - Lightweight SVG icons: every navigation control except the brand logo and the user's
//   avatar photo carries an inline Lucide SVG and no raster image or CSS background image.
//   Every rendered Lucide icon on the page keeps the set's 24-unit grid, its primitive
//   shapes and its weight: lucide-react 1.74.0 draws all 2089 icons with at most 20 child
//   shapes and at most 856 characters of child markup, so 20 and 1024 are upper bounds
//   that only a non-Lucide or inflated icon exceeds (the contract re-checks them against
//   the installed set). A rendered icon box must stay square.
const LUCIDE_VIEWBOX = "0 0 24 24"
const LUCIDE_MAX_CHILDREN = 20
const LUCIDE_MAX_CHILD_MARKUP = 1024
const LUCIDE_CHILD_TAGS = ["path", "circle", "line", "ellipse", "rect", "polyline", "polygon"]
// - Smooth micro-interactions: a navigation control and its parts never transition a
//   named layout property, and every transition finishes within --motion-duration-slow
//   (0.5 s), the slowest motion token the navigation chrome uses.
const MICRO_INTERACTION_MAX_MS = 500
// - Reduced motion: the global reduced-motion rule sets 0 ms and its layered overrides set
//   0.01 s, so with prefers-reduced-motion every transition and animation in the document
//   lasts at most 10 ms, none repeats forever, and opening and closing the account menu
//   or drawer starts no longer Web Animation.
const REDUCED_MOTION_MAX_MS = 10
const BRAND_AND_AVATAR_CONTROLS = ["navbar-logo-link", "navbar-account-btn"]
const PREFERENCE_MATRIX = [
  ["ru", "light"],
  ["ru", "dark"],
  ["en", "light"],
  ["en", "dark"],
] as const satisfies readonly (readonly [LiveLocale, LiveColorScheme])[]

type MotionSample = { kind: string; duration: number; iterations: number }
type MotionProbeWindow = Window & {
  __ueMotionSampling?: boolean
  __ueMotionSamples?: MotionSample[]
}

test.use({ trace: "off", screenshot: "off", video: "off" })

test("navigation chrome uses lightweight inline Lucide SVG icons in RU and EN, light and dark", async ({
  page,
}, testInfo) => {
  await openNavigationChrome(page, testInfo.project.name)

  for (const [locale, colorScheme] of PREFERENCE_MATRIX) {
    const label = locale + "/" + colorScheme
    await pinLivePreferences(page, locale, colorScheme)
    await page.goto("/news")
    await expectLivePreferences(page, locale, colorScheme)
    await expect(page.locator("nav.vt-navbar"), label + " navbar").toBeVisible()

    const audit = await page.evaluate(
      ({ excludedIds, viewBox, maxChildren, maxChildMarkup, childTags }) => {
        const rendered = (element: Element) => {
          const style = getComputedStyle(element)
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            element.getClientRects().length > 0
          )
        }
        const name = (element: Element) =>
          element.id ||
          element.getAttribute("data-tab-key") ||
          element.getAttribute("aria-label") ||
          element.tagName.toLowerCase()
        const controls = [
          ...document.querySelectorAll("nav.vt-navbar a[href], nav.vt-navbar button"),
          ...document.querySelectorAll("nav a[data-tab-key]"),
        ].filter(rendered)
        const iconControls = controls.filter((control) => !excludedIds.includes(control.id))
        const problems: string[] = []

        for (const control of iconControls) {
          const id = name(control)
          if (control.querySelector("img, picture, canvas, video, svg image")) {
            problems.push(id + ": embedded raster image")
          }
          for (const element of [control, ...control.querySelectorAll("*")]) {
            for (const pseudo of [null, "::before", "::after"]) {
              if (getComputedStyle(element, pseudo).backgroundImage.includes("url(")) {
                problems.push(id + ": CSS background image")
              }
            }
          }
          const svgs = [...control.querySelectorAll("svg")].filter(rendered)
          if (svgs.length === 0) problems.push(id + ": no rendered inline SVG icon")
          for (const svg of svgs) {
            if (!svg.classList.contains("lucide")) problems.push(id + ": non-Lucide SVG")
            const box = svg.getBoundingClientRect()
            if (box.width <= 0 || Math.abs(box.width - box.height) > 0.5) {
              problems.push(id + ": icon box is not a rendered square")
            }
          }
        }

        const icons = [...document.querySelectorAll("svg.lucide")].filter(rendered)
        for (const icon of icons) {
          const id = [...icon.classList].find((token) => token.startsWith("lucide-")) ?? "lucide"
          const children = [...icon.children]
          if (icon.getAttribute("viewBox") !== viewBox) problems.push(id + ": viewBox")
          if (children.length === 0 || children.length > maxChildren) {
            problems.push(id + ": " + children.length + " child shapes")
          }
          if (children.some((child) => !childTags.includes(child.tagName.toLowerCase()))) {
            problems.push(id + ": non-primitive child")
          }
          if (icon.innerHTML.length > maxChildMarkup) {
            problems.push(id + ": " + icon.innerHTML.length + " characters of markup")
          }
        }

        return {
          controls: controls.length,
          iconControls: iconControls.length,
          icons: icons.length,
          problems: [...new Set(problems)],
        }
      },
      {
        excludedIds: BRAND_AND_AVATAR_CONTROLS,
        viewBox: LUCIDE_VIEWBOX,
        maxChildren: LUCIDE_MAX_CHILDREN,
        maxChildMarkup: LUCIDE_MAX_CHILD_MARKUP,
        childTags: LUCIDE_CHILD_TAGS,
      }
    )

    // Desktop shows the link row and two actions; phones show two actions, the menu
    // button and four bottom tabs.
    expect(audit.iconControls, label + " icon-bearing navigation controls").toBeGreaterThanOrEqual(
      3
    )
    expect(audit.icons, label + " rendered Lucide icons").toBeGreaterThanOrEqual(audit.iconControls)
    expect(audit.problems, label + " icon problems").toEqual([])
  }
})

test("navigation micro-interactions stay short and honour reduced motion in RU and EN, light and dark", async ({
  page,
}, testInfo) => {
  const mobile = await openNavigationChrome(page, testInfo.project.name)

  for (const [locale, colorScheme] of PREFERENCE_MATRIX) {
    const label = locale + "/" + colorScheme
    await pinLivePreferences(page, locale, colorScheme, "no-preference")
    await page.goto("/news")
    await expectLivePreferences(page, locale, colorScheme)
    await expect(page.locator("nav.vt-navbar"), label + " navbar").toBeVisible()

    const transitions = await page.evaluate((maxMs) => {
      const milliseconds = (value: string) =>
        value
          .split(",")
          .map((part) => part.trim())
          .map((part) =>
            part.endsWith("ms") ? Number.parseFloat(part) : Number.parseFloat(part) * 1000
          )
      // Navigation controls must transition only paint/compositor properties; "all" and
      // explicitly named layout properties are both rejected to prevent reflow regressions.
      const layoutProperty =
        /^(?:width|height|min-|max-|top|right|bottom|left|inset|margin|padding|font-size|line-height|gap|flex-basis|grid-template|border-width)/u
      const controls = [
        ...document.querySelectorAll("nav.vt-navbar a[href], nav.vt-navbar button"),
        ...document.querySelectorAll("nav a[data-tab-key]"),
      ]
      const problems: string[] = []
      let animatedParts = 0
      for (const control of controls) {
        const id =
          control.id || control.getAttribute("data-tab-key") || control.tagName.toLowerCase()
        for (const element of [control, ...control.querySelectorAll("*")]) {
          for (const pseudo of [null, "::before", "::after"]) {
            const style = getComputedStyle(element, pseudo)
            const properties = style.transitionProperty.split(",").map((part) => part.trim())
            const durations = milliseconds(style.transitionDuration)
            const delays = milliseconds(style.transitionDelay)
            properties.forEach((property, index) => {
              const duration = durations[index % durations.length] ?? 0
              const delay = delays[index % delays.length] ?? 0
              if (duration <= 0) return
              animatedParts += 1
              if (duration + delay > maxMs) {
                problems.push(id + ": " + property + " lasts " + (duration + delay) + " ms")
              }
              if (property === "all" || layoutProperty.test(property)) {
                problems.push(id + ": transitions layout property " + property)
              }
            })
          }
        }
      }
      return { animatedParts, problems: [...new Set(problems)] }
    }, MICRO_INTERACTION_MAX_MS)
    expect(transitions.animatedParts, label + " navigation feedback transitions").toBeGreaterThan(0)
    expect(transitions.problems, label + " micro-interaction transitions").toEqual([])

    await pinLivePreferences(page, locale, colorScheme, "reduce")
    await page.goto("/news")
    await expectLivePreferences(page, locale, colorScheme)
    await expect(page.locator("nav.vt-navbar"), label + " navbar").toBeVisible()
    const reducedStyles = await page.evaluate((maxMs) => {
      const longest = (value: string) =>
        Math.max(
          ...value
            .split(",")
            .map((part) => part.trim())
            .map((part) =>
              part.endsWith("ms") ? Number.parseFloat(part) : Number.parseFloat(part) * 1000
            )
        )
      const problems: string[] = []
      for (const element of document.querySelectorAll("*")) {
        for (const pseudo of [null, "::before", "::after"]) {
          const style = getComputedStyle(element, pseudo)
          const tag = element.tagName.toLowerCase() + (pseudo ?? "")
          if (longest(style.transitionDuration) > maxMs) problems.push(tag + ": transition")
          if (style.animationName !== "none") {
            if (longest(style.animationDuration) > maxMs) problems.push(tag + ": animation")
            if (style.animationIterationCount.includes("infinite")) {
              problems.push(tag + ": infinite animation")
            }
          }
        }
      }
      return [...new Set(problems)]
    }, REDUCED_MOTION_MAX_MS)
    expect(reducedStyles, label + " reduced-motion styles").toEqual([])

    await startMotionSampling(page, REDUCED_MOTION_MAX_MS)
    if (mobile) {
      const menuTrigger = page.locator('button[aria-controls="mobile-drawer"]')
      await menuTrigger.click()
      const drawer = page.getByRole("dialog")
      await expect(drawer, label + " drawer opens").toBeVisible()
      await page.keyboard.press("Escape")
      await expect(drawer, label + " drawer closes").toBeHidden()
      await expect(menuTrigger).toHaveAttribute("aria-expanded", "false")
    } else {
      const account = page.locator("#navbar-account-btn")
      await account.click()
      const menu = page.locator("#navbar-account-menu")
      await expect(menu, label + " account menu opens").toBeVisible()
      await page.keyboard.press("Escape")
      await expect(menu, label + " account menu closes").toHaveCount(0)
    }
    expect(await stopMotionSampling(page), label + " reduced-motion Web Animations").toEqual([])
  }
})

// Keep helpers below the live declarations: their line numbers identify diagnostic evidence.
async function openNavigationChrome(page: Page, project: string): Promise<boolean> {
  const mobile = project === "mobile"
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 })
  await loginAs(page, "student")
  return mobile
}

/** Record, in every frame, each document animation that is longer than the bound. */
async function startMotionSampling(page: Page, maxMs: number): Promise<void> {
  await page.evaluate((limit) => {
    const probe = window as MotionProbeWindow
    probe.__ueMotionSamples = []
    probe.__ueMotionSampling = true
    const sample = () => {
      if (probe.__ueMotionSampling !== true) return
      for (const animation of document.getAnimations()) {
        const timing = animation.effect?.getComputedTiming()
        const duration = typeof timing?.duration === "number" ? timing.duration : 0
        const iterations = timing?.iterations ?? 1
        if (duration > limit || iterations === Number.POSITIVE_INFINITY) {
          probe.__ueMotionSamples?.push({
            kind: animation.constructor.name,
            duration,
            iterations: Number.isFinite(iterations) ? iterations : -1,
          })
        }
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  }, maxMs)
}

async function stopMotionSampling(page: Page): Promise<MotionSample[]> {
  return page.evaluate(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    )
    const probe = window as MotionProbeWindow
    probe.__ueMotionSampling = false
    const unique = new Map<string, MotionSample>()
    for (const sample of probe.__ueMotionSamples ?? []) {
      unique.set(sample.kind + ":" + sample.duration + ":" + sample.iterations, sample)
    }
    return [...unique.values()]
  })
}
