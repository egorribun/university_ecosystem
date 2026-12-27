import { describe, expect, it } from "vitest"

import enSettings from "@/i18n/locales/en/settings.json"
import ruSettings from "@/i18n/locales/ru/settings.json"

import { createLazyI18n } from "./helpers/lazyI18n"

const i18n = (language: string) =>
  createLazyI18n(
    { en: { settings: enSettings }, ru: { settings: ruSettings } },
    { language, ns: ["settings"] }
  )

describe("the number of other sessions that were signed out", () => {
  // The two messages as the session and password hooks build them.
  const messages = (language: string, count: number) => {
    const { t } = i18n(language)
    const values = { count, sessions: t("settings:counts.otherSessions", { count }) }
    return [
      t("settings:sessions.snackbar.revokedAll", values),
      t("settings:security.password.updated", values),
    ]
  }

  it.each([
    [1, "Signed out 1 other session"],
    [2, "Signed out 2 other sessions"],
    [5, "Signed out 5 other sessions"],
    [0, "Signed out 0 other sessions"],
  ])("reads correctly in English for %i", (count, sentence) => {
    expect(messages("en", count)).toEqual([sentence, `Password updated. ${sentence}.`])
  })

  it.each([
    [1, "Завершено: 1 другая сессия"],
    [2, "Завершено: 2 другие сессии"],
    [5, "Завершено: 5 других сессий"],
    [21, "Завершено: 21 другая сессия"],
  ])("reads correctly in Russian for %i", (count, sentence) => {
    expect(messages("ru", count)).toEqual([sentence, `Пароль обновлён. ${sentence}.`])
  })
})
