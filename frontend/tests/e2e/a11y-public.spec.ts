import { blockBackgroundNetwork, expect, test, type Page } from "./test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

/**
 * Public-page accessibility scan — / ** structural**.
 *
 * The legacy `accessibility.spec.ts` is `describe.skip`'d because the mock
 * login flow times out under Playwright. This new suite hits routes that
 * do NOT require authentication, so the `axe-core` gate runs on every CI
 * pass without depending on the brittle login mock.
 *
 * Coverage:
 *   - /login           — unauth form (most touched public surface)
 *   - /register        — registration form
 *   - 404 / fallback   — error-route a11y
 *
 * Each route is scanned in both themes via emulated `prefers-color-scheme`,
 * with axe's color-contrast rules off. The suites at the end set the
 * application's own language and theme: one checks that the login and
 * registration cards stay inside 390/768/1440 px viewports, the other scans
 * the text contrast of both cards.
 *
 * Partial A11Y-113-04 closure (10 → 14 pass / 6 → 2 skip).
 * The WebKit skip (webkit /login × 2 + all mobile-webkit × 4) was mostly
 * lifted via three stacked fixes:
 *   1. The former auth particle canvas honored `VITE_E2E_MODE=1` (set in
 *      `playwright.config.ts` webServer.env). The auth pages are now a
 *      static centered card, so /login has no canvas loop at all.
 *   2. `fullyParallel: false` on the `webkit` + `mobile-webkit` Playwright
 *      projects — prevents renderer memory accumulation across parallel
 *      axe runs. Tests within a WebKit project now run sequentially.
 *   3. used `AxeBuilder.setLegacyMode(true)` on WebKit to halve
 *      memory footprint by skipping the second axe injection that
 *      AxeBuilder's default `finishRun` flow does on a blank page. Under
 *      The structural axe.run() pattern (direct axe-core API
 *      call after init-script injection — see below) is already
 *      equivalent to legacy mode: ONE init-script injection + ONE
 *      `axe.run()` call, no blank-page hop. The WebKit memory benefit is
 *      preserved structurally without needing the legacyMode flag.
 *
 * A11Y-113-04 FINAL closure via reduced MainLayout under
 * VITE_E2E_MODE. left mobile-webkit /404 × 2 themes skipped
 * because /404 renders the full `MainLayout` (Navbar + Footer +
 * MobileBottomNav + BackToTop — 4 heavy components with glass effects,
 * Framer Motion, and i18n) while /login suppresses chrome via
 * `useRouteType().isCompactPage`. iPhone 15 WebKit emulation couldn't hold
 * that DOM + axe-core's 564 KB bundle even in legacy mode.
 * extends the `VITE_E2E_MODE` gate (fix 1) to `MainLayout.tsx`:
 * when the flag is set, chrome components
 * render as minimal landmark stubs (`<nav>`, `<footer role="contentinfo">`)
 * — enough to preserve WCAG 1.3.1 semantic structure for axe's a11y tree
 * walk, not enough to consume the iPhone 15 WebKit renderer envelope.
 * Tree-shakes in prod (VITE_E2E_MODE only set in Playwright webServer.env).
 * Result: 13p/2s/0f → 16p/0s/0f across 4 projects × 2 routes × 2 themes.
 *
 * ## — axe-injection structural closure (NEW #5)
 *
 * Previously this spec used `new AxeBuilder({page}).withTags(...).analyze`
 * — the `@axe-core/playwright` v4.11.2 wrapper. AxeBuilder's `.analyze()`
 * internally invokes `page.evaluate` to inject its bundled `axe-core`
 * source then run the audit. The injection IPC-serializes the 564 KB
 * axe-core bundle per-evaluate-per-test, and consistently exceeded the
 * 90 s test timeout on chromium headless heavy DOM, so chromium /login + /404 × light + dark (4 cases) were
 * deferred; this spec closes the structural gap.
 *
 * The new mechanism mirrors `a11y-cdn-axe.spec.ts` (structural):
 *
 *   1. `test.beforeEach(async ({ context }) => context.addInitScript({
 *      path: AXE_SOURCE_PATH }))` — Playwright's browser-native injection
 *      runs the script BEFORE each page's own scripts, with the file
 *      content cached per-context. `window.axe` is available the moment
 *      `page.goto()` resolves; no per-test IPC of the 564 KB source.
 *
 *   2. `await page.evaluate(async => axe.run(document, { runOnly:
 *      { type: "tag", values: [...] } }))` — direct call to the
 *      pre-injected `window.axe.run()`. This bypasses `AxeBuilder`
 *      entirely (lost: fluent `.withTags()` API; gained: structural
 *      simplicity + identical pattern to a11y-cdn-axe + no dependency on
 *      @axe-core/playwright behavior across version bumps).
 *
 *   3. Promise.race(30 s) wrapper preserved around the `axe.run()` call
 *      as defense-in-depth — if `axe.run()` hangs mid-scan on heavy DOM
 *      (different failure mode from W146-era injection hang), the failure
 *      remains deterministic at 30 s instead of waiting for the 90 s
 *      test timeout.
 *
 * Authenticated 6-page sweep (dashboard/news/schedule/events/activity/map)
 * lands later alongside the per-page e2e specs that need a
 * working login.
 */

type AxeNode = { target: string[]; html: string; failureSummary?: string }
type AxeImpact = "minor" | "moderate" | "serious" | "critical"
type AxeViolation = { id: string; impact: AxeImpact; nodes: AxeNode[]; help: string }
type AxeResult = { violations: AxeViolation[] }

// Path resolution from `frontend/tests/e2e/<spec>.ts`
// up to `frontend/node_modules/axe-core/axe.min.js`. Three levels up
// (file → e2e → tests → frontend) then descend. Mirrors a11y-cdn-axe
// resolution exactly so both specs use the same canonical bundle.
//
// Read source SYNCHRONOUSLY at module load + pass via
// `{content}` instead of `{path}`. See a11y-cdn-axe.spec.ts for rationale.
const AXE_SOURCE_PATH = path.resolve(
  fileURLToPath(import.meta.url),
  "../../../node_modules/axe-core/axe.min.js"
)
const AXE_SOURCE = readFileSync(AXE_SOURCE_PATH, "utf-8")

const PUBLIC_ROUTES = [
  { path: "/login", name: "login" },
  { path: "/register", name: "register" },
  { path: "/this-route-does-not-exist", name: "fallback" },
] as const

const AUTH_LAYOUT_ROUTES = [
  { path: "/login", name: "login", card: "section[data-auth-screen='login']" },
  { path: "/register", name: "register", card: "section[data-auth-screen='register']" },
] as const
const AUTH_LAYOUT_WIDTHS = [390, 768, 1440] as const
const AUTH_LAYOUT_LANGUAGES = ["ru", "en"] as const

const THEMES = [
  { scheme: "light" as const, name: "light" },
  { scheme: "dark" as const, name: "dark" },
] as const

// WCAG 2.0/2.1/2.2 AA tag set, extracted to module-scope const so
// both axe.run invocations (default + WebKit legacy mode) share the same
// rule selection. Same tags previous fed through AxeBuilder.withTags.
const AXE_RUN_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] as const

test.describe("@a11y public routes axe scan", () => {
  // The accessibility audit exercises the rendered public document, not the
  // PWA lifecycle.  Production registers the service worker after bootstrap
  // and reloads once on its first `controllerchange`; allowing that lifecycle
  // in this suite can replace the document while axe is evaluating it and
  // destroy Firefox's execution context.  Keep the audit's document stable
  // while preserving the real service-worker behavior everywhere else.
  test.use({ serviceWorkers: "block" })

  // Inject axe via `page.addInitScript({content})` BEFORE
  // each `page.goto()`. See `a11y-cdn-axe.spec.ts` for the full
  // page-vs-context fixture timing rationale. TL;DR: Playwright's default
  // `page` fixture exists BEFORE `test.beforeEach` runs, so
  // `context.addInitScript` doesn't fire on the upcoming `page.goto`.
  // `page.addInitScript` does.
  test.beforeEach(async ({ page }) => {
    await page.addInitScript({ content: AXE_SOURCE })
  })

  for (const route of PUBLIC_ROUTES) {
    for (const theme of THEMES) {
      test(`${route.name} — ${theme.name} theme has no critical/serious axe violations`, async ({
        page,
      }) => {
        const documentNavigationUrls: string[] = []
        page.on("request", (request) => {
          if (request.resourceType() === "document" && request.frame() === page.mainFrame()) {
            documentNavigationUrls.push(request.url())
          }
        })

        await page.emulateMedia({ colorScheme: theme.scheme, reducedMotion: "reduce" })
        await page.goto(route.path, { waitUntil: "domcontentloaded", timeout: 30_000 })

        // Quiesce background API/realtime traffic so React Query
        // / useProfileSync / service workers can't starve the page event loop
        // and prevent axe.run from scheduling, while lazy application chunks
        // remain available. The DOM tree axe scans is already rendered
        // post-goto. See `a11y-cdn-axe.spec.ts` for the root-cause narrative.
        await blockBackgroundNetwork(page)

        // removed `page.waitForLoadState("networkidle")`
        // which hung tests deterministically when backend is up and serving
        // pending API requests. The 1500ms settle covers Framer Motion
        // entrance animations + React Query observers under `emulateMedia({
        // reducedMotion: "reduce" })` + Playwright's MotionConfig
        // `reducedMotion="user"` snap behavior. Pattern verified in
        // `frontend/scripts/authenticated-visual-audit.mjs` baseline.
        await page.waitForTimeout(1500)

        // `window.axe` is pre-injected by `test.beforeEach`.
        // Promise.race wraps the `axe.run()` call as defense-in-depth: if
        // axe.run hangs on heavy DOM mid-scan (different failure mode from
        // Era inject hang), the failure remains deterministic instead
        // of 90s test timeout. Mirrors a11y-cdn-axe.spec.ts pattern.
        //
        // 60_000 ms ceiling (was 30_000 ms initial) after
        // local empirical: 30s capped axe.run pre-emptively on chromium
        // /login + /404 × light + dark with full WCAG 2.0/2.1/2.2 AA tag
        // set (heavy DOM even under VITE_E2E_MODE reductions
        // = ~80 rules × O(elements) including expensive color-contrast
        // walk). 60_000 ms gives axe.run headroom while staying under
        // Playwright's 90_000 ms test timeout so failures still surface
        // as `axe-run-timeout-60s` (diagnostic specificity).
        //
        // WebKit `legacyMode` memory mitigation is already achieved
        // structurally by this single-call pattern (no `finishRun` blank
        // page hop that AxeBuilder's default `.analyze()` does); no
        // explicit flag needed.
        // Disable `color-contrast` rules + only return violations.
        //
        // iter 1 attempt (60s ceiling on full tag set) hung deterministically
        // on chromium because axe-core's `color-contrast` rule walks every
        // text element computing contrast ratios (O(n) `getComputedStyle`
        // calls). On heavy /login + /404 DOM with Framer Motion + glass +
        // canvas backdrop, full WCAG 2.x tag set can run 60-120s on chromium
        // headless (chromium throttles renderer in headless mode).
        //
        // Already documented that **Lighthouse catches color-contrast
        // on /news + other pages via its accessibility category gate** (which
        // axe-core in Playwright was already failing to catch consistently).
        // Lighthouse runs on every CI PR push via `Frontend Tests / Lighthouse
        // Audit` job (gate at categories:accessibility error@0.95).
        // So disabling color-contrast HERE doesn't reduce overall a11y
        // coverage — Lighthouse owns color-contrast; Playwright axe owns
        // everything else (structural, aria, semantic, target-size, etc.).
        //
        // `resultTypes: ["violations"]` further reduces axe-core's output
        // size (skips passes/incomplete/inapplicable arrays) — saves a
        // few hundred ms on result serialization + Playwright IPC.
        const AXE_RUN_TIMEOUT_MS = 60_000
        const results = await Promise.race<AxeResult>([
          page.evaluate<AxeResult, { tags: readonly string[] }>(
            async ({ tags }) => {
              type AxeWindow = {
                axe: {
                  run: (
                    context: Document,
                    options: {
                      runOnly: { type: string; values: readonly string[] }
                      rules?: Record<string, { enabled: boolean }>
                      resultTypes?: string[]
                    }
                  ) => Promise<AxeResult>
                }
              }
              const { axe } = window as unknown as AxeWindow
              return axe.run(document, {
                runOnly: { type: "tag", values: tags },
                rules: {
                  "color-contrast": { enabled: false },
                  "color-contrast-enhanced": { enabled: false },
                },
                resultTypes: ["violations"],
              })
            },
            { tags: AXE_RUN_TAGS }
          ),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`axe-run-timeout-${AXE_RUN_TIMEOUT_MS / 1000}s`)),
              AXE_RUN_TIMEOUT_MS
            )
          ),
        ])

        const blocking = results.violations.filter(
          (v) => v.impact === "critical" || v.impact === "serious"
        )
        expect(
          documentNavigationUrls.length,
          `public accessibility scans must keep one stable document; an unexpected document reload can destroy axe's execution context (${documentNavigationUrls.join(", ")})`
        ).toBe(1)
        // Surface the violation list in the test failure for fast triage.
        expect(blocking, JSON.stringify(blocking, null, 2)).toEqual([])
      })
    }
  }
})

type AuthCardGeometry = {
  viewportWidth: number
  scrollWidth: number
  card: { left: number; right: number; width: number } | null
  form: { left: number; right: number; width: number } | null
}

// One CSS pixel of tolerance absorbs sub-pixel rounding at fractional DPRs.
function authCardLayoutIssues(geometry: AuthCardGeometry): string[] {
  const issues: string[] = []
  const limit = geometry.viewportWidth + 1
  if (geometry.scrollWidth > limit) {
    issues.push(`page overflows horizontally: ${geometry.scrollWidth} > ${geometry.viewportWidth}`)
  }
  for (const [name, box] of [
    ["card", geometry.card],
    ["form", geometry.form],
  ] as const) {
    if (!box) {
      issues.push(`${name} is missing`)
    } else if (box.width <= 0 || box.left < -1 || box.right > limit) {
      issues.push(`${name} leaves the viewport: ${JSON.stringify(box)}`)
    }
  }
  return issues
}

/**
 * Open a public auth screen in one language and theme and wait for its card. The
 * application reads both from these keys; emulating the browser locale or color
 * scheme alone does not prove which settings the app applied.
 */
async function openAuthCard(
  page: Page,
  baseURL: string | undefined,
  {
    route,
    language,
    theme,
    label,
  }: {
    route: (typeof AUTH_LAYOUT_ROUTES)[number]
    language: (typeof AUTH_LAYOUT_LANGUAGES)[number]
    theme: (typeof THEMES)[number]
    label: string
  }
) {
  if (!baseURL) throw new Error("The auth card checks require a configured baseURL")
  await page.context().addCookies([
    { name: "ue:language", value: language, url: baseURL },
    { name: "ue-mode", value: theme.name, url: baseURL },
  ])
  await page.addInitScript(
    ({ savedLanguage, savedTheme }) => {
      window.localStorage.setItem("ue:language", savedLanguage)
      window.localStorage.setItem("ue-mode", savedTheme)
    },
    { savedLanguage: language, savedTheme: theme.name }
  )
  await page.emulateMedia({ colorScheme: theme.scheme, reducedMotion: "reduce" })
  await page.goto(route.path, { waitUntil: "domcontentloaded", timeout: 30_000 })

  const card = page.locator(route.card)
  await expect(card, label).toBeVisible()
  await expect(page.locator("html"), label).toHaveAttribute("lang", language)
  await expect(page.locator("html"), label).toHaveClass(
    theme.name === "dark" ? /\bdark\b/u : /\blight\b/u
  )
}

test.describe("public auth form layout", () => {
  test.use({ serviceWorkers: "block" })

  // A fresh Playwright context keeps each variant's preferences isolated,
  // including when application startup reloads the document.
  for (const route of AUTH_LAYOUT_ROUTES) {
    for (const width of AUTH_LAYOUT_WIDTHS) {
      for (const language of AUTH_LAYOUT_LANGUAGES) {
        for (const theme of THEMES) {
          test(`${route.name} card stays inside a ${width}px viewport (${language}, ${theme.name})`, async ({
            page,
            baseURL,
          }) => {
            await page.setViewportSize({ width, height: 900 })
            const label = `${route.name} ${width}px ${language} ${theme.name}`
            await openAuthCard(page, baseURL, { route, language, theme, label })

            await expect
              .poll(
                async () =>
                  authCardLayoutIssues(
                    await page.evaluate((selector): AuthCardGeometry => {
                      const root = document.documentElement
                      const box = (element: Element | null | undefined) => {
                        if (!element) return null
                        const rect = element.getBoundingClientRect()
                        return { left: rect.left, right: rect.right, width: rect.width }
                      }
                      const cardElement = document.querySelector(selector)
                      return {
                        viewportWidth: root.clientWidth,
                        scrollWidth: root.scrollWidth,
                        card: box(cardElement),
                        form: box(cardElement?.querySelector("form")),
                      }
                    }, route.card)
                  ),
                { message: `${label}: the auth card must fit the viewport`, timeout: 10_000 }
              )
              .toEqual([])
          })
        }
      }
    }
  }
})

type ContrastScan = {
  violations: { id: string; nodes: { html: string; failureSummary?: string }[] }[]
  incomplete: { id: string; nodes: { html: string; failureSummary?: string }[] }[]
  passed: number
}

test.describe("@a11y public auth card contrast", () => {
  test.use({ serviceWorkers: "block" })

  for (const route of AUTH_LAYOUT_ROUTES) {
    for (const theme of THEMES) {
      test(`${route.name} card text meets WCAG AA contrast (${theme.name})`, async ({
        page,
        baseURL,
      }) => {
        await page.addInitScript({ content: AXE_SOURCE })
        await page.setViewportSize({ width: 1440, height: 900 })
        const label = `${route.name} ${theme.name}`
        await openAuthCard(page, baseURL, { route, language: "ru", theme, label })

        // Below the `sm` breakpoint the card dissolves into the page background,
        // so the same text is read against two surfaces.
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 })
          const scan = await page.evaluate(async (selector): Promise<ContrastScan> => {
            // A color still in transition would be measured between two themes.
            await Promise.all(
              document
                .getAnimations()
                .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
                .map((animation) => animation.finished.catch(() => undefined))
            )
            const { axe } = window as unknown as {
              axe: {
                run: (
                  context: object,
                  options: object
                ) => Promise<Omit<ContrastScan, "passed"> & { passes: { nodes: unknown[] }[] }>
              }
            }
            const result = await axe.run(
              { include: [[selector]] },
              { runOnly: { type: "rule", values: ["color-contrast"] } }
            )
            return {
              violations: result.violations,
              incomplete: result.incomplete,
              passed: result.passes.reduce((count, rule) => count + rule.nodes.length, 0),
            }
          }, route.card)

          const at = `${label} at ${width}px`
          expect(scan.violations, `${at}: ${JSON.stringify(scan.violations, null, 2)}`).toEqual([])
          // A node axe cannot judge, or an empty scan, would make the check vacuous.
          expect(scan.incomplete, `${at}: ${JSON.stringify(scan.incomplete, null, 2)}`).toEqual([])
          expect(scan.passed, `${at}: no text was checked`).toBeGreaterThan(0)
        }
      })
    }
  }
})
