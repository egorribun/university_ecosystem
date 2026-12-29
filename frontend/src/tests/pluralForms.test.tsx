// Verifies Russian and English plural forms and grammatical case against real locale catalogues.
import type { ReactNode } from "react"
import type * as CampusTimezoneContextModule from "@/contexts/CampusTimezoneContext"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, renderHook, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { HttpResponse, http } from "msw"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("react-map-gl/maplibre", async () =>
  (await import("@/tests/helpers/mapGlMock")).mapGlMock()
)

vi.mock("@/utils/buildingHours", () => ({
  isOpenNow: () => true,
}))

vi.mock("@/contexts/CampusTimezoneContext", async (importOriginal) => {
  const actual = await importOriginal<typeof CampusTimezoneContextModule>()
  return {
    ...actual,
    useCampusTimezone: () => "UTC",
  }
})

import { BuildingMarker } from "@/components/map/BuildingMarker"
import { FlipCountdown } from "@/components/schedule/FlipCountdown"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import type { CampusBuilding } from "@/data/campusBuildings"
import { ParticipationCard } from "@/features/activity/components/ParticipationCard"
import type { ParticipationStats } from "@/features/activity/types"
import { ReleaseAnnouncementCard } from "@/features/admin/components/ReleaseAnnouncementCard"
import { useScheduleTime } from "@/hooks/useScheduleTime"
import { createI18nInstance } from "@/i18n/config"
import { mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"
import { server } from "@/tests/mocks/server"

function makeBuilding(name: string, floorCount: number, roomCount: number): CampusBuilding {
  return {
    letter: "ГУК",
    structureId: "стр. 8",
    name,
    description: "",
    address: "",
    hours: { weekday: "08:00–22:00", saturday: "09:00–20:00", sunday: "Закрыто" },
    amenities: [],
    tags: ["study"],
    colorVar: "var(--color-blue-500)",
    colorHex: "#3b82f6",
    floorCount,
    floors: [
      {
        floor: 1,
        rooms: Array.from({ length: roomCount }, (_, idx) => ({
          id: `R-${idx + 1}`,
          number: String(idx + 1),
          type: "lecture",
        })),
      },
    ],
    geoCoords: [55.71, 37.81],
  }
}

describe("plural forms across localized strings", () => {
  describe("useScheduleTime remaining minutes in Russian", () => {
    const now = new Date("2026-04-27T09:00:00.000Z")

    it.each([
      { endTime: "09:01", expected: "Текущее занятие закончится через 1 минуту" },
      { endTime: "09:21", expected: "Текущее занятие закончится через 21 минуту" },
      { endTime: "09:02", expected: "Текущее занятие закончится через 2 минуты" },
      { endTime: "09:05", expected: "Текущее занятие закончится через 5 минут" },
    ])("formats lesson ending at $endTime as accusative minutes", ({ endTime, expected }) => {
      const i18n = createI18nInstance("ru")
      const lesson: Lesson = {
        id: "lesson-1",
        weekday: "mon",
        parity: "both",
        start_time: "09:00",
        end_time: endTime,
      }
      const wrapper = ({ children }: { children: ReactNode }) => (
        <I18nextProvider i18n={i18n}>
          <CampusTimezoneProvider timeZone="UTC">{children}</CampusTimezoneProvider>
        </I18nextProvider>
      )

      const { result } = renderHook(() => useScheduleTime([lesson], true, now), { wrapper })

      expect(result.current.timeLeftText).toBe(expected)
    })
  })

  describe("BuildingMarker accessible labels", () => {
    it.each<{
      lang: "ru" | "en"
      name: string
      floors: number
      rooms: number
      isSelected: boolean
      expected: string
    }>([
      {
        lang: "ru",
        name: "Корпус",
        floors: 1,
        rooms: 1,
        isSelected: false,
        expected: "Корпус. 1 этаж, 1 аудитория.",
      },
      {
        lang: "ru",
        name: "Корпус",
        floors: 2,
        rooms: 2,
        isSelected: false,
        expected: "Корпус. 2 этажа, 2 аудитории.",
      },
      {
        lang: "ru",
        name: "Корпус",
        floors: 5,
        rooms: 5,
        isSelected: false,
        expected: "Корпус. 5 этажей, 5 аудиторий.",
      },
      {
        lang: "ru",
        name: "Корпус",
        floors: 2,
        rooms: 2,
        isSelected: true,
        expected: "Выбрано здание: Корпус. 2 этажа, 2 аудитории.",
      },
      {
        lang: "en",
        name: "Building",
        floors: 1,
        rooms: 1,
        isSelected: false,
        expected: "Building. 1 floor, 1 room.",
      },
      {
        lang: "en",
        name: "Building",
        floors: 2,
        rooms: 2,
        isSelected: false,
        expected: "Building. 2 floors, 2 rooms.",
      },
      {
        lang: "en",
        name: "Building",
        floors: 5,
        rooms: 5,
        isSelected: false,
        expected: "Building. 5 floors, 5 rooms.",
      },
      {
        lang: "en",
        name: "Building",
        floors: 1,
        rooms: 1,
        isSelected: true,
        expected: "Building selected. 1 floor, 1 room.",
      },
    ])(
      "labels $lang marker (floors=$floors, rooms=$rooms, selected=$isSelected)",
      ({ lang, name, floors, rooms, isSelected, expected }) => {
        const i18n = createI18nInstance(lang)
        const building = makeBuilding(name, floors, rooms)

        render(
          <I18nextProvider i18n={i18n}>
            <BuildingMarker
              building={building}
              isSelected={isSelected}
              isHighlighted={false}
              onClick={vi.fn()}
            />
          </I18nextProvider>
        )

        expect(screen.getByRole("button")).toHaveAccessibleName(expected)
      }
    )
  })

  describe("FlipCountdown accessible timer label", () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    const targetMinutes = 542

    it.each<{
      lang: "ru" | "en"
      nowIso: string
      expected: string
    }>([
      {
        lang: "ru",
        nowIso: "2026-04-27T09:00:59.000Z",
        expected: "1 минута 1 секунда до начала",
      },
      {
        lang: "ru",
        nowIso: "2026-04-27T08:59:58.000Z",
        expected: "2 минуты 2 секунды до начала",
      },
      {
        lang: "ru",
        nowIso: "2026-04-27T08:56:55.000Z",
        expected: "5 минут 5 секунд до начала",
      },
      {
        lang: "en",
        nowIso: "2026-04-27T09:00:59.000Z",
        expected: "1 minute 1 second remaining",
      },
      {
        lang: "en",
        nowIso: "2026-04-27T08:59:58.000Z",
        expected: "2 minutes 2 seconds remaining",
      },
      {
        lang: "en",
        nowIso: "2026-04-27T08:56:55.000Z",
        expected: "5 minutes 5 seconds remaining",
      },
    ])("formats $lang countdown at $nowIso", ({ lang, nowIso, expected }) => {
      vi.setSystemTime(new Date(nowIso))
      const i18n = createI18nInstance(lang)

      render(
        <I18nextProvider i18n={i18n}>
          <CampusTimezoneProvider timeZone="UTC">
            <FlipCountdown targetMinutes={targetMinutes} />
          </CampusTimezoneProvider>
        </I18nextProvider>
      )

      expect(screen.getByRole("timer")).toHaveAccessibleName(expected)
    })
  })

  describe("ParticipationCard ring accessible label", () => {
    let matchMediaSpy: ReturnType<typeof mockReducedMotionMatchMedia> | undefined

    beforeEach(() => {
      matchMediaSpy = mockReducedMotionMatchMedia()
    })

    afterEach(() => {
      matchMediaSpy?.mockRestore()
      matchMediaSpy = undefined
    })

    it.each<{
      lang: "ru" | "en"
      count: number
      expected: string
    }>([
      { lang: "ru", count: 1, expected: "Счётчик участия: 1 событие" },
      { lang: "ru", count: 2, expected: "Счётчик участия: 2 события" },
      { lang: "ru", count: 5, expected: "Счётчик участия: 5 событий" },
      { lang: "en", count: 1, expected: "Participation count showing 1 event" },
      { lang: "en", count: 2, expected: "Participation count showing 2 events" },
      { lang: "en", count: 5, expected: "Participation count showing 5 events" },
    ])("labels $lang participation ring for count $count", ({ lang, count, expected }) => {
      const i18n = createI18nInstance(lang)
      const participation: ParticipationStats = {
        events: count,
        goal: 10,
        trend: 0,
        recent: [],
      }

      render(
        <I18nextProvider i18n={i18n}>
          <ParticipationCard
            participation={participation}
            hasInitiallyLoaded
            separator=" · "
            ringSize={80}
          />
        </I18nextProvider>
      )

      const groupName = lang === "ru" ? "Статистика участия" : "Participation statistics"
      const group = screen.getByRole("group", { name: groupName })
      const ring = within(group).getByRole("img")
      expect(ring).toHaveAccessibleName(expected)
    })
  })

  describe("ReleaseAnnouncementCard sent status message", () => {
    it.each<{
      lang: "ru" | "en"
      count: number
      expected: string
    }>([
      { lang: "ru", count: 1, expected: "Версия 1.4.0 объявлена 1 пользователю." },
      { lang: "ru", count: 2, expected: "Версия 1.4.0 объявлена 2 пользователям." },
      { lang: "ru", count: 5, expected: "Версия 1.4.0 объявлена 5 пользователям." },
      { lang: "en", count: 1, expected: "Version 1.4.0 announced to 1 user." },
      { lang: "en", count: 2, expected: "Version 1.4.0 announced to 2 users." },
      { lang: "en", count: 5, expected: "Version 1.4.0 announced to 5 users." },
    ])("reports $lang sent outcome for $count recipients", async ({ lang, count, expected }) => {
      server.use(
        http.post("*/api/v1/push/admin/releases", () =>
          HttpResponse.json({ version: "1.4.0", created: count, already_announced: false })
        )
      )
      const i18n = createI18nInstance(lang)
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      })
      const user = userEvent.setup()

      render(
        <QueryClientProvider client={client}>
          <I18nextProvider i18n={i18n}>
            <ReleaseAnnouncementCard />
          </I18nextProvider>
        </QueryClientProvider>
      )

      const versionLabel = lang === "ru" ? "Версия" : "Version"
      const submitLabel = lang === "ru" ? "Объявить релиз" : "Announce release"
      await user.type(screen.getByLabelText(versionLabel), "1.4.0")
      await user.click(screen.getByRole("button", { name: submitLabel }))

      const outcome = await screen.findByRole("status")
      expect(outcome).toHaveTextContent(expected)
    })
  })

  describe("admin audit pagination total", () => {
    it.each<{
      lang: "ru" | "en"
      count: number
      expected: string
    }>([
      { lang: "ru", count: 1, expected: "Всего: 1 запись" },
      { lang: "ru", count: 2, expected: "Всего: 2 записи" },
      { lang: "ru", count: 5, expected: "Всего: 5 записей" },
      { lang: "en", count: 1, expected: "Total: 1 log" },
      { lang: "en", count: 2, expected: "Total: 2 logs" },
      { lang: "en", count: 5, expected: "Total: 5 logs" },
    ])("formats $lang total for count $count", ({ lang, count, expected }) => {
      const i18n = createI18nInstance(lang)

      expect(i18n.t("admin:audit.pagination.total", { count })).toBe(expected)
    })
  })
})
