import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import test from "node:test"
import { URL, pathToFileURL } from "node:url"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

const specUrl = new URL("./navigation-icons-motion.live.spec.ts", import.meta.url)
const preferencesUrl = new URL("./live-preferences.ts", import.meta.url)
const lucideIconsUrl = new URL("../../node_modules/lucide-react/dist/esm/icons/", import.meta.url)
const tailwindUrl = new URL("../../src/styles/tailwind.css", import.meta.url)
const primitivesUrl = new URL("../../src/styles/tokens/primitives.css", import.meta.url)
const stylesUrl = new URL("../../src/styles/", import.meta.url)
const languageContextUrl = new URL("../../src/contexts/LanguageContext.tsx", import.meta.url)
const themeContextUrl = new URL("../../src/contexts/ThemeContext.tsx", import.meta.url)
const navigationUrl = new URL("../../src/config/navigation.ts", import.meta.url)
const bottomNavUrl = new URL("../../src/components/layout/MobileBottomNav.tsx", import.meta.url)
const packageUrl = new URL("../../package.json", import.meta.url)

const [spec, preferences, tailwind, primitives, languageContext, themeContext, packageJson] =
  await Promise.all(
    [
      specUrl,
      preferencesUrl,
      tailwindUrl,
      primitivesUrl,
      languageContextUrl,
      themeContextUrl,
      packageUrl,
    ].map((url) => readFile(url, "utf8"))
  )

const numberConstant = (name) => {
  const match = spec.match(new RegExp(`const ${name} = ([0-9_]+)\\n`, "u"))
  assert.ok(match, name + " is a numeric constant")
  return Number(match[1].replaceAll("_", ""))
}

async function cssFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map((entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return cssFiles(path)
      return entry.name.endsWith(".css") ? [path] : []
    })
  )
  return files.flat()
}

test("the Lucide weight bounds hold for every icon of the installed icon set", async () => {
  const maxChildren = numberConstant("LUCIDE_MAX_CHILDREN")
  const maxChildMarkup = numberConstant("LUCIDE_MAX_CHILD_MARKUP")
  const allowedTags = JSON.parse(
    spec.match(/const LUCIDE_CHILD_TAGS = (\[[^\]]+\])/u)?.[1] ?? "null"
  )
  assert.ok(Array.isArray(allowedTags))
  assert.ok(spec.includes('const LUCIDE_VIEWBOX = "0 0 24 24"'))

  const directory = fileURLToPath(lucideIconsUrl)
  const files = (await readdir(directory)).filter((file) => file.endsWith(".mjs"))
  let icons = 0
  let heaviest = 0
  for (const file of files) {
    // Alias modules re-export a canonical icon and carry no icon data of their own.
    const { __iconData: icon } = await import(pathToFileURL(join(directory, file)).href)
    if (icon === undefined) continue
    icons += 1
    assert.equal(icon.size, 24, icon.name + " uses the 24-unit grid")
    assert.ok(icon.node.length <= maxChildren, icon.name + " child shapes")
    // React serializes each child as <tag attr="value"></tag>; keys are not rendered.
    const markup = icon.node
      .map(([tag, attributes]) => {
        assert.ok(allowedTags.includes(tag), icon.name + " uses primitive " + tag)
        const rendered = Object.entries(attributes)
          .filter(([attribute]) => attribute !== "key")
          .map(([attribute, value]) => `${attribute}="${value}"`)
          .join(" ")
        return `<${tag} ${rendered}></${tag}>`
      })
      .join("")
    heaviest = Math.max(heaviest, markup.length)
  }
  assert.ok(icons > 1000, "the installed lucide-react icon set is complete")
  assert.ok(heaviest <= maxChildMarkup, "the heaviest Lucide icon fits the markup bound")
  assert.match(packageJson, /"lucide-react": "/u)
})

test("the motion bounds are the design tokens and reduced-motion overrides", async () => {
  assert.equal(numberConstant("MICRO_INTERACTION_MAX_MS"), 500)
  assert.match(primitives, /--motion-duration-slow: 0\.5s;/u)
  assert.equal(numberConstant("REDUCED_MOTION_MAX_MS"), 10)
  assert.match(
    tailwind,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\*,\s*\*::before,\s*\*::after \{\s*animation-duration: 0ms !important;\s*animation-iteration-count: 1 !important;\s*scroll-behavior: auto !important;\s*transition-duration: 0ms !important;/u
  )
  const important = /(?:transition|animation)-duration:\s*([0-9.]+)(ms|s)\s*!important/gu
  let overrides = 0
  for (const file of await cssFiles(fileURLToPath(stylesUrl))) {
    for (const match of (await readFile(file, "utf8")).matchAll(important)) {
      overrides += 1
      const milliseconds = Number(match[1]) * (match[2] === "s" ? 1000 : 1)
      assert.ok(milliseconds <= 10, file + " keeps its forced duration within 10 ms")
    }
  }
  assert.ok(overrides >= 2)
})

test("the live audit pins RU/EN and light/dark through browser-local preferences", () => {
  assert.match(languageContext, /const storageKey = "ue:language"/u)
  assert.match(themeContext, /const THEME_COOKIE_NAME = "ue-mode"/u)
  assert.match(preferences, /\{ name: "ue:language", value: locale, url: liveBaseUrl \}/u)
  assert.match(preferences, /\{ name: "ue-mode", value: colorScheme, url: liveBaseUrl \}/u)
  assert.match(preferences, /page\.emulateMedia\(\{ colorScheme, reducedMotion \}\)/u)
  for (const pair of ['["ru", "light"]', '["ru", "dark"]', '["en", "light"]', '["en", "dark"]']) {
    assert.ok(spec.includes(pair), pair + " is part of the preference matrix")
  }
  assert.match(spec, /pinLivePreferences\(page, locale, colorScheme, "reduce"\)/u)
  assert.match(spec, /pinLivePreferences\(page, locale, colorScheme, "no-preference"\)/u)
  assert.match(spec, /width: 390, height: 844/u)
  assert.match(spec, /width: 1440, height: 900/u)
  assert.match(spec, /document\.getAnimations\(\)/u)
  assert.match(spec, /svg\.classList\.contains\("lucide"\)/u)
  assert.match(spec, /img, picture, canvas, video, svg image/u)
  assert.match(spec, /backgroundImage\.includes\("url\("\)/u)
  assert.match(spec, /\["navbar-logo-link", "navbar-account-btn"\]/u)
  assert.doesNotMatch(
    spec,
    /page\.route\(|routeWebSocket|useMockApi|waitForTimeout|page\.request\.(?:post|put|patch|delete)\(/u
  )
  assert.doesNotMatch(spec, /test\.(?:skip|only|fixme)\(/u)
  assert.ok(
    JSON.parse(packageJson)
      .scripts["test:e2e:live:contract"].split(/\s+/u)
      .includes("tests/e2e-live/navigation-icons-motion.contract.test.mjs")
  )
})

test("navigation and bottom-tab icons come from lucide-react", async () => {
  const [navigation, bottomNav] = await Promise.all([
    readFile(navigationUrl, "utf8"),
    readFile(bottomNavUrl, "utf8"),
  ])
  assert.match(navigation, /\} from "lucide-react"/u)
  assert.match(bottomNav, /\} from "lucide-react"/u)
  assert.match(bottomNav, /data-tab-key=\{it\.to\}/u)
})
