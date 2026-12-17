import { act, renderHook } from "@testing-library/react"
import { createInstance, type BackendModule } from "i18next"
import type { PropsWithChildren } from "react"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { describe, expect, it } from "vitest"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { useScheduleTime } from "@/hooks/useScheduleTime"
import enSchedule from "@/i18n/locales/en/schedule.json"
import ruSchedule from "@/i18n/locales/ru/schedule.json"

const sampleLesson: Lesson = {
  id: "lesson-1",
  subject: "Math",
  start_time: "09:00",
  end_time: "10:45",
  room: "101",
  teacher: "Teacher",
  lesson_type: "lecture",
  weekday: "monday",
  parity: "both",
}

function createOnDemandScheduleI18n() {
  const onDemandBackend: BackendModule = {
    type: "backend",
    init: () => undefined,
    read: (language, namespace, callback) => {
      if (namespace === "schedule") {
        callback(null, language === "ru" ? ruSchedule : enSchedule)
        return
      }
      callback(null, {})
    },
  }
  const instance = createInstance()
  void instance
    .use(onDemandBackend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: "en",
      supportedLngs: ["en", "ru"],
      defaultNS: "common",
      ns: ["common"],
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
  return instance
}

describe("useScheduleTime translation namespace and language reactivity", () => {
  it("loads the schedule namespace on demand and formats hours and minutes in the active language", async () => {
    const i18n = createOnDemandScheduleI18n()
    const wrapper = ({ children }: PropsWithChildren) => (
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="UTC">{children}</CampusTimezoneProvider>
      </I18nextProvider>
    )
    const now = new Date("2026-04-26T09:00:00.000Z")

    const { result } = renderHook(() => useScheduleTime([sampleLesson], true, now), { wrapper })

    expect(result.current.timeLeftText).toBe("Current lesson ends in 1 hour 45 minutes")
    expect(result.current.timeLeftShort).toBe("1h 45min")

    await act(async () => {
      await i18n.changeLanguage("ru")
    })

    expect(result.current.timeLeftText).toBe("Текущее занятие закончится через 1 час 45 минут")
    expect(result.current.timeLeftShort).toBe("1ч 45мин")
  })
})
