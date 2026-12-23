import assert from "node:assert/strict"
import test from "node:test"

import {
  DARK_PALETTE,
  escapeHtml,
  LIGHT_PALETTE,
  NOT_FOUND_SCRIPT_TAGS,
  normalizeNotFoundLanguage,
  renderNotFoundPage,
  resolveLogoPath,
  selectOnestFonts,
} from "./not-found-page.mjs"

const BUILD_ASSETS = Object.freeze({
  fontFiles: ["onest-cyrillic-wght-normal-Bx1_2c.woff2", "onest-latin-wght-normal-Lt9-8z.woff2"],
  logoFile: "guu_logo-Dq7xY2.png",
})

const styleOf = (html) => html.match(/<style>([\s\S]*?)<\/style>/u)[1]

test("the default not-found document is a lightweight Russian product page", () => {
  const html = renderNotFoundPage()

  assert.match(html, /<!doctype html>/iu)
  assert.match(html, /<html lang="ru" data-not-found-page>/u)
  assert.match(html, /Страница не найдена/u)
  assert.match(html, /href="\/dashboard"/u)
  assert.match(html, /href="\/login"/u)
  assert.match(html, /src="\/not-found-i18n\.js"/u)
  assert.doesNotMatch(html, /assets\/index-[^"']+\.js/u)
  assert.doesNotMatch(html, /react(?:-|\.)/iu)
})

test("the not-found renderer supports English without shipping the application shell", () => {
  const html = renderNotFoundPage("en")

  assert.match(html, /<html lang="en" data-not-found-page>/u)
  assert.match(html, /Page not found/u)
  assert.match(html, /Return to dashboard/u)
  assert.match(html, /Sign in/u)
  assert.match(html, /<span data-not-found-brand>GUU Ecosystem<\/span>/u)
  assert.doesNotMatch(html, /Экосистема/u)
  assert.doesNotMatch(html, /static-spa/u)
})

test("the translator runs before the first paint, so an English browser sees no reflow", () => {
  const html = renderNotFoundPage()

  // The server copy is Russian. A translation applied after the first paint
  // rewraps the vertically centred text and moves the whole page (CLS), so the
  // module sits in <head>, where `blocking="render"` holds the paint for it.
  const head = html.match(/<head>([\s\S]*?)<\/head>/u)[1]
  assert.match(
    head,
    /<script [^>]*src="\/not-found-i18n\.js"[^>]* blocking="render"[^>]*><\/script>/u
  )
})

test("the font swap does not rewrap the copy: a width-matched fallback precedes the UI stack", () => {
  const style = styleOf(renderNotFoundPage("ru", BUILD_ASSETS))

  assert.match(style, /font-family: "Onest Variable", "Onest Fallback", system-ui/u)
  assert.equal(style.match(/font-family: "Onest Fallback";[^}]*size-adjust: 104%;/gu)?.length, 2)
  // `ch` follows the font in use; `em` keeps the measure the same before the swap.
  assert.doesNotMatch(style, /\dch\b/u)
})

test("language normalization fails closed to Russian", () => {
  assert.equal(normalizeNotFoundLanguage("en-US"), "en")
  assert.equal(normalizeNotFoundLanguage("ru-RU"), "ru")
  assert.equal(normalizeNotFoundLanguage("de"), "ru")
  assert.equal(normalizeNotFoundLanguage(undefined), "ru")
})

test("HTML escaping protects reusable template values", () => {
  assert.equal(
    escapeHtml(`<script>alert("x")</script> & 'quoted'`),
    "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quoted&#39;"
  )
})

test("the page has the app header: the GUU mark and the product name, linking home", () => {
  const html = renderNotFoundPage("ru", BUILD_ASSETS)

  const header = html.match(/<header class="not-found-header">([\s\S]*?)<\/header>/u)[1]
  assert.match(header, /<a class="not-found-brand" href="\/dashboard">/u)
  assert.match(
    header,
    /<span class="not-found-mark"><img src="\/assets\/guu_logo-Dq7xY2\.png" alt="" width="33" height="33" decoding="async"><\/span>/u
  )
  assert.match(header, /<span data-not-found-brand>Экосистема ГУУ<\/span>/u)
  assert.ok(html.indexOf("</header>") < html.indexOf('<main class="not-found-shell"'))
})

test("the logo falls back to the public mark unless a hashed build logo is given", () => {
  assert.equal(resolveLogoPath("guu_logo-Dq7xY2.png"), "/assets/guu_logo-Dq7xY2.png")
  assert.equal(resolveLogoPath(undefined), "/guu_logo.png")
  assert.equal(resolveLogoPath("guu_logo.png"), "/guu_logo.png")
  assert.equal(resolveLogoPath('guu_logo-a".png'), "/guu_logo.png")
  assert.equal(resolveLogoPath("../guu_logo-a.png"), "/guu_logo.png")
  assert.match(renderNotFoundPage(), /<img src="\/guu_logo\.png" alt=""/u)
})

test("the page is set in the build's Onest subsets", () => {
  const html = renderNotFoundPage("ru", BUILD_ASSETS)
  const style = styleOf(html)

  assert.match(style, /font-family: "Onest Variable", "Onest Fallback", system-ui,/u)
  const faces = [...style.matchAll(/@font-face \{([\s\S]*?)\}/gu)]
    .map((match) => match[1])
    .filter((face) => !face.includes('"Onest Fallback"'))
  assert.equal(faces.length, 2)
  assert.match(faces[0], /src: url\("\/assets\/onest-cyrillic-wght-normal-Bx1_2c\.woff2"\)/u)
  assert.match(faces[0], /unicode-range: U\+0301,U\+0400-045F,/u)
  assert.match(faces[1], /src: url\("\/assets\/onest-latin-wght-normal-Lt9-8z\.woff2"\)/u)
  assert.match(faces[1], /unicode-range: U\+0000-00FF,/u)
  for (const face of faces) {
    assert.match(face, /font-family: "Onest Variable";/u)
    assert.match(face, /font-display: swap;/u)
    assert.match(face, /format\("woff2-variations"\)/u)
  }
  for (const file of BUILD_ASSETS.fontFiles) {
    assert.ok(
      html.includes(
        `<link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/${file}">`
      )
    )
  }
})

test("only fontsource-shaped Onest files reach the stylesheet, one per subset", () => {
  assert.deepEqual(
    selectOnestFonts([
      "onest-latin-wght-normal-A1.woff2",
      "onest-latin-wght-normal-B2.woff2",
      "onest-cyrillic-ext-wght-normal-C3.woff2",
      'onest-cyrillic-wght-normal-x".woff2',
      "onest-cyrillic-wght-normal-D4.woff2",
      "index-E5.js",
    ]),
    [
      { subset: "cyrillic", href: "/assets/onest-cyrillic-wght-normal-D4.woff2" },
      { subset: "latin", href: "/assets/onest-latin-wght-normal-A1.woff2" },
    ]
  )
  assert.deepEqual(selectOnestFonts(), [])

  const html = renderNotFoundPage()
  assert.doesNotMatch(html, /@font-face|rel="preload"/u)
  assert.match(styleOf(html), /font-family: "Onest Variable", "Onest Fallback", system-ui,/u)
})

test("the card is flat and the type uses the 400/500/600 weights only", () => {
  const style = styleOf(renderNotFoundPage("ru", BUILD_ASSETS))

  assert.doesNotMatch(style, /box-shadow|text-shadow|gradient|blur|backdrop-filter|transform/u)
  // The ranges are what the @font-face rules cover, not weights in use.
  const weights = [...style.matchAll(/font-weight: ([^;]+);/gu)].map((match) => match[1])
  assert.deepEqual([...new Set(weights)].sort(), ["100 500", "100 900", "500", "600", "600 900"])
  assert.match(
    style,
    /\.not-found-card \{\s*padding: 40px;\s*border: 1px solid var\(--nf-border\);/u
  )
})

test("the page follows the app's stored theme, and the system theme without scripts", () => {
  const html = renderNotFoundPage("ru", BUILD_ASSETS)
  const style = styleOf(html)

  assert.match(style, /:root \{\s*color-scheme: light;\s*--nf-page: #fafaf9;/u)
  assert.match(style, /:root\.dark \{\s*color-scheme: dark;\s*--nf-page: #100f0e;/u)
  for (const [name, value] of Object.entries({ ...LIGHT_PALETTE, ...DARK_PALETTE })) {
    assert.ok(style.includes(`--nf-${name}: ${value};`), name)
  }
  assert.equal(DARK_PALETTE.surface, "#1a1917")
  assert.equal(DARK_PALETTE.border, "#2e2b28")
  assert.equal(DARK_PALETTE.text, "#eeebe7")
  assert.equal(LIGHT_PALETTE.accent, "#2563eb")

  // theme-init.js runs before the stylesheet and toggles html.dark from the stored
  // "ue-mode" preference or the system one, as in the app shell.
  assert.ok(html.indexOf(NOT_FOUND_SCRIPT_TAGS[0]) < html.indexOf("<style>"))
  assert.match(
    html,
    /<noscript><style>@media \(prefers-color-scheme: dark\) \{ :root \{ color-scheme: dark; --nf-page: #100f0e;[^<]*\} \}<\/style><\/noscript>\s*<\/head>/u
  )
  assert.match(
    html,
    /<meta name="theme-color" content="#fafaf9" media="\(prefers-color-scheme: light\)">/u
  )
  assert.match(
    html,
    /<meta name="theme-color" content="#100f0e" media="\(prefers-color-scheme: dark\)">/u
  )
})

test("the page runs only the two controlled static scripts and no inline script", () => {
  const html = renderNotFoundPage("ru", BUILD_ASSETS)
  const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script[^>]*>/giu)

  assert.deepEqual(scripts, [...NOT_FOUND_SCRIPT_TAGS])
  assert.deepEqual(NOT_FOUND_SCRIPT_TAGS, [
    '<script src="/theme-init.js"></script>',
    '<script type="module" src="/not-found-i18n.js" defer blocking="render"></script>',
  ])
  assert.doesNotMatch(html, /\son[a-z]+=/iu)
})
