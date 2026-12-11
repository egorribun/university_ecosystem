import { render, screen, within } from "@testing-library/react"
import { createInstance } from "i18next"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AttendanceCard } from "../AttendanceCard"
import { GradesCard } from "../GradesCard"
import { ParticipationCard } from "../ParticipationCard"
import TrendChip from "../TrendChip"
import enActivity from "@/i18n/locales/en/activity.json"
import ruActivity from "@/i18n/locales/ru/activity.json"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

type Language = "en" | "ru"

async function renderActivityCards(language: Language, attendanceTrend = 2.5) {
  const i18n = createInstance()
  await i18n.init({
    lng: language,
    resources: { en: { activity: enActivity }, ru: { activity: ruActivity } },
    interpolation: { escapeValue: false },
  })

  return render(
    <I18nextProvider i18n={i18n}>
      <div>
        <AttendanceCard
          hasInitiallyLoaded
          ringSize={64}
          attendance={{
            percent: 80,
            present: 8,
            total: 10,
            trend: attendanceTrend,
            periodKey: "90d",
            periodLabel: "90 days",
            recent: [],
          }}
        />
        <GradesCard
          hasInitiallyLoaded
          ringSize={64}
          grades={{ average: 4.2, scale: "5", trend: 0.5, recent: [] }}
        />
        <ParticipationCard
          hasInitiallyLoaded
          ringSize={64}
          separator=" • "
          participation={{ events: 4, trend: 2, recent: [] }}
        />
      </div>
    </I18nextProvider>
  )
}

beforeEach(() => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }) as MediaQueryList
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

const localizedCases: Array<{
  language: Language
  attendanceName: string
  attendanceTitle: string
  gradesName: string
  participationName: string
  attendanceTrend: string
  gradesTrend: string
  participationTrend: string
}> = [
  {
    language: "en",
    attendanceName: enActivity.a11y.attendanceCard,
    attendanceTitle: "Event registrations",
    gradesName: enActivity.a11y.gradesCard,
    participationName: enActivity.a11y.participationCard,
    attendanceTrend: "+2.5 pp",
    gradesTrend: "+0.5 points",
    participationTrend: "+2 events",
  },
  {
    language: "ru",
    attendanceName: ruActivity.a11y.attendanceCard,
    attendanceTitle: "Регистрации на мероприятия",
    gradesName: ruActivity.a11y.gradesCard,
    participationName: ruActivity.a11y.participationCard,
    attendanceTrend: "+2,5 п.п.",
    gradesTrend: "+0,5 балла",
    participationTrend: "+2 события",
  },
]

describe("activity trend units", () => {
  it.each(localizedCases)("renders localized real-card trends in $language", async (row) => {
    await renderActivityCards(row.language)

    const attendance = within(screen.getByRole("group", { name: row.attendanceName }))
    const grades = within(screen.getByRole("group", { name: row.gradesName }))
    const participation = within(screen.getByRole("group", { name: row.participationName }))
    expect(attendance.getByText(row.attendanceTitle)).toBeVisible()
    expect(attendance.getByText(row.attendanceTrend)).toBeVisible()
    expect(grades.getByText(row.gradesTrend)).toBeVisible()
    expect(participation.getByText(row.participationTrend)).toBeVisible()
  })

  it.each([
    { language: "en" as const, value: -0.04, expected: "0.0 pp" },
    { language: "ru" as const, value: -0.04, expected: "0,0 п.п." },
    { language: "en" as const, value: -2.5, expected: "-2.5 pp" },
    { language: "ru" as const, value: -2.5, expected: "-2,5 п.п." },
  ])("formats signed attendance trends in $language", async ({ language, value, expected }) => {
    await renderActivityCards(language, value)

    const name = language === "ru" ? ruActivity.a11y.attendanceCard : enActivity.a11y.attendanceCard
    const attendance = within(screen.getByRole("group", { name }))
    expect(attendance.getByText(expected)).toBeVisible()
    expect(attendance.queryByText(/[-−]0[.,]0/)).not.toBeInTheDocument()
  })
})

describe("activity card type sizes", () => {
  it("sets each card figure at the card-title size and its trend at the extra-small chip size", async () => {
    await renderActivityCards("en")

    for (const [name, trend] of [
      [enActivity.a11y.attendanceCard, "+2.5 pp"],
      [enActivity.a11y.gradesCard, "+0.5 points"],
      [enActivity.a11y.participationCard, "+2 events"],
    ] as const) {
      const card = screen.getByRole("group", { name })
      const chip = within(card).getByText(trend).parentElement!
      expect(chip).toHaveClass("text-(length:--fs-badge)")
      expectBaseUtility(chip, "font-size", "var(--fs-badge)")
      // The figure leads the chip's row. A bare text-(--fs-activity-card-title)
      // compiled to a colour, so it fell back to the inherited body size.
      const figure = chip.parentElement!.firstElementChild as HTMLElement
      expect(figure).toHaveClass("tabular-nums", "text-(length:--fs-activity-card-title)")
      expectBaseUtility(figure, "font-size", "var(--fs-activity-card-title)")
    }
  })

  it("keeps each figure and trend on one line and moves the chip under a long figure", async () => {
    await renderActivityCards("ru")

    for (const [name, trend] of [
      [ruActivity.a11y.attendanceCard, "+2,5 п.п."],
      [ruActivity.a11y.gradesCard, "+0,5 балла"],
      [ruActivity.a11y.participationCard, "+2 события"],
    ] as const) {
      const card = screen.getByRole("group", { name })
      const chip = within(card).getByText(trend).parentElement!
      const row = chip.parentElement!
      expectBaseUtility(chip, "white-space", "nowrap")
      expectBaseUtility(row.firstElementChild as HTMLElement, "white-space", "nowrap")
      expectBaseUtility(row, "flex-wrap", "wrap")
    }
  })
})

describe("localized trend plurals", () => {
  it.each([
    {
      initialLanguage: "ru",
      language: "ru",
      formattedLocale: "ru",
      expected: "+2,5 п.п.",
    },
    {
      initialLanguage: "en",
      language: "",
      formattedLocale: "en",
      expected: "+2.5 pp",
    },
  ])(
    "uses $formattedLocale when resolvedLanguage is unavailable",
    async ({ initialLanguage, language, formattedLocale, expected }) => {
      const i18n = createInstance()
      await i18n.init({
        lng: initialLanguage,
        resources: { en: { activity: enActivity }, ru: { activity: ruActivity } },
        interpolation: { escapeValue: false },
      })
      i18n.resolvedLanguage = undefined
      i18n.language = language

      const numberFormat = vi.spyOn(Intl, "NumberFormat")
      render(
        <I18nextProvider i18n={i18n}>
          <TrendChip value={2.5} unit="percentagePoints" />
        </I18nextProvider>
      )

      expect(numberFormat).toHaveBeenCalledWith(formattedLocale, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      })
      expect(screen.getByText(expected)).toBeVisible()
    }
  )

  it.each([
    { language: "en", unit: "points" as const, value: 1, expected: "+1.0 point" },
    { language: "en", unit: "events" as const, value: -1, expected: "-1 event" },
    { language: "ru", unit: "points" as const, value: 5, expected: "+5,0 баллов" },
    { language: "ru", unit: "events" as const, value: 1, expected: "+1 событие" },
    { language: "ru", unit: "events" as const, value: 5, expected: "+5 событий" },
    { language: "ru", unit: "events" as const, value: -2, expected: "-2 события" },
  ])("formats $expected in $language", async ({ language, unit, value, expected }) => {
    const i18n = createInstance()
    await i18n.init({
      lng: language,
      resources: { en: { activity: enActivity }, ru: { activity: ruActivity } },
      interpolation: { escapeValue: false },
    })
    render(
      <I18nextProvider i18n={i18n}>
        <TrendChip value={value} unit={unit} />
      </I18nextProvider>
    )
    expect(screen.getByText(expected)).toBeVisible()
  })
})
