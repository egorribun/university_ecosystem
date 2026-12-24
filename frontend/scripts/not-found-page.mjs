/**
 * Product 404 document used before the React application is booted.
 *
 * The fallback deliberately has no application bundle or data fetches. It is
 * generated from trusted, localized strings and progressively enhanced by two
 * static scripts that the app shell also serves: `public/theme-init.js` applies
 * the stored theme before the first paint, and `public/not-found-i18n.js`
 * applies the stored language. Post-build gives both the CSP nonce marker and
 * passes in the hashed Onest font files and GUU logo of the Vite build.
 */

const NOT_FOUND_STRINGS = Object.freeze({
  ru: Object.freeze({
    pageTitle: "Страница не найдена — Экосистема ГУУ",
    brand: "Экосистема ГУУ",
    title: "Страница не найдена",
    description:
      "Похоже, такой страницы нет. Вернитесь в экосистему ГУУ или войдите в личный кабинет.",
    home: "Вернуться на главную",
    login: "Войти в систему",
  }),
  en: Object.freeze({
    pageTitle: "Page not found — GUU Ecosystem",
    brand: "GUU Ecosystem",
    title: "Page not found",
    description:
      "This page does not exist. Return to the GUU ecosystem or sign in to your dashboard.",
    home: "Return to dashboard",
    login: "Sign in",
  }),
})

/** The static scripts post-build marks with the CSP nonce, each exactly once. */
const NOT_FOUND_SCRIPT_TAGS = Object.freeze([
  '<script src="/theme-init.js"></script>',
  '<script type="module" src="/not-found-i18n.js" defer blocking="render"></script>',
])

/** Public GUU mark, used when the build's hashed logo is not supplied. */
const DEFAULT_LOGO_PATH = "/guu_logo.png"

// The unicode ranges of @fontsource-variable/onest, which the app loads. The
// page needs only the Cyrillic and Latin subsets for its RU/EN copy.
const ONEST_SUBSETS = Object.freeze({
  cyrillic: "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116",
  latin:
    "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329," +
    "U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
})
const ONEST_FILE_PATTERN = /^onest-(cyrillic|latin)-wght-normal-[A-Za-z0-9_-]+\.woff2$/u
const LOGO_FILE_PATTERN = /^guu_logo-[A-Za-z0-9_-]+\.png$/u

// Shown until Onest arrives: Arial metrics scaled to the Onest advance widths of
// this page's copy, so the swap does not rewrap lines and move the content.
const FALLBACK_FACES = [
  { weight: "100 500", names: ["Arial", "Liberation Sans", "Arimo"] },
  { weight: "600 900", names: ["Arial Bold", "Liberation Sans Bold", "Arimo Bold"] },
]
  .map(
    ({ weight, names }) => `
      @font-face {
        font-family: "Onest Fallback";
        font-weight: ${weight};
        size-adjust: 104%;
        src: ${names.map((name) => `local("${name}")`).join(", ")};
      }`
  )
  .join("")

// The app palette (src/styles/tokens): warm stone with the blue-600 accent in
// light, warm graphite with the cobalt accent in dark. Every text pair keeps
// WCAG AA 4.5:1 and the focus ring 3:1.
const LIGHT_PALETTE = Object.freeze({
  page: "#fafaf9",
  surface: "#ffffff",
  "surface-hover": "#f5f5f4",
  border: "#e7e5e4",
  text: "#1c1917",
  "text-secondary": "#57534e",
  accent: "#2563eb",
  solid: "#2563eb",
  "solid-hover": "#1d4ed8",
  "on-solid": "#ffffff",
  "mark-plate": "#ffffff",
})
const DARK_PALETTE = Object.freeze({
  page: "#100f0e",
  surface: "#1a1917",
  "surface-hover": "#22201e",
  border: "#2e2b28",
  text: "#eeebe7",
  "text-secondary": "#aea8a1",
  accent: "#7aa7ff",
  solid: "#2f6bed",
  "solid-hover": "#2860dc",
  "on-solid": "#ffffff",
  "mark-plate": "#f6f4f1",
})

const HTML_ESCAPE_MAP = Object.freeze({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
})

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/gu, (character) => HTML_ESCAPE_MAP[character])
}

export function normalizeNotFoundLanguage(language) {
  if (language === "en" || language === "ru") return language
  if (typeof language === "string") {
    const normalized = language.toLowerCase()
    if (normalized.startsWith("en")) return "en"
    if (normalized.startsWith("ru")) return "ru"
  }
  return "ru"
}

function paletteDeclarations(palette) {
  return Object.entries(palette)
    .map(([name, value]) => `--nf-${name}: ${value};`)
    .join(" ")
}

/**
 * Pick the Onest subsets out of the build's asset file names. Only names of the
 * exact fontsource shape are used, so nothing else can reach the stylesheet.
 */
export function selectOnestFonts(fontFiles = []) {
  const fonts = []
  for (const file of fontFiles) {
    const match = ONEST_FILE_PATTERN.exec(file)
    if (match && !fonts.some((font) => font.subset === match[1])) {
      fonts.push({ subset: match[1], href: `/assets/${file}` })
    }
  }
  return fonts.sort((left, right) => left.subset.localeCompare(right.subset))
}

/** The build's hashed logo when its name has the expected shape, else the public mark. */
export function resolveLogoPath(logoFile) {
  return typeof logoFile === "string" && LOGO_FILE_PATTERN.test(logoFile)
    ? `/assets/${logoFile}`
    : DEFAULT_LOGO_PATH
}

export function renderNotFoundPage(language = "ru", { fontFiles = [], logoFile } = {}) {
  const normalizedLanguage = normalizeNotFoundLanguage(language)
  const strings = NOT_FOUND_STRINGS[normalizedLanguage]
  const safeLanguage = escapeHtml(normalizedLanguage)
  const fonts = selectOnestFonts(fontFiles)
  const fontPreloads = fonts
    .map(
      ({ href }) =>
        `\n    <link rel="preload" as="font" type="font/woff2" crossorigin href="${escapeHtml(href)}">`
    )
    .join("")
  const fontFaces = fonts
    .map(
      ({ subset, href }) => `
      @font-face {
        font-family: "Onest Variable";
        font-style: normal;
        font-display: swap;
        font-weight: 100 900;
        src: url("${escapeHtml(href)}") format("woff2-variations");
        unicode-range: ${ONEST_SUBSETS[subset]};
      }`
    )
    .join("")

  return `<!doctype html>
<html lang="${safeLanguage}" data-not-found-page>
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <meta name="description" content="${escapeHtml(strings.description)}">
    <meta name="theme-color" content="${LIGHT_PALETTE.page}" media="(prefers-color-scheme: light)">
    <meta name="theme-color" content="${DARK_PALETTE.page}" media="(prefers-color-scheme: dark)">
    <title>${escapeHtml(strings.pageTitle)}</title>${fontPreloads}
    <!-- Applies the stored theme (or the system one) before the first paint, as in the app. -->
    ${NOT_FOUND_SCRIPT_TAGS[0]}
    <!-- Translates before the first paint: a later swap of the Russian copy moves the page. -->
    ${NOT_FOUND_SCRIPT_TAGS[1]}
    <style>${fontFaces}${fonts.length ? FALLBACK_FACES : ""}
      :root {
        color-scheme: light;
        ${paletteDeclarations(LIGHT_PALETTE)}
        font-family: "Onest Variable", "Onest Fallback", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
        background: var(--nf-page);
        color: var(--nf-text);
      }
      :root.dark {
        color-scheme: dark;
        ${paletteDeclarations(DARK_PALETTE)}
      }
      * { box-sizing: border-box; }
      body {
        display: flex;
        min-width: 320px;
        min-height: 100svh;
        flex-direction: column;
        margin: 0;
        background: var(--nf-page);
      }
      .not-found-header {
        display: flex;
        height: 64px;
        flex-shrink: 0;
        align-items: center;
        padding: 0 max(clamp(1rem, 5vw, 3rem), env(safe-area-inset-right)) 0 max(clamp(1rem, 5vw, 3rem), env(safe-area-inset-left));
        border-bottom: 1px solid var(--nf-border);
      }
      .not-found-brand {
        display: inline-flex;
        min-height: 44px;
        align-items: center;
        gap: 12px;
        padding: 4px 14px 4px 4px;
        border-radius: 999px;
        color: var(--nf-text);
        font-size: 1.125rem;
        font-weight: 600;
        letter-spacing: -0.01em;
        line-height: 1.25;
        text-decoration: none;
        transition: background-color 160ms ease;
      }
      .not-found-brand:hover { background: var(--nf-surface-hover); }
      .not-found-mark {
        display: inline-flex;
        width: 44px;
        height: 44px;
        flex-shrink: 0;
        align-items: center;
        justify-content: center;
        border: 1px solid var(--nf-border);
        border-radius: 50%;
        background: var(--nf-mark-plate);
      }
      .not-found-mark img {
        width: 75%;
        height: 75%;
        object-fit: contain;
      }
      .not-found-shell {
        display: grid;
        flex: 1;
        place-items: center;
        padding: 32px max(20px, env(safe-area-inset-right)) max(32px, env(safe-area-inset-bottom)) max(20px, env(safe-area-inset-left));
      }
      .not-found-card {
        width: min(100%, 30rem);
        text-align: center;
      }
      .not-found-code {
        margin: 0 0 16px;
        color: var(--nf-accent);
        font-size: clamp(3.5rem, 14vw, 5rem);
        font-weight: 600;
        letter-spacing: -0.04em;
        line-height: 1;
      }
      h1 {
        margin: 0;
        color: var(--nf-text);
        font-size: 1.5rem;
        font-weight: 600;
        letter-spacing: -0.01em;
        line-height: 1.25;
      }
      .not-found-description {
        /* Forty Onest zeros, in em: the ch unit would follow the fallback font before the swap. */
        max-width: 26.6em;
        margin: 12px auto 0;
        color: var(--nf-text-secondary);
        font-size: 1rem;
        line-height: 1.6;
      }
      .not-found-actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: center;
        gap: 12px;
        margin-top: 32px;
      }
      .not-found-action {
        display: inline-flex;
        min-height: 44px;
        align-items: center;
        justify-content: center;
        padding: 10px 20px;
        border: 1px solid var(--nf-solid);
        border-radius: 8px;
        color: var(--nf-on-solid);
        background: var(--nf-solid);
        font-size: .9375rem;
        font-weight: 500;
        line-height: 1.25;
        text-decoration: none;
        transition: background-color 160ms ease, border-color 160ms ease;
      }
      .not-found-action:hover { border-color: var(--nf-solid-hover); background: var(--nf-solid-hover); }
      .not-found-action.secondary {
        border-color: var(--nf-border);
        color: var(--nf-text);
        background: transparent;
      }
      .not-found-action.secondary:hover { border-color: var(--nf-border); background: var(--nf-surface-hover); }
      .not-found-brand:focus-visible,
      .not-found-action:focus-visible {
        outline: 2px solid var(--nf-accent);
        outline-offset: 2px;
      }
      /* From the sm breakpoint the content sits on one flat card, as the auth screens do. */
      @media (min-width: 640px) {
        .not-found-card {
          padding: 40px;
          border: 1px solid var(--nf-border);
          border-radius: 12px;
          background: var(--nf-surface);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .not-found-brand,
        .not-found-action { transition: none; }
      }
    </style>
    <!-- Without scripts the stored theme is unknown: follow the system preference. -->
    <noscript><style>@media (prefers-color-scheme: dark) { :root { color-scheme: dark; ${paletteDeclarations(DARK_PALETTE)} } }</style></noscript>
  </head>
  <body>
    <header class="not-found-header">
      <a class="not-found-brand" href="/dashboard">
        <span class="not-found-mark"><img src="${escapeHtml(resolveLogoPath(logoFile))}" alt="" width="33" height="33" decoding="async"></span>
        <span data-not-found-brand>${escapeHtml(strings.brand)}</span>
      </a>
    </header>
    <main class="not-found-shell" id="main-content" aria-labelledby="not-found-title">
      <section class="not-found-card">
        <p class="not-found-code" aria-hidden="true">404</p>
        <h1 id="not-found-title" data-i18n="notFound.title">${escapeHtml(strings.title)}</h1>
        <p class="not-found-description" data-i18n="notFound.description">${escapeHtml(strings.description)}</p>
        <nav class="not-found-actions">
          <a class="not-found-action" href="/dashboard" data-i18n="notFound.home">${escapeHtml(strings.home)}</a>
          <a class="not-found-action secondary" href="/login" data-i18n="notFound.login">${escapeHtml(strings.login)}</a>
        </nav>
      </section>
    </main>
  </body>
</html>
`
}

export { DARK_PALETTE, LIGHT_PALETTE, NOT_FOUND_SCRIPT_TAGS, NOT_FOUND_STRINGS }
