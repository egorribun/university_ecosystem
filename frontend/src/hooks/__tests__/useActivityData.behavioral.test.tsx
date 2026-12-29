// Behavioral tests for useActivityData i18n, timezone formatting, and period queries.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import { createInstance, type i18n as I18nInstance } from "i18next"
import type { PropsWithChildren } from "react"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { activityQueryKey, type ActivitySummaryEnvelope } from "@/api/hooks/activity"
import { createI18nInstance, namespaces, resources } from "@/i18n/config"
import {
  defaultNS,
  fallbackLng,
  localeMeta,
  supportedLngs,
  type SupportedLanguage,
} from "@/i18n/metadata"

const mocks = vi.hoisted(() => ({
  language: "en" as SupportedLanguage,
  params: { p: "90d" as string | undefined },
  setParam: vi.fn(),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: mocks.language }),
  getLocaleForLanguage: (language: SupportedLanguage) =>
    localeMeta[language]?.formatterLocale ?? "en-US",
}))

vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: mocks.params, setParam: mocks.setParam }),
}))

import useActivityData from "../useActivityData"

const emptySummary = (): ActivitySummaryEnvelope => ({
  attendance: {
    percent: 0,
    present: 0,
    total: 0,
    trend: 0,
    period_key: "90d",
    daily: [],
    recent: [],
  },
  grades: { average: 0, scale: "5", trend: 0, recent: [] },
  participation: { events: 0, hours: 0, groups: 0, trend: 0, recent: [] },
})

const createFallbackModeI18n = (language: SupportedLanguage): I18nInstance => {
  const instance = createInstance()
  void instance.init({
    defaultNS,
    fallbackLng,
    supportedLngs,
    ns: namespaces,
    resources,
    lng: language,
    load: "currentOnly",
    nonExplicitSupportedLngs: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: false, nsMode: "fallback" },
    returnNull: false,
    saveMissing: false,
    cleanCode: true,
    partialBundledLanguages: false,
    pluralSeparator: "_",
    keySeparator: ".",
    initAsync: false,
  })
  return instance
}

type ActivityHook = ReturnType<typeof useActivityData>

async function withActivityHook(
  options: {
    i18nInstance?: I18nInstance
    seed?: (client: QueryClient) => void
  },
  check: (
    hook: { result: { current: ActivityHook }; rerender: () => void },
    client: QueryClient
  ) => void | Promise<void>
) {
  const client = new QueryClient()
  const instance = options.i18nInstance ?? createI18nInstance(mocks.language)
  const Wrapper = ({ children }: PropsWithChildren) => (
    <I18nextProvider i18n={instance}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </I18nextProvider>
  )
  let unmount: (() => void) | undefined
  try {
    options.seed?.(client)
    const view = renderHook(() => useActivityData(), { wrapper: Wrapper })
    unmount = view.unmount
    await check({ result: view.result, rerender: view.rerender }, client)
  } finally {
    try {
      unmount?.()
    } finally {
      try {
        await client.cancelQueries()
      } finally {
        client.clear()
      }
    }
  }
}

describe("useActivityData behavioral contracts", () => {
  beforeEach(() => {
    mocks.language = "en"
    mocks.params = { p: "90d" }
    mocks.setParam = vi.fn()
  })

  it("exposes translated period options, separator, and activity/common namespaces", async () => {
    const instance = createFallbackModeI18n("en")

    await withActivityHook(
      {
        i18nInstance: instance,
        seed: (client) => {
          client.setQueryData(activityQueryKey({ period: "90d", language: "en" }), emptySummary())
        },
      },
      ({ result }) => {
        expect(result.current.periodOptions).toEqual([
          { value: "30d", label: "30 days" },
          { value: "90d", label: "90 days" },
          { value: "180d", label: "180 days" },
        ])
        expect(result.current.separator).toBe(" \u2022 ")
        expect(result.current.t("title")).toBe("Activity")
        expect(result.current.t("buttons.save")).toBe("Save")
      }
    )
  })

  it("updates labels, options, date formatting, and status labels after language switch", async () => {
    mocks.language = "ru"
    const instance = createI18nInstance("ru")
    const sharedSummary = emptySummary()

    await withActivityHook(
      {
        i18nInstance: instance,
        seed: (client) => {
          client.setQueryData(activityQueryKey({ period: "90d", language: "ru" }), sharedSummary)
          client.setQueryData(activityQueryKey({ period: "90d", language: "en" }), sharedSummary)
        },
      },
      async ({ result }) => {
        const initialPeriodLabel = result.current.attendance?.periodLabel
        const initialDate = result.current.formatDate("2026-04-20")
        const initialStatus = result.current.attendanceStatusLabel("present")

        await act(async () => {
          mocks.language = "en"
          await instance.changeLanguage("en")
        })

        expect(result.current.attendance?.periodLabel).toBe("over the last 90 days")
        expect(result.current.attendance?.periodLabel).not.toBe(initialPeriodLabel)
        expect(result.current.periodOptions).toEqual([
          { value: "30d", label: "30 days" },
          { value: "90d", label: "90 days" },
          { value: "180d", label: "180 days" },
        ])
        expect(result.current.formatDate("2026-04-20")).toBe("April 20, 2026")
        expect(result.current.formatDate("2026-04-20")).not.toBe(initialDate)
        expect(result.current.attendanceStatusLabel("present")).toBe("registered")
        expect(result.current.attendanceStatusLabel("present")).not.toBe(initialStatus)
      }
    )
  })

  it("rebinds setPeriod when useURLState returns an updated setter", async () => {
    const firstSetParam = vi.fn()
    const secondSetParam = vi.fn()
    mocks.setParam = firstSetParam

    await withActivityHook(
      {
        seed: (client) => {
          client.setQueryData(activityQueryKey({ period: "90d", language: "en" }), emptySummary())
        },
      },
      ({ result, rerender }) => {
        mocks.setParam = secondSetParam
        rerender()

        act(() => {
          result.current.setPeriod("30d")
        })

        expect(secondSetParam).toHaveBeenCalledWith("p", "30d")
        expect(firstSetParam).not.toHaveBeenCalled()
      }
    )
  })

  it("forces UTC only for exact YYYY-MM-DD keys and preserves browser timezone for timestamps", async () => {
    const original = Date.prototype.toLocaleDateString
    type DateFormatArgs = Parameters<Date["toLocaleDateString"]>
    function browserFormat(this: Date, ...[locales, options]: DateFormatArgs) {
      return original.call(this, locales, {
        ...options,
        timeZone: options?.timeZone ?? "America/Los_Angeles",
      })
    }
    const spy = vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(browserFormat)
    try {
      await withActivityHook(
        {
          seed: (client) => {
            client.setQueryData(activityQueryKey({ period: "90d", language: "en" }), emptySummary())
          },
        },
        ({ result }) => {
          expect(result.current.formatDate("2026-04-20")).toBe("April 20, 2026")
          expect(result.current.formatDate("2026-04-20T01:00:00Z")).toBe("April 19, 2026")
          expect(result.current.formatDate("01:00:00Z 2026-04-20")).toBe("April 19, 2026")
        }
      )
    } finally {
      spy.mockRestore()
    }
  })

  it.each<{ label: string; summary: ActivitySummaryEnvelope }>([
    {
      label: "attendance present count alone",
      summary: {
        attendance: {
          percent: 0,
          present: 1,
          total: 0,
          trend: 0,
          period_key: "90d",
          recent: [],
        },
        grades: null,
        participation: null,
      },
    },
    {
      label: "attendance total count alone",
      summary: {
        attendance: {
          percent: 0,
          present: 0,
          total: 1,
          trend: 0,
          period_key: "90d",
          recent: [],
        },
        grades: null,
        participation: null,
      },
    },
    {
      label: "attendance recent item alone",
      summary: {
        attendance: {
          percent: 0,
          present: 0,
          total: 0,
          trend: 0,
          period_key: "90d",
          recent: [{ date: "2026-04-20T10:00:00Z", status: "present" }],
        },
        grades: null,
        participation: null,
      },
    },
    {
      label: "participation events count alone",
      summary: {
        attendance: null,
        grades: null,
        participation: { events: 1, hours: 0, groups: 0, trend: 0, recent: [] },
      },
    },
    {
      label: "participation hours alone",
      summary: {
        attendance: null,
        grades: null,
        participation: { events: 0, hours: 1, groups: 0, trend: 0, recent: [] },
      },
    },
    {
      label: "participation groups alone",
      summary: {
        attendance: null,
        grades: null,
        participation: { events: 0, hours: 0, groups: 1, trend: 0, recent: [] },
      },
    },
    {
      label: "participation recent item alone",
      summary: {
        attendance: null,
        grades: null,
        participation: {
          events: 0,
          hours: 0,
          groups: 0,
          trend: 0,
          recent: [{ date: "2026-04-20T10:00:00Z", title: "Workshop" }],
        },
      },
    },
  ])("marks hasAnyData true when only $label is non-empty", async ({ summary }) => {
    await withActivityHook(
      {
        seed: (client) => {
          client.setQueryData(activityQueryKey({ period: "90d", language: "en" }), summary)
        },
      },
      ({ result }) => {
        expect(result.current.hasAnyData).toBe(true)
      }
    )
  })

  it("derives heatmapCoveredFrom from the oldest entry when recent items are sorted oldest-first", async () => {
    const oldestFirstAttendance = Array.from({ length: 5 }, (_, index) => ({
      date: `2026-04-${String(10 + index).padStart(2, "0")}T10:00:00Z`,
      status: "present",
    }))

    await withActivityHook(
      {
        seed: (client) => {
          client.setQueryData<ActivitySummaryEnvelope>(
            activityQueryKey({ period: "90d", language: "en" }),
            {
              attendance: {
                percent: 100,
                present: 5,
                total: 5,
                trend: 0,
                period_key: "90d",
                recent: oldestFirstAttendance,
              },
              grades: { average: 0, scale: "5", trend: 0, recent: [] },
              participation: { events: 0, hours: 0, groups: 0, trend: 0, recent: [] },
            }
          )
        },
      },
      ({ result }) => {
        expect(result.current.heatmapCoveredFrom).toBe("2026-04-11")
      }
    )
  })

  it("ignores uncapped earlier sections when a later section is capped", async () => {
    const cappedGrades = Array.from({ length: 5 }, (_, index) => ({
      date: `2026-04-${String(20 - index).padStart(2, "0")}T10:00:00Z`,
      course: "Math",
      score: 5,
    }))

    await withActivityHook(
      {
        seed: (client) => {
          client.setQueryData<ActivitySummaryEnvelope>(
            activityQueryKey({ period: "90d", language: "en" }),
            {
              attendance: {
                percent: 0,
                present: 0,
                total: 0,
                trend: 0,
                period_key: "90d",
                recent: [],
              },
              grades: { average: 5, scale: "5", trend: 0, recent: cappedGrades },
              participation: { events: 0, hours: 0, groups: 0, trend: 0, recent: [] },
            }
          )
        },
      },
      ({ result }) => {
        expect(result.current.heatmapCoveredFrom).toBe("2026-04-17")
      }
    )
  })

  it("keeps the latest coverage boundary when an earlier section is newer than a later section", async () => {
    const cappedAttendance = Array.from({ length: 5 }, (_, index) => ({
      date: `2026-04-${String(24 - index).padStart(2, "0")}T10:00:00Z`,
      status: "present",
    }))
    const cappedParticipation = Array.from({ length: 5 }, (_, index) => ({
      date: `2026-04-${String(14 - index).padStart(2, "0")}T10:00:00Z`,
      title: "Workshop",
    }))

    await withActivityHook(
      {
        seed: (client) => {
          client.setQueryData<ActivitySummaryEnvelope>(
            activityQueryKey({ period: "90d", language: "en" }),
            {
              attendance: {
                percent: 100,
                present: 5,
                total: 5,
                trend: 0,
                period_key: "90d",
                recent: cappedAttendance,
              },
              grades: { average: 0, scale: "5", trend: 0, recent: [] },
              participation: {
                events: 5,
                hours: 10,
                groups: 1,
                trend: 0,
                recent: cappedParticipation,
              },
            }
          )
        },
      },
      ({ result }) => {
        // Attendance oldest is April 20 (-> covered from April 21); participation oldest is April 10 (-> April 11).
        expect(result.current.heatmapCoveredFrom).toBe("2026-04-21")
      }
    )
  })

  it("recomputes heatmapCoveredFrom when cached recent lists update after initial render", async () => {
    const key = activityQueryKey({ period: "90d", language: "en" })
    const cappedAttendance = Array.from({ length: 5 }, (_, index) => ({
      date: `2026-04-${String(20 - index).padStart(2, "0")}T10:00:00Z`,
      status: "present",
    }))

    await withActivityHook(
      {
        seed: (client) => {
          client.setQueryData<ActivitySummaryEnvelope>(key, emptySummary())
        },
      },
      async ({ result }, client) => {
        expect(result.current.heatmapCoveredFrom).toBeNull()

        act(() => {
          client.setQueryData<ActivitySummaryEnvelope>(key, {
            ...emptySummary(),
            attendance: {
              percent: 100,
              present: 5,
              total: 5,
              trend: 0,
              period_key: "90d",
              recent: cappedAttendance,
            },
          })
        })

        await waitFor(() => {
          expect(result.current.heatmapCoveredFrom).toBe("2026-04-17")
        })
      }
    )
  })

  it.each<{ label: string; summary: ActivitySummaryEnvelope }>([
    {
      label: "attendance",
      summary: { ...emptySummary(), attendance: null },
    },
    {
      label: "grades",
      summary: { ...emptySummary(), grades: null },
    },
    {
      label: "participation",
      summary: { ...emptySummary(), participation: null },
    },
  ])(
    "marks earlier heatmap days unknown when the $label section is missing",
    async ({ summary }) => {
      await withActivityHook(
        {
          seed: (client) => {
            client.setQueryData<ActivitySummaryEnvelope>(
              activityQueryKey({ period: "90d", language: "en" }),
              summary
            )
          },
        },
        ({ result }) => {
          expect(result.current.heatmapCoveredFrom).toBe("9999-12-31")
        }
      )
    }
  )
})
