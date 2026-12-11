import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { URL } from "node:url"

const specUrl = new URL("./news-responsive-matrix.live.spec.ts", import.meta.url)
const fixtureUrl = new URL("./fixtures.ts", import.meta.url)
const configUrl = new URL("../../playwright.live.config.ts", import.meta.url)
const planUrl = new URL("../../../docs/superpowers/plans/MVP_MASTER_PLAN.md", import.meta.url)
const newsHeaderUrl = new URL("../../src/features/news/components/NewsHeader.tsx", import.meta.url)
const pageHeaderUrl = new URL("../../src/components/ui/PageHeader.tsx", import.meta.url)
const filterChipUrl = new URL("../../src/components/ui/FilterChip.tsx", import.meta.url)
const englishNewsUrl = new URL("../../src/i18n/locales/en/news.json", import.meta.url)
const russianNewsUrl = new URL("../../src/i18n/locales/ru/news.json", import.meta.url)

test("real News content is checked in RU and EN across the approved width matrix", async () => {
  let spec
  try {
    spec = await readFile(specUrl, "utf8")
  } catch {
    assert.fail("the RU/EN News responsive acceptance scenario must exist")
  }

  const [fixtures, config, plan, newsHeader, pageHeader, englishNewsSource, russianNewsSource] =
    await Promise.all([
      readFile(fixtureUrl, "utf8"),
      readFile(configUrl, "utf8"),
      readFile(planUrl, "utf8"),
      readFile(newsHeaderUrl, "utf8"),
      readFile(pageHeaderUrl, "utf8"),
      readFile(englishNewsUrl, "utf8"),
      readFile(russianNewsUrl, "utf8"),
    ])

  assert.match(
    plan,
    /RU\/EN и ширины 390\/768\/1440 px обязательны; 360\/1024 px\s+проверять для меню, таблиц и рисковых адаптивных сценариев/u
  )
  assert.match(spec, /loginAs\(page, ["']student["']\)/u)
  assert.match(spec, /page\.goto\(["']\/news["']\)/u)
  assert.match(spec, /const WIDTHS\s*=\s*\[360,\s*390,\s*768,\s*1024,\s*1440\]/u)
  assert.match(spec, /language:\s*["']ru["']/u)
  assert.match(spec, /language:\s*["']en["']/u)
  assert.ok(spec.includes("listHeading: /^(?:University news|University news ?[0-9]+)$/u"))
  assert.ok(
    spec.includes("listHeading: /^(?:Новости университета|Новости университета ?[0-9]+)$/u")
  )
  assert.equal(JSON.parse(englishNewsSource).pageTitle, "University news")
  assert.equal(JSON.parse(russianNewsSource).pageTitle, "Новости университета")
  // The shared PageHeader renders the title as the <h1> and the count pill beside it.
  assert.match(
    newsHeader,
    /<PageHeader[\s\S]*?title=\{t\("news:pageTitle"\)\}[\s\S]*?badge=\{newsCount\}/u
  )
  assert.match(pageHeader, /<h1[\s\S]*?\{title\}[\s\S]*?<\/h1>[\s\S]*?\{badge\}/u)
  assert.match(
    spec,
    /expect\.poll\(\(\) => new URL\(page\.url\(\)\)\.pathname\)\.toBe\(["']\/news["']\)/u
  )
  assert.match(spec, /page\.setViewportSize\(\{\s*width,\s*height:/u)
  assert.match(spec, /getByRole\(["']heading["'],\s*\{\s*name:\s*locale\.listHeading/u)
  assert.match(spec, /getByRole\(["']link["'],\s*\{\s*name:\s*locale\.articleTitle/u)
  assert.match(spec, /documentElement\.scrollWidth/u)
  assert.match(spec, /toBeLessThanOrEqual\(\s*width\s*\+\s*1\s*\)/u)
  assert.doesNotMatch(
    spec,
    /page\.route\(|routeFromHAR|useMockApi|page\.request\.(?:post|put|patch|delete)\(/u
  )
  assert.match(
    fixtures,
    /export async function loginAs\(\s*page: Page,\s*role: Role,\s*cleanupDeadlineAtMs\?: number,\s*maximumOperationTimeoutMs = LIVE_OWNED_CLEANUP_OPERATION_TIMEOUT_MS\s*\): Promise<void> \{\s*await loginWith\(\s*page,\s*ROLES\[role\]\.email,\s*loginPasswordForRole\(role\),\s*cleanupDeadlineAtMs,\s*maximumOperationTimeoutMs\s*\)/u
  )
  assert.match(config, /name:\s*["']desktop["']/u)
  assert.match(config, /name:\s*["']mobile["']/u)
  assert.match(config, /trace:\s*["']off["']/u)
  assert.match(config, /screenshot:\s*["']off["']/u)
  assert.match(config, /video:\s*["']off["']/u)
})

test("the bounded News overflow diagnostic names only tag and class geometry", async () => {
  const spec = await readFile(specUrl, "utf8")
  assert.ok(spec.includes("const NEWS_OVERFLOW_DIAGNOSTIC_LIMIT = 4"))
  assert.match(spec, /UE_LIVE_NEWS_OVERFLOW_V1 project=/u)
  assert.ok(spec.includes("/^[a-z0-9.>-]{1,200}$/u"))
  assert.ok(spec.includes("/^[a-z][a-z0-9-]{0,23}$/u"))
  assert.match(spec, /metrics\.documentWidth > width \+ 1 \|\| metrics\.viewportWidth !== width/u)
  assert.doesNotMatch(spec, /innerText|innerHTML/u)
})

test("the R62 720x450 News recheck measures 44 px targets in RU and EN", async () => {
  const [spec, newsHeader, filterChip, englishNewsSource, russianNewsSource] = await Promise.all([
    readFile(specUrl, "utf8"),
    readFile(newsHeaderUrl, "utf8"),
    readFile(filterChipUrl, "utf8"),
    readFile(englishNewsUrl, "utf8"),
    readFile(russianNewsUrl, "utf8"),
  ])
  const reflow = spec.slice(spec.indexOf('test("seeded News reflows at the 720x450'))
  assert.ok(reflow.length > 0)
  assert.match(spec, /const REFLOW_VIEWPORT = \{ width: 720, height: 450 \} as const/u)
  assert.match(spec, /const REFLOW_MIN_TARGET_PX = 44\n/u)
  const toolbarName = /Фильтр новостей|Filter news/u
  const searchName = /Поиск новостей|Search news/u
  for (const source of [englishNewsSource, russianNewsSource]) {
    const news = JSON.parse(source)
    assert.match(news.aria.categoryFilter, toolbarName)
    assert.match(news.search.placeholder, searchName)
  }
  assert.ok(reflow.includes('getByRole("toolbar", { name: /Фильтр новостей|Filter news/u })'))
  assert.ok(reflow.includes('getByRole("textbox", { name: /Поиск новостей|Search news/u })'))
  assert.match(newsHeader, /className="min-h-11 w-full rounded-xl/u)
  // Category pills and the sort toggle are the shared FilterChip.
  assert.match(newsHeader, /<FilterChip\b/u)
  assert.match(filterChip, /min-h-\[44px\] min-w-\[44px\]/u)
  assert.match(reflow, /for \(const language of \["ru", "en"\] as const\)/u)
  assert.match(reflow, /await selectLanguageThroughSettings\(page, language\)/u)
  assert.match(reflow, /toHaveAttribute\("data-color-scheme", "light"\)/u)
  for (const key of ["ArrowLeft", "ArrowRight", "Enter"]) {
    assert.ok(reflow.includes(`page.keyboard.press("${key}")`))
  }
  assert.match(reflow, /metrics\.documentWidth,[\s\S]*?\.toBeLessThanOrEqual\(width \+ 1\)/u)
  assert.match(reflow, /toBeGreaterThanOrEqual\(\s*REFLOW_MIN_TARGET_PX\s*\)/u)
  assert.match(reflow, /targetWidth < REFLOW_MIN_TARGET_PX \|\| height < REFLOW_MIN_TARGET_PX/u)
  assert.doesNotMatch(reflow, /test\.skip\(/u)
})
