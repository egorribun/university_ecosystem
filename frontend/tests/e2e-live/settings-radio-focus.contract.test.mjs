import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { URL } from "node:url"

test("radio focus acceptance uses native keyboard and actual computed styles", async () => {
  const spec = await readFile(
    new URL("./settings-radio-focus.live.spec.ts", import.meta.url),
    "utf8"
  )
  const config = await readFile(new URL("../../playwright.live.config.ts", import.meta.url), "utf8")
  const radio = await readFile(
    new URL("../../src/components/ui/RadioGroup.tsx", import.meta.url),
    "utf8"
  )
  assert.match(config, /name:\s*["']desktop["']/u)
  assert.match(config, /name:\s*["']mobile["']/u)
  assert.match(spec, /from\s*["']\.\/fixtures["']/u)
  assert.match(spec, /loginAs\(page,\s*["']student["']\)/u)
  assert.match(spec, /page\.goto\(["']\/settings\?tab=general["']\)/u)
  assert.match(spec, /Тема\|Theme/u)
  assert.match(spec, /Система\|System/u)
  assert.match(spec, /expect\(accordion\)\.toBeFocused\(\)/u)
  assert.match(spec, /ancestor::label/u)
  assert.match(spec, /peer-focus-visible:shadow-focus/u)
  assert.match(spec, /getComputedStyle\(element\)\.boxShadow/u)
  assert.match(spec, /keyboard\.press\(["']Tab["']\)[\s\S]*expect\(systemRadio\)\.toBeFocused\(\)/u)
  assert.match(spec, /matches\(["']:focus-visible["']\)/u)
  assert.match(spec, /expect\.poll\(boxShadow\)\.not\.toBe\(unfocusedShadow\)/u)
  assert.match(
    spec,
    /keyboard\.press\(["']Shift\+Tab["']\)[\s\S]*expect\(accordion\)\.toBeFocused\(\)/u
  )
  assert.match(spec, /expect\.poll\(boxShadow\)\.toBe\(unfocusedShadow\)/u)
  assert.match(spec, /expect\(systemRadio\)\.toBeChecked\(\)/u)
  assert.match(radio, /peer sr-only/u)
  assert.match(radio, /peer-focus-visible:shadow-focus/u)
  assert.match(spec, /trace:\s*["']off["']/u)
  assert.match(spec, /screenshot:\s*["']off["']/u)
  assert.match(spec, /video:\s*["']off["']/u)
  assert.doesNotMatch(
    spec,
    /systemRadio\.click|\.focus\(|chooseTheme|localStorage|addInitScript|\.route\(|routeWebSocket|test\.skip|waitForTimeout/u
  )
})

test("semantic tokens use production CSS without changing saved theme", async () => {
  const spec = await readFile(
    new URL("./settings-radio-focus.live.spec.ts", import.meta.url),
    "utf8"
  )
  assert.match(spec, /Semantic tokens preserve percentage alpha in both themes/u)
  assert.match(spec, /\["light", "dark"\] as const/u)
  assert.match(spec, /colorScheme:\s*scheme/u)
  assert.match(spec, /page\.locator\("html"\).*toHaveAttribute\("data-color-scheme", scheme\)/u)
  assert.match(spec, /page\.locator\("body"\).*toHaveAttribute\("data-color-scheme", scheme\)/u)
  assert.match(spec, /expect\(systemRadio\)\.toBeChecked\(\)/u)
  for (const token of ["--error-bg", "--raw-shadow-sm", "--opacity-dim", "--raw-shadow-focus"]) {
    const observed =
      token === "--opacity-dim" || token === "--raw-shadow-focus"
        ? spec.includes(`var(${token})`)
        : spec.includes(`name: "${token.slice(2)}"`)
    assert.ok(observed, `Actual token ${token} must be observed`)
  }
  assert.match(spec, /getComputedStyle\(probe\)\.getPropertyValue\(property\)/u)
  assert.match(spec, /expect\(tokens\.opacity\)\.toBe\("0\.2"\)/u)
  assert.match(spec, /expect\(tokens\.focus\)\.toBe\(tokens\.focusExpected\)/u)
  assert.doesNotMatch(spec, /tokens\.glass|raw-shadow-glass/u)
  // Flat redesign: the nav/footer gradients and every legacy glass and matte
  // token were deleted from the token sheet, so the probe no longer reads them.
  const semantics = await readFile(
    new URL("../../src/styles/tokens/semantics.css", import.meta.url),
    "utf8"
  )
  for (const token of [
    "grad-nav-light",
    "grad-nav-dark",
    "bg-footer-light",
    "bg-footer-dark",
    "bg-nav-light",
    "bg-nav-dark",
    "glass-sheen",
    "glass-tint2",
    "glass-bg",
    "glass-bg-low",
    "glass-bg-high",
    "glass-border",
    "glass-tint1",
    "glass-tint3",
    "shadow-glass",
    "shadow-glass-strong",
    "raw-shadow-glass",
    "raw-shadow-glass-strong",
    "shadow-matte-card",
    "shadow-matte-card-hover",
    "raw-shadow-inner-premium",
    "grad-news-hero",
    "raw-shadow-premium",
    "raw-shadow-premium-lift",
    "raw-shadow-up",
    "shadow-glow-primary",
    "bg-surface-tint",
    "bg-panel",
    "shadow-glow-error",
    "shadow-glow-warning",
    "shadow-glow-success",
    "pill-bg",
    "drawer-accent-gradient",
    "bottom-pill-bg",
    "footer-accent-line",
    "msg-sidebar-bg",
    "msg-header-bg",
    "msg-sidebar-hover",
    "msg-sidebar-active",
    "msg-online-pulse",
    "overlay-bg",
  ]) {
    assert.ok(!spec.includes(`name: "${token}"`), `Deleted token ${token} must not be probed`)
    assert.ok(!spec.includes(`var(--${token})`), `Deleted token ${token} must not be referenced`)
    assert.ok(!semantics.includes(`--${token}:`), `Deleted token ${token} must stay deleted`)
  }
  const dashboardCss = await readFile(
    new URL("../../src/styles/tokens/dashboard.css", import.meta.url),
    "utf8"
  )
  for (const token of [
    "dash-hero-radial-top",
    "dash-hero-orb",
    "dash-hero-highlight",
    "dash-hero-highlight-soft",
  ]) {
    assert.ok(!spec.includes(`name: "${token}"`), `Deleted token ${token} must not be probed`)
    assert.ok(!dashboardCss.includes(`--${token}:`), `Deleted token ${token} must stay deleted`)
    assert.ok(
      !spec.includes(`var(--${token})`) && !dashboardCss.includes(`var(--${token})`),
      `Deleted token ${token} must not be referenced`
    )
  }
  assert.doesNotMatch(spec, /radial\(/u)
  // Finite references: property, theme scope, and literal expectation.
  // This guards the reviewed map, not merely the number of browser probes.
  const casesStart = spec.indexOf("const cases = [")
  const returnStart = spec.indexOf("return {", casesStart)
  assert.ok(casesStart >= 0 && returnStart > casesStart)
  const scopes = {
    global: spec.slice(casesStart, returnStart),
  }
  const compact = (source) => source.replace(/\s+/gu, "").replace(/,([)\]}])/gu, "$1")
  const references = [
    ["global", "error-bg", "background-color", `mix("var(--error-text)", 10)`],
    [
      "global",
      "raw-shadow-sm",
      "box-shadow",
      `[shadow("0 1px 3px", "black", 10), shadow("0 1px 2px", "black", 5)].join(", ")`,
    ],
    ["global", "raw-shadow-xs", "box-shadow", `shadow("0 1px 2px", "black", 5)`],
    [
      "global",
      "raw-shadow-md",
      "box-shadow",
      `[shadow("0 4px 12px", "black", 10), shadow("0 2px 4px", "black", 5)].join(", ")`,
    ],
    [
      "global",
      "primary-subtle",
      "background-color",
      `dark ? "var(--color-cobalt-950)" : "var(--color-blue-50)"`,
    ],
    [
      "global",
      "success-bg",
      "background-color",
      `dark ? mix("var(--color-emerald-500)", 20) : "var(--color-green-100)"`,
    ],
    [
      "global",
      "warning-bg",
      "background-color",
      `dark ? mix("var(--color-amber-500)", 20) : "var(--color-amber-100)"`,
    ],
  ]
  for (const [scope, name, property, expected] of references) {
    const declaration = `{name:"${name}",property:"${property}",expected:${expected}}`
    assert.ok(
      compact(scopes[scope]).includes(compact(declaration)),
      `Token ${name} must retain its ${scope} property and independent reference`
    )
  }
  assert.match(spec, /expect\(tokens\.cohort\)\.toHaveLength\(7\)/u)
  assert.match(spec, /for \(const probe of tokens\.cohort\)/u)
  assert.match(spec, /expect\.soft\(probe\.actual, label\)\.toBe\(probe\.expected\)/u)
  assert.match(spec, /finally\s*\{\s*probe\.remove\(\)/u)
  assert.match(spec, /finally\s*\{\s*host\.remove\(\)/u)
  assert.doesNotMatch(
    spec,
    /addStyleTag|createElement\(["']style["']\)|setProperty\(["']--|classList\.|chooseTheme|localStorage|addInitScript|\.route\(|routeWebSocket|test\.skip|waitForTimeout/u
  )
})
