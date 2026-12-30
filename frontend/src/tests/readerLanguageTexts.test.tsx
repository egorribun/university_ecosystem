import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios"
import { render, screen } from "@testing-library/react"
import type { TFunction } from "i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { FeatureErrorBoundary } from "@/components/error/FeatureErrorBoundary"
import { ActivityBarChart } from "@/features/activity/components/ActivityBarChart"
import { ActivityComparativeCard } from "@/features/activity/components/ActivityComparativeCard"
import AnimatedRing from "@/features/activity/components/AnimatedRing"
import TrendChip from "@/features/activity/components/TrendChip"
import { describeSessionLimit } from "@/features/auth/serverErrors"
import i18n from "@/i18n/config"
import { formatDecimal, formatMeasure } from "@/utils/formatDecimal"

const t = i18n.t.bind(i18n) as TFunction

function refusal(detail: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() }
  const response = { status: 403, data: { detail }, config } as unknown as AxiosResponse
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response)
}

function Broken(): never {
  throw new Error("boom")
}

describe("texts in the reader's language", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("ru")
  })

  it("writes numbers with the language's decimal mark", async () => {
    expect(formatDecimal(4.5, 1, i18n)).toBe("4,5")
    expect(formatMeasure(2.5, i18n)).toBe("2,5")
    expect(formatMeasure(1234.567, i18n)).toBe("1234,57")
    const resolvedOnly = i18n.createInstance()
    resolvedOnly.resolvedLanguage = "ru"
    resolvedOnly.language = ""
    expect(formatDecimal(4.5, 1, resolvedOnly)).toBe("4,5")
    await i18n.changeLanguage("en")
    expect(formatDecimal(4.5, 1, i18n)).toBe("4.5")
    // A stubbed translation hook hands over no instance.
    expect(formatMeasure(1.25, undefined)).toBe("1.25")
  })

  it.each([
    [-0, 1, "0,0"],
    [-0.001, 1, "0,0"],
    [-0.04, 1, "0,0"],
    [-0.4, 0, "0"],
    [-0.06, 1, "-0,1"],
    [-10.04, 1, "-10,0"],
  ])("writes %s with %s decimals, and a zero without a minus", (value, digits, expected) => {
    expect(formatDecimal(value, digits, i18n)).toBe(expected)
  })

  it.each([
    [1, "points" as const, "+1,0 балла"],
    [5, "points" as const, "+5,0 балла"],
    [0, "points" as const, "0,0 балла"],
    [12.3, "percent" as const, "+12,3%"],
  ])("words a trend of %s %s", (value, unit, expected) => {
    render(<TrendChip value={value} unit={unit} />)
    expect(screen.getByText(expected)).toBeInTheDocument()
  })

  it("shows a grade and its chart with a decimal comma", () => {
    render(
      <>
        <AnimatedRing value={4.5} max={5} mode="gauge" ariaLabel="ring" />
        <ActivityBarChart data={[{ label: "Алгебра", value: 4.5, max: 5 }]} ariaLabel="chart" />
      </>
    )
    expect(screen.getByText("4,5")).toBeInTheDocument()
    expect(screen.getByText("4,5 / 5")).toBeInTheDocument()
  })

  it("compares two periods with a decimal comma", () => {
    render(
      <ActivityComparativeCard
        label="Средний балл"
        current={84}
        previous={90}
        delta={-6.7}
        format="decimal"
        colorVar="var(--activity-grade-accent)"
      />
    )
    expect(screen.getByText("84,0")).toBeInTheDocument()
    expect(screen.getByText("было 90,0")).toBeInTheDocument()
    expect(screen.getByText("-6,7%")).toBeInTheDocument()
  })

  it.each([
    ["schedule", "Раздел «Расписание» временно недоступен"],
    ["admin-users", "Раздел «Пользователи» временно недоступен"],
    ["messenger", "Раздел «Сообщения» временно недоступен"],
    [undefined, "Раздел временно недоступен"],
  ])("names the failed %s section, not its internal code", (featureName, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    render(
      <FeatureErrorBoundary {...(featureName ? { featureName } : {})} reportToSentry={false}>
        <Broken />
      </FeatureErrorBoundary>
    )
    expect(screen.getByRole("heading")).toHaveTextContent(expected)
  })

  it("says in words that every session is taken", () => {
    expect(describeSessionLimit(refusal("too_many_sessions"), t)).toBe(
      "Достигнут лимит активных сессий. Выйдите из аккаунта на другом устройстве и попробуйте снова."
    )
    expect(describeSessionLimit(refusal("other"), t)).toBeNull()
    expect(describeSessionLimit(new Error("too_many_sessions"), t)).toBeNull()
  })

  it.each([
    [1, "1 непрочитанное сообщение"],
    [2, "2 непрочитанных сообщения"],
    [5, "5 непрочитанных сообщений"],
    [21, "21 непрочитанное сообщение"],
  ])("counts %s unread messages", (count, expected) => {
    expect(i18n.t("messenger:aria.unread", { count })).toBe(expected)
  })

  it.each([
    ["settings:emailConfirm.success.body", "Все сессии завершены — войдите снова", "signed out"],
    ["auth:mfa.stepUp.description", "многофакторная аутентификация", "multi-factor"],
    ["auth:register.role.admin", "Администратор", "Admin"],
    ["map:campusMap.ariaLabel", "с девятью зданиями", "nine buildings"],
    ["map:rooms.ЛК-304.name", "в международном бизнесе", "International Business"],
    ["map:rooms.Б-201.name", "", "Dryland Training Hall"],
    ["admin:audit.details.notAvailable", "Н/Д", "N/A"],
    ["schedule:actions.addLesson", "Добавить занятие: ", "Add lesson for "],
    ["schedule:shortcuts.today", "Перейти к сегодняшнему дню", ""],
    ["events:card.statuses.live", "Идёт сейчас", "Live"],
    ["system:offlineFallback.title", "офлайн", "offline"],
    ["profile:placeholders.about", "Расскажите о себе", "Tell us about yourself"],
    ["messenger:seenByGroup", "Просмотрено", "Seen by"],
    ["messenger:error.actionFailed", "Не удалось выполнить действие", "Couldn't do that"],
    ["common:search.offline", "поиск по новостям, событиям и чатам не выполнялся", ""],
    ["settings:dnd.snackbar.enabled", "Тихие часы включены", "Quiet hours are on"],
    ["news:form.validation.titleMaxLength", "", "at most 512"],
    ["profile:labels.course", "Курс", "Year of study"],
    ["dashboard:greeting.special.newYearEve", "", "Happy New Year's Eve"],
    ["activity:motivation.streakDays", "", "-day streak"],
    ["notifications:messages.enableInSettings", "", "push notifications"],
  ])("words %s for both languages", async (key, russian, english) => {
    const options = { count: 3, day: "", email: "a@b.ru" }
    expect(i18n.t(key, options)).not.toBe(key)
    expect(i18n.t(key, options)).toContain(russian)
    await i18n.changeLanguage("en")
    expect(i18n.t(key, options)).toContain(english)
  })

  it("counts one notified user in the singular", async () => {
    await i18n.changeLanguage("en")
    expect(i18n.t("admin:notifications.release.caughtUp", { version: "1.1", count: 1 })).toBe(
      "Version 1.1 was already announced; 1 user who missed it was notified."
    )
  })

  it.each([
    [1, "1 занятие"],
    [2, "2 занятия"],
    [5, "5 занятий"],
    [21, "21 занятие"],
  ])("counts %s classes with the schedule's word", (count, expected) => {
    expect(i18n.t("admin:teacherLinks.lessons", { count })).toBe(expected)
  })

  it("calls a class by one name when the day is over", () => {
    expect(i18n.t("schedule:dayComplete")).toContain("Все занятия завершены")
  })
})
