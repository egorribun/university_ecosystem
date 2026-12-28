import type { Page, Route } from "@playwright/test"
import { expect, test } from "./test"
import { useMockApi } from "./utils/mockApi"

// (ТЗ, negative scope): the Activity page must not offer learning goals
// or attendance targets. Registration statistics are in scope; goal and target
// controls are not. The stats summary is mocked with a populated payload so the
// negative checks run against the real populated page, not an error state.
// Checks the same mocked summary through the real chart transformations.
// This is frontend fixture evidence, not proof of populated live backend data.

const LANGUAGE_STORAGE_KEY = "ue:language"

// Heatmap dates use the browser's local calendar. Pin it explicitly so the
// fixed clock and inclusive range have the same meaning on every runner.
test.use({ timezoneId: "UTC" })

// Visible copy that would announce a learning goal, a learning target or an
// attendance target (RU and EN). Event "registration" copy is allowed.
const FORBIDDEN_TEXT =
  /\b(learning goals?|learning targets?|learning objectives?|goals?|attendance targets?|target attendance)\b|учебн\w*\s+цел|цел\w*\s+обучения|целев\w*\s+посещаем|посещаемост\w*\s+цел|цел\w*\s+посещаем/iu

const FORBIDDEN_TEST_ID =
  '[data-testid*="goal" i], [data-testid*="target" i], [data-testid*="learning" i], [data-testid*="attendance-target" i]'

// Section titles rendered for a populated page (ru/activity.json, en/activity.json).
const POPULATED_SECTION_TITLE: Record<string, string> = {
  ru: "Регистрации на мероприятия",
  en: "Event registrations",
}

const LOCALES = [
  { locale: "ru", label: "RU" },
  { locale: "en", label: "EN" },
] as const

const VIEWPORTS = [
  { width: 1440, height: 900, label: "1440" },
  { width: 768, height: 1024, label: "768" },
  { width: 390, height: 844, label: "390" },
] as const

const THEMES = ["light", "dark"] as const
type ActivityTheme = (typeof THEMES)[number]

const SUMMARY_ENVELOPE = {
  attendance: {
    percent: 72,
    present: 18,
    total: 25,
    streak_days: 3,
    period_key: "90d",
    period_label: "90 days",
    daily: [
      { date: "2026-11-10", registered: 4, total: 5 },
      { date: "2026-11-09", registered: 11, total: 15 },
      { date: "2026-11-11", registered: 3, total: 5 },
    ],
    trend: 12,
    recent: [
      { date: "2026-11-10", status: "present", course: "Algorithms" },
      { date: "2026-11-11", status: "late", course: "Databases" },
      { date: "2026-11-12", status: "present", course: "Algorithms" },
      { date: "2026-11-12", status: "present", course: "Databases" },
    ],
  },
  grades: {
    average: 84,
    scale: "100",
    trend: -6,
    recent: [
      { course: "Algorithms", score: 80, date: "2026-11-10" },
      { course: "Algorithms", score: 90, date: "2026-11-11" },
      { course: "Databases", score: 82, date: "2026-11-10" },
      { course: "Algorithms", score: 85, date: "2026-11-12" },
    ],
  },
  participation: {
    events: 4,
    hours: 6,
    groups: 2,
    trend: -1,
    recent: [
      { title: "Tech talk", date: "2026-11-09", role: "participant" },
      { title: "Campus tour", date: "2026-11-12", role: "participant" },
    ],
  },
}

// Explicit expected copy keeps locale regressions observable instead of deriving
// expectations from the same translations/components under test.
const POPULATED_COPY = {
  ru: {
    heatmap: "Тепловая карта активности по дням",
    // Cell labels take the count's plural form (1ae7e15c7); indexed by count 0-4.
    contributions: ["активностей", "активность", "активности", "активности", "активности"],
    trend: "Линейный график доли регистраций на мероприятия",
    dates: ["9 ноября 2026 г.", "10 ноября 2026 г.", "11 ноября 2026 г."],
    grades: "Столбчатая диаграмма оценок по предметам",
    gradeCard: "Статистика оценок",
    gradeGauge: "Шкала оценок: 84,0 из 100",
    gradeTrend: "-6,0 балла",
    gradeLabels: ["85,0/100", "82,0/100"],
    gradeCells: ["85,0 / 100", "82,0 / 100"],
    current: ["72%", "84,0", "4"],
    deltas: ["+20,0%", "-6,7%", "-20,0%"],
    comparison: "Сравнение периодов",
    labels: ["Регистрации", "Ср. оценка", "События"],
    previous: ["было 60%", "было 90,0", "было 5"],
  },
  en: {
    heatmap: "Activity heatmap calendar showing daily contributions",
    contributions: ["activities", "activity", "activities", "activities", "activities"],
    trend: "Line chart showing event registration percentage over time",
    dates: ["November 9, 2026", "November 10, 2026", "November 11, 2026"],
    grades: "Bar chart showing grades by subject",
    gradeCard: "Grade statistics",
    gradeGauge: "Grade gauge showing 84.0 out of 100",
    gradeTrend: "-6.0 points",
    gradeLabels: ["85.0/100", "82.0/100"],
    gradeCells: ["85.0 / 100", "82.0 / 100"],
    current: ["72%", "84.0", "4"],
    deltas: ["+20.0%", "-6.7%", "-20.0%"],
    comparison: "Period Comparison",
    labels: ["Registrations", "Avg. grade", "Events"],
    previous: ["vs 60%", "vs 90.0", "vs 5"],
  },
} as const

async function expectHeatmapWindow(page: Page, first: string, last: string) {
  const heatmap = page.getByRole("group", { name: POPULATED_COPY.en.heatmap, exact: true })
  const rows = heatmap.locator("tbody tr")
  await expect(rows).toHaveCount(90)
  await expect(rows.first().getByRole("rowheader")).toHaveText(first)
  await expect(rows.last().getByRole("rowheader")).toHaveText(last)
}

async function expectPopulatedValues(
  page: Page,
  locale: keyof typeof POPULATED_COPY,
  theme: ActivityTheme
) {
  const copy = POPULATED_COPY[locale]
  const heatmap = page.getByRole("group", { name: copy.heatmap, exact: true })
  await expect(heatmap).toBeVisible()
  // Counts merge all three recent arrays; daily registration totals are not
  // heatmap counts. Each section is below the five-item truncation boundary.
  const resolvedColors: string[] = []
  for (const [date, count, level] of [
    ["2026-11-09", 1, 1],
    ["2026-11-10", 3, 3],
    ["2026-11-11", 2, 2],
    ["2026-11-12", 4, 4],
    ["2026-11-14", 0, 0],
  ] as const) {
    const cell = heatmap.getByRole("img", {
      name: `${date}: ${count} ${copy.contributions[count]}`,
      exact: true,
    })
    await expect(cell).toBeVisible()
    await expect(cell).toHaveAttribute("style", `background-color: var(--activity-heat-${level});`)
    // Resolve the token independently on a temporary sibling. Checking the
    // painted value catches CSS overrides while following palette changes.
    const colors = await cell.evaluate(
      (element, { heatLevel, selectedTheme }) => {
        const token = `--activity-heat-${heatLevel}`
        const tokenValue = getComputedStyle(element).getPropertyValue(token).trim()
        const probe = document.createElement("span")
        probe.style.backgroundColor = `var(${token})`
        element.parentElement?.appendChild(probe)
        try {
          const current = getComputedStyle(probe).backgroundColor
          let light = current
          if (selectedTheme === "dark") {
            const roots = [document.documentElement, document.body]
            const classes = roots.map((root) => ({
              dark: root.classList.contains("dark"),
              light: root.classList.contains("light"),
            }))
            try {
              for (const root of roots) {
                root.classList.remove("dark")
                root.classList.add("light")
              }
              light = getComputedStyle(probe).backgroundColor
            } finally {
              roots.forEach((root, index) => {
                root.classList.toggle("dark", classes[index]?.dark ?? false)
                root.classList.toggle("light", classes[index]?.light ?? false)
              })
            }
          }
          return { tokenValue, current, light }
        } finally {
          probe.remove()
        }
      },
      { heatLevel: level, selectedTheme: theme }
    )
    expect(colors.tokenValue).not.toBe("")
    expect(colors.current).not.toBe("rgba(0, 0, 0, 0)")
    await expect(cell).toHaveCSS("background-color", colors.current)
    if (theme === "dark") expect(colors.current).not.toBe(colors.light)
    resolvedColors.push(colors.current)
    await expect(
      heatmap
        .getByRole("row")
        .filter({ has: page.getByRole("rowheader", { name: date, exact: true }) })
        .getByRole("cell")
    ).toHaveText(String(count))
  }
  expect(new Set(resolvedColors).size).toBe(5)
  await expect(heatmap.locator("tbody tr")).toHaveCount(90)
  await expect(heatmap.locator("tbody tr").first().getByRole("rowheader")).toHaveText("2026-08-17")
  await expect(heatmap.locator("tbody tr").last().getByRole("rowheader")).toHaveText("2026-11-14")

  const trend = page.getByRole("img", { name: copy.trend, exact: true })
  await expect(trend).toBeVisible()
  // The viewBox follows the rendered width, so one unit is one CSS pixel and
  // the axis text keeps its size on every screen.
  const box = await trend.boundingBox()
  const [, , width = 0, height = 0] = ((await trend.getAttribute("viewBox")) ?? "")
    .split(" ")
    .map(Number)
  expect(Math.abs(width - (box?.width ?? 0))).toBeLessThanOrEqual(1)
  // The edge dates always show; the middle one only where it cannot collide.
  const [firstDate = "", middleDate = "", lastDate = ""] = copy.dates
  await expect(trend.getByText(firstDate, { exact: true })).toBeVisible()
  await expect(trend.getByText(lastDate, { exact: true })).toBeVisible()
  await expect(trend.getByText(middleDate, { exact: true })).toHaveCount(width >= 360 ? 1 : 0)
  // Every axis label stays inside the chart.
  for (const label of await trend.locator("text").all()) {
    const labelBox = await label.boundingBox()
    expect(labelBox?.x ?? -1).toBeGreaterThanOrEqual((box?.x ?? 0) - 1)
    expect((labelBox?.x ?? 0) + (labelBox?.width ?? 0)).toBeLessThanOrEqual(
      (box?.x ?? 0) + (box?.width ?? 0) + 1
    )
  }
  // The value axis of a percentage series is 0-100 %.
  await expect(trend.locator("text[text-anchor='end']").filter({ hasText: /^\d+$/u })).toHaveText([
    "0",
    "25",
    "50",
    "75",
    "100",
  ])
  // The visible polyline must plot sorted daily ratios (73%, 80%, 60%), not recent-feed counts.
  // Plot padding: top 12, right 12, bottom 28, left 36.
  const plotWidth = width - 48
  const plotHeight = height - 40
  const points = await trend.locator("polyline").getAttribute("points")
  const coordinates = points?.split(/[ ,]/u).map(Number)
  expect(coordinates).toHaveLength(6)
  for (const [index, ratio] of [73, 80, 60].entries()) {
    expect(coordinates?.[index * 2]).toBeCloseTo(36 + (index / 2) * plotWidth, 5)
    expect(coordinates?.[index * 2 + 1]).toBeCloseTo(
      12 + plotHeight - (ratio / 100) * plotHeight,
      5
    )
  }
  const trendTable = page.getByRole("table", { name: copy.trend, exact: true })
  await expect(trendTable.locator("tbody th")).toHaveText([...copy.dates])
  await expect(trendTable.locator("tbody td")).toHaveText(["73", "80", "60"])

  const grades = page.getByRole("img", { name: copy.grades, exact: true })
  await expect(grades).toBeVisible()
  for (const label of copy.gradeLabels) {
    await expect(grades.getByText(label, { exact: true })).toBeVisible()
  }
  const gradeTable = page.getByRole("table", { name: copy.grades, exact: true })
  await expect(gradeTable.locator("tbody th")).toHaveText(["Algorithms", "Databases"])
  await expect(gradeTable.locator("tbody td")).toHaveText([...copy.gradeCells])
  const gradeCard = page.getByRole("group", { name: copy.gradeCard, exact: true })
  await expect(gradeCard.getByText("84/100", { exact: true })).toBeVisible()
  await expect(gradeCard.getByRole("img", { name: copy.gradeGauge, exact: true })).toBeVisible()
  await expect(gradeCard.getByText(copy.gradeTrend, { exact: true })).toBeVisible()

  const comparison = page.getByRole("region", { name: copy.comparison, exact: true })
  for (const index of [0, 1, 2] as const) {
    const current = copy.current[index]
    const delta = copy.deltas[index]
    const card = comparison.locator(".activity-comparative-card").filter({
      has: page.getByText(copy.labels[index], { exact: true }),
    })
    await expect(card.getByText(current, { exact: true })).toBeVisible()
    await expect(card.getByText(copy.previous[index], { exact: true })).toBeVisible()
    await expect(card.getByText(delta, { exact: true })).toBeVisible()
  }
}

async function mockActivitySummary(page: Page): Promise<void> {
  const baseURL = test.info().project.use.baseURL ?? "http://127.0.0.1:5173"
  const origin = new URL(baseURL).origin
  // Registered after the shared mock: keep the fixture on this server and
  // fall back to the shared routes for all other same-origin requests.
  await page.route("**/*", async (route: Route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) {
      await route.abort("blockedbyclient")
      return
    }
    if (route.request().method() !== "GET" || !/\/stats\/summary\/?$/u.test(url.pathname)) {
      await route.fallback()
      return
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(SUMMARY_ENVELOPE),
    })
  })
}

async function openActivity(page: Page, locale: string, theme: ActivityTheme): Promise<void> {
  await page.addInitScript((selectedTheme: ActivityTheme) => {
    window.localStorage.setItem("ue-mode", selectedTheme)
  }, theme)
  // Keep SSR cookies aligned with the shared mock's language and selected theme.
  const baseURL = test.info().project.use.baseURL ?? "http://127.0.0.1:5173"
  const origin = new URL(baseURL).origin
  await page.context().addCookies([
    { name: LANGUAGE_STORAGE_KEY, value: locale, url: origin },
    { name: "ue-mode", value: theme, url: origin },
  ])
  await page.goto("/activity", { waitUntil: "domcontentloaded" })
  await page.waitForFunction(() => window.__APP_HYDRATED === true, null, { timeout: 15_000 })
  await page.waitForURL(/\/activity$/u)
  await expect(page.locator("html")).toHaveAttribute("lang", locale)
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", theme)
  await expect(page.locator("body")).toHaveAttribute("data-color-scheme", theme)
  await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/u : /\blight\b/u)
}

for (const { locale, label: localeLabel } of LOCALES) {
  for (const viewport of VIEWPORTS) {
    for (const theme of THEMES) {
      const themeSuffix = theme === "dark" ? " dark" : ""
      test(`activity page has no learning goal or attendance target UI at ${viewport.label}px ${localeLabel}${themeSuffix}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height })
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" })
        // Keep heatmap calendar cells stable without freezing animation/network timers.
        await page.clock.setFixedTime(new Date("2026-11-14T12:00:00Z"))

        await useMockApi(page, { authenticated: true, language: locale })
        await mockActivitySummary(page)
        await openActivity(page, locale, theme)

        // The populated page must render its registration section with values,
        // and no error alert may be shown, before the negative checks run.
        await expect(
          page.getByText(POPULATED_SECTION_TITLE[locale] ?? "", { exact: false }).first()
        ).toBeVisible({ timeout: 30_000 })
        await expect(page.getByText("72", { exact: false }).first()).toBeVisible()
        // The route announcer is an empty role="alert"; only alerts with text count.
        await expect(page.getByRole("alert").filter({ hasText: /\S/u })).toHaveCount(0)

        await expectPopulatedValues(page, locale, theme)

        const visibleText = await page.locator("body").innerText()
        expect(visibleText).not.toMatch(FORBIDDEN_TEXT)

        await expect(page.locator(FORBIDDEN_TEST_ID)).toHaveCount(0)
      })
    }
  }
}

for (const { clock, first, last } of [
  { clock: "2026-11-13T23:59:59.999Z", first: "2026-08-16", last: "2026-11-13" },
  { clock: "2026-11-14T00:00:00.000Z", first: "2026-08-17", last: "2026-11-14" },
]) {
  test(`heatmap uses the inclusive UTC date window at ${clock}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
    await page.clock.setFixedTime(new Date(clock))
    await useMockApi(page, { authenticated: true, language: "en" })
    await mockActivitySummary(page)
    // The window follows the campus time zone, so this UTC case must not inherit the shared mock's zone.
    await page.route("**/api/v1/campus/config", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ campus_timezone: "UTC" }),
      })
    )
    await openActivity(page, "en", "dark")
    await expectHeatmapWindow(page, first, last)
  })
}
