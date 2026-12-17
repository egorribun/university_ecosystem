// Behavioral tests for useScheduleConfig i18n loading, weekday/lesson normalization, and memo updates.
import { act, renderHook, waitFor } from "@testing-library/react"
import type { i18n as I18nInstance } from "i18next"
import { createElement, type PropsWithChildren, type ReactElement } from "react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"

import { defaultLessonTypeColor, type Lesson } from "@/components/schedule/scheduleUtils"
import { createLazyI18n, createTestI18n } from "@/tests/__tests__/lazyI18nTestHelper"
import { useScheduleConfig } from "../useScheduleConfig"

function makeI18n(
  resourcesByLng: Record<string, Record<string, unknown>>,
  initialLng = "alpha"
): I18nInstance {
  const resources: Record<string, { schedule: Record<string, unknown> }> = {}
  for (const [lng, schedule] of Object.entries(resourcesByLng)) {
    resources[lng] = { schedule }
  }
  return createTestI18n(resources, {
    lng: initialLng,
    fallbackLng: initialLng,
    ns: ["schedule"],
    defaultNS: "schedule",
  })
}

function wrapI18n(inst: I18nInstance) {
  function Wrapper({ children }: PropsWithChildren): ReactElement {
    return createElement(I18nextProvider, { i18n: inst }, children)
  }
  return Wrapper
}

describe("useScheduleConfig — namespace loading and edge-case parsing", () => {
  it("loads the schedule namespace lazily when it is not preloaded", async () => {
    const requestedNamespaces: string[] = []
    const lazySchedule = {
      weekdays: {
        order: ["custom"],
        items: {
          custom: { backend: ["CustomDay"], long: "Custom Weekday", short: "Cus" },
        },
      },
      lessonTypes: {
        order: ["workshop"],
        items: {
          workshop: { backend: ["ws_code"], label: "Workshop", color: "var(--ws)" },
        },
      },
    }

    const inst = await createLazyI18n(
      { schedule: lazySchedule },
      {
        onLoadNamespace: (_language, namespace) => {
          requestedNamespaces.push(namespace)
        },
      }
    )

    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrapI18n(inst) })

    await waitFor(() => {
      expect(result.current.weekdayConfigs).toEqual([
        { id: "custom", backend: ["CustomDay"], long: "Custom Weekday", short: "Cus" },
      ])
    })
    expect(result.current.lessonTypeConfigs).toEqual([
      { id: "workshop", backend: ["ws_code"], label: "Workshop", color: "var(--ws)" },
    ])
    expect(requestedNamespaces).toContain("schedule")
  })

  it("falls back when single-string backend values are empty", () => {
    const inst = makeI18n({
      alpha: {
        weekdays: {
          order: ["mon", "customDay"],
          items: {
            mon: { backend: "", long: "Monday Label", short: "Mon" },
            customDay: { backend: "", long: "Custom Label", short: "Cus" },
          },
        },
        lessonTypes: {
          order: ["workshop"],
          items: {
            workshop: { backend: "", label: "Workshop", color: "var(--ws)" },
          },
        },
      },
    })

    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrapI18n(inst) })

    expect(result.current.weekdayConfigs).toEqual([
      { id: "mon", backend: ["Monday"], long: "Monday Label", short: "Mon" },
      { id: "customDay", backend: ["customDay"], long: "Custom Label", short: "Cus" },
    ])
    expect(result.current.lessonTypeConfigs).toEqual([
      { id: "workshop", backend: ["workshop"], label: "Workshop", color: "var(--ws)" },
    ])
  })

  it("filters non-string backend entries even when they expose a positive length", () => {
    const inst = makeI18n({
      alpha: {
        weekdays: {
          order: ["d1"],
          items: {
            d1: { backend: [["nested"], { length: 2 }, "ValidDay"], long: "Day", short: "D" },
          },
        },
        lessonTypes: {
          order: ["t1"],
          items: {
            t1: {
              backend: [["nested"], { length: 2 }, "valid_type"],
              label: "Type One",
              color: "var(--t1)",
            },
          },
        },
      },
    })

    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrapI18n(inst) })

    expect(result.current.weekdayConfigs[0]?.backend).toEqual(["ValidDay"])
    expect(result.current.lessonTypeConfigs[0]?.backend).toEqual(["valid_type"])
  })

  it("ignores non-plain-object entry values even when they carry matching properties", () => {
    const fnWeekday = Object.assign(() => undefined, {
      backend: ["FnBack"],
      long: "FnLong",
      short: "FnS",
    })
    const arrWeekday = Object.assign(["ignored"], {
      backend: ["ArrBack"],
      long: "ArrLong",
      short: "Arr",
    })
    const fnType = Object.assign(() => undefined, {
      backend: ["FnType"],
      label: "FnLabel",
      color: "var(--fn)",
    })
    const arrType = Object.assign(["ignored"], {
      backend: ["ArrType"],
      label: "ArrLabel",
      color: "var(--arr)",
    })

    const inst = makeI18n({
      alpha: {
        weekdays: {
          order: ["fnDay", "arrDay"],
          items: {
            fnDay: fnWeekday,
            arrDay: arrWeekday,
          },
        },
        lessonTypes: {
          order: ["fnType", "arrType"],
          items: {
            fnType,
            arrType,
          },
        },
      },
    })

    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrapI18n(inst) })

    expect(result.current.weekdayConfigs).toEqual([
      { id: "fnDay", backend: ["fnDay"], long: "fnDay", short: "fnD" },
      { id: "arrDay", backend: ["arrDay"], long: "arrDay", short: "arr" },
    ])
    expect(result.current.lessonTypeConfigs).toEqual([
      { id: "fnType", backend: ["fnType"], label: "fnType", color: defaultLessonTypeColor },
      { id: "arrType", backend: ["arrType"], label: "arrType", color: defaultLessonTypeColor },
    ])
  })

  it("indexes lessonTypeLabels by canonical id even when backend uses a different code", () => {
    const inst = makeI18n({
      alpha: {
        weekdays: {
          order: ["d1"],
          items: { d1: { backend: ["DayOne"], long: "Day One", short: "D1" } },
        },
        lessonTypes: {
          order: ["lec"],
          items: {
            lec: { backend: ["lecture_code"], label: "Lecture Display", color: "var(--lec)" },
          },
        },
      },
    })

    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrapI18n(inst) })

    expect(result.current.lessonTypeLabels.get("lec")).toBe("Lecture Display")
    expect(result.current.lessonTypeLabels.get("lecture_code")).toBe("Lecture Display")
  })
})

describe("useScheduleConfig — dynamic language updates", () => {
  it("recomputes all weekday and lesson-type lookups when the active language changes", async () => {
    const inst = makeI18n(
      {
        alpha: {
          weekdays: {
            order: ["dayA"],
            items: {
              dayA: { backend: ["DayAlpha", "AliasAlpha"], long: "LongAlpha", short: "ShA" },
            },
          },
          lessonTypes: {
            order: ["typeA"],
            items: {
              typeA: { backend: ["BackAlpha"], label: "LabelAlpha", color: "var(--alpha)" },
            },
          },
        },
        beta: {
          weekdays: {
            order: ["dayB"],
            items: {
              dayB: { backend: ["DayBeta", "AliasBeta"], long: "LongBeta", short: "ShB" },
            },
          },
          lessonTypes: {
            order: ["typeB"],
            items: {
              typeB: { backend: ["BackBeta"], label: "LabelBeta", color: "var(--beta)" },
            },
          },
        },
      },
      "alpha"
    )

    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrapI18n(inst) })

    expect(result.current.weekdayBackend).toEqual(["DayAlpha"])
    expect(result.current.weekdayLabels).toEqual(["LongAlpha"])
    expect(result.current.weekdayShort).toEqual(["ShA"])
    expect(result.current.getDayLabel("AliasAlpha")).toBe("LongAlpha")
    expect(result.current.lessonTypeOptions).toEqual([{ value: "typeA", label: "LabelAlpha" }])
    expect(result.current.getLessonTypeColor("typeA")).toBe("var(--alpha)")
    expect(result.current.getLessonTypeColor("BackAlpha")).toBe("var(--alpha)")
    expect(result.current.toBackendLessonType("typeA")).toBe("BackAlpha")

    await act(async () => {
      await inst.changeLanguage("beta")
    })

    expect(result.current.weekdayConfigs).toEqual([
      { id: "dayB", backend: ["DayBeta", "AliasBeta"], long: "LongBeta", short: "ShB" },
    ])
    expect(result.current.weekdayBackend).toEqual(["DayBeta"])
    expect(result.current.weekdayLabels).toEqual(["LongBeta"])
    expect(result.current.weekdayShort).toEqual(["ShB"])
    expect(result.current.getDayLabel("dayB")).toBe("LongBeta")
    expect(result.current.getDayLabel("AliasBeta")).toBe("LongBeta")

    const lessonToNormalize: Lesson = {
      id: "l-beta",
      weekday: "AliasBeta",
      parity: "both",
      start_time: "09:00",
      end_time: "10:00",
    }
    const normalized = result.current.normalizeLessons([lessonToNormalize])
    expect(normalized[0]?.weekday).toBe("DayBeta")

    expect(result.current.lessonTypeConfigs).toEqual([
      { id: "typeB", backend: ["BackBeta"], label: "LabelBeta", color: "var(--beta)" },
    ])
    expect(result.current.lessonTypeLabels.get("typeB")).toBe("LabelBeta")
    expect(result.current.lessonTypeLabels.get("BackBeta")).toBe("LabelBeta")
    expect(result.current.lessonTypeOptions).toEqual([{ value: "typeB", label: "LabelBeta" }])
    expect(result.current.defaultLessonType).toBe("typeB")
    expect(result.current.getLessonTypeColor("typeB")).toBe("var(--beta)")
    expect(result.current.getLessonTypeColor("BackBeta")).toBe("var(--beta)")
    expect(result.current.toBackendLessonType("typeB")).toBe("BackBeta")
  })
})
