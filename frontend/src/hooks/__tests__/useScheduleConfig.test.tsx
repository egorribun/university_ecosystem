/**
 * Session 11 coverage: src/hooks/useScheduleConfig.ts
 *
 * i18n-only hook (no MSW, no QueryClient). Tests drive it with controlled
 * createInstance() i18n instances via <I18nextProvider> so the parsed weekday /
 * lessonType structure is deterministic (we assert against our own resource,
 * exercising identical code paths to the real bundle). Broken-resource variants
 * cover the asRecord guards + every toConfig fallback branch + the
 * minimalWeekdayFallback / minimalLessonTypeFallback empty-config branches.
 */
import { renderHook } from "@testing-library/react"
import { createInstance, type i18n as I18nType } from "i18next"
import type { PropsWithChildren, ReactElement } from "react"
import { createElement } from "react"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { describe, expect, it } from "vitest"

import {
  defaultLessonTypeColor,
  minimalLessonTypeFallback,
  minimalWeekdayFallback,
  resolveLessonTypeLabel,
} from "@/components/schedule/scheduleUtils"
import enSchedule from "@/i18n/locales/en/schedule.json"
import ruSchedule from "@/i18n/locales/ru/schedule.json"
import { useScheduleConfig } from "../useScheduleConfig"

function makeI18n(schedule: Record<string, unknown>): I18nType {
  const inst = createInstance()
  // Inline resources + no backend → init resolves synchronously.
  void inst.use(initReactI18next).init({
    lng: "en",
    fallbackLng: false, // missing keys return the key string (so asRecord -> {})
    ns: ["schedule"],
    defaultNS: "schedule",
    resources: { en: { schedule } },
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
    keySeparator: ".",
  })
  return inst
}

function wrap(inst: I18nType) {
  const Wrapper = ({ children }: PropsWithChildren): ReactElement =>
    createElement(I18nextProvider, { i18n: inst }, children)
  Wrapper.displayName = "TestI18nWrapper"
  return Wrapper
}

const VALID = {
  weekdays: {
    order: ["mon", "tue", "wed", "thu", "fri", "sat"],
    items: {
      mon: { backend: ["Monday", "Понедельник"], long: "Monday", short: "Mon" },
      tue: { backend: ["Tuesday"], long: "Tuesday", short: "Tue" },
      wed: { backend: ["Wednesday"], long: "Wednesday", short: "Wed" },
      thu: { backend: ["Thursday"], long: "Thursday", short: "Thu" },
      fri: { backend: ["Friday"], long: "Friday", short: "Fri" },
      sat: { backend: ["Saturday"], long: "Saturday", short: "Sat" },
    },
  },
  lessonTypes: {
    order: ["lecture", "practice", "lab", "project"],
    items: {
      lecture: { backend: ["lecture", "Лекция"], label: "Lecture", color: "var(--badge-lec)" },
      practice: { backend: ["practice"], label: "Practical", color: "var(--badge-prac)" },
      lab: { backend: ["lab"], label: "Lab", color: "var(--badge-lab)" },
      project: { backend: ["project"], label: "Project", color: "var(--badge-proj)" },
    },
  },
}

function renderValid() {
  return renderHook(() => useScheduleConfig(), { wrapper: wrap(makeI18n(VALID)) })
}

describe("useScheduleConfig — weekday config (valid resource)", () => {
  it("builds weekdayConfigs from order + items", () => {
    const { result } = renderValid()
    expect(result.current.weekdayConfigs.map((c) => c.id)).toEqual([
      "mon",
      "tue",
      "wed",
      "thu",
      "fri",
      "sat",
    ])
    expect(result.current.weekdayConfigs[0]).toEqual({
      id: "mon",
      backend: ["Monday", "Понедельник"],
      long: "Monday",
      short: "Mon",
    })
  })

  it("derives weekdayBackend / weekdayLabels / weekdayShort", () => {
    const { result } = renderValid()
    expect(result.current.weekdayBackend).toEqual([
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
    ])
    expect(result.current.weekdayLabels[0]).toBe("Monday")
    expect(result.current.weekdayShort[0]).toBe("Mon")
    expect(result.current.weekdayLabels).toHaveLength(6)
  })

  it("getDayLabel resolves id, backend alias, and falls back to the value", () => {
    const { result } = renderValid()
    expect(result.current.getDayLabel("mon")).toBe("Monday")
    expect(result.current.getDayLabel("Понедельник")).toBe("Monday") // backend alias
    expect(result.current.getDayLabel("nonexistent-xyz")).toBe("nonexistent-xyz")
  })

  it("normalizeLessons rewrites weekday to the canonical backend (changed path)", () => {
    const { result } = renderValid()
    const input = [
      { id: "l1", weekday: "mon", parity: "both", start_time: null, end_time: null } as never,
    ]
    const out = result.current.normalizeLessons(input)
    expect(out).not.toBe(input) // new array
    expect((out[0] as { weekday: string }).weekday).toBe("Monday")
  })

  it("normalizeLessons returns the same array when already canonical (unchanged)", () => {
    const { result } = renderValid()
    const input = [
      { id: "l1", weekday: "Monday", parity: "both", start_time: null, end_time: null } as never,
    ]
    expect(result.current.normalizeLessons(input)).toBe(input)
  })

  it("normalizeLessons leaves non-string weekday + null elements untouched", () => {
    const { result } = renderValid()
    const input = [
      { id: "l", weekday: 123, parity: "both", start_time: null, end_time: null } as never,
      null as never,
    ]
    expect(result.current.normalizeLessons(input)).toBe(input)
  })

  it("normalizeLessons returns same array for unknown weekday (no canonical)", () => {
    const { result } = renderValid()
    const input = [
      { id: "l", weekday: "zzz", parity: "both", start_time: null, end_time: null } as never,
    ]
    expect(result.current.normalizeLessons(input)).toBe(input)
  })
})

describe("useScheduleConfig — lesson type config (valid resource)", () => {
  it("builds lessonTypeConfigs + labels + options + default", () => {
    const { result } = renderValid()
    expect(result.current.lessonTypeConfigs.map((c) => c.id)).toEqual([
      "lecture",
      "practice",
      "lab",
      "project",
    ])
    expect(result.current.lessonTypeConfigs[0]!.color).toBe("var(--badge-lec)")
    expect(result.current.lessonTypeLabels.get("lecture")).toBe("Lecture")
    expect(result.current.lessonTypeLabels.get("Лекция")).toBe("Lecture") // backend alias
    expect(result.current.lessonTypeLabels.get("nope")).toBeUndefined()
    expect(result.current.lessonTypeOptions[0]).toEqual({ value: "lecture", label: "Lecture" })
    expect(result.current.defaultLessonType).toBe("lecture")
  })

  it("getLessonTypeColor: id hit, backend hit, null + unknown fall back", () => {
    const { result } = renderValid()
    expect(result.current.getLessonTypeColor("lecture")).toBe("var(--badge-lec)")
    expect(result.current.getLessonTypeColor("Лекция")).toBe("var(--badge-lec)")
    expect(result.current.getLessonTypeColor(null)).toBe(defaultLessonTypeColor)
    expect(result.current.getLessonTypeColor("unknown")).toBe(defaultLessonTypeColor)
  })

  it("toBackendLessonType: id -> backend[0], null -> '', unknown -> value", () => {
    const { result } = renderValid()
    expect(result.current.toBackendLessonType("lecture")).toBe("lecture")
    expect(result.current.toBackendLessonType(null)).toBe("")
    expect(result.current.toBackendLessonType("not-an-id")).toBe("not-an-id")
  })

  it("toLessonTypeId: canonical id, backend alias, unknown value, and empty values", () => {
    const { result } = renderValid()
    expect(result.current.toLessonTypeId("lecture")).toBe("lecture")
    expect(result.current.toLessonTypeId("Лекция")).toBe("lecture")
    expect(result.current.toLessonTypeId("custom")).toBe("custom")
    expect(result.current.toLessonTypeId("")).toBe("")
    expect(result.current.toLessonTypeId(null)).toBe("")
    expect(result.current.toLessonTypeId(undefined)).toBe("")
  })
})

describe("useScheduleConfig — shipped lesson types", () => {
  // The backend names six canonical lesson types (app/core/localization/
  // formatting.py). Seminars used to read as practice and consultations as
  // their raw code.
  it.each([
    ["en", enSchedule, "Seminar", "Consultation"],
    ["ru", ruSchedule, "Семинар", "Консультация"],
  ] as const)(
    "lists seminar and consultation with their own badges in %s",
    (_language, schedule, seminar, consultation) => {
      const inst = makeI18n(schedule)
      const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
      expect(result.current.lessonTypeOptions.map((option) => option.value)).toEqual([
        "lecture",
        "practice",
        "seminar",
        "lab",
        "consultation",
        "project",
      ])
      for (const value of ["seminar", "Семинар", "Семинарское занятие", "Seminar"]) {
        expect(result.current.lessonTypeLabels.get(value)).toBe(seminar)
        expect(result.current.getLessonTypeColor(value)).toBe("var(--badge-sem)")
      }
      for (const value of ["consultation", "Консультация", "Consultation"]) {
        expect(result.current.lessonTypeLabels.get(value)).toBe(consultation)
        expect(result.current.getLessonTypeColor(value)).toBe("var(--badge-cons)")
      }
      expect(result.current.toBackendLessonType("seminar")).toBe("seminar")
      expect(result.current.toBackendLessonType("consultation")).toBe("consultation")
    }
  )

  it.each([
    ["en", enSchedule],
    ["ru", ruSchedule],
  ] as const)("maps backend lesson type aliases to canonical ids in %s", (_language, schedule) => {
    const inst = makeI18n(schedule)
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.toLessonTypeId("lecture")).toBe("lecture")
    expect(result.current.toLessonTypeId("ПЗ")).toBe("practice")
    expect(result.current.toLessonTypeId("Лекция")).toBe("lecture")
    expect(result.current.toLessonTypeId("Семинар")).toBe("seminar")
    expect(result.current.toLessonTypeId("Lecture")).toBe("lecture")
    expect(result.current.toLessonTypeId("custom")).toBe("custom")
    expect(result.current.toLessonTypeId("")).toBe("")
    expect(result.current.toLessonTypeId(null)).toBe("")
    expect(result.current.toLessonTypeId(undefined)).toBe("")
  })
})

describe("resolveLessonTypeLabel", () => {
  const labels = new Map([
    ["lecture", "Лекция"],
    ["Лекция", "Лекция"],
  ])

  it("prefers the configured label for a known type or alias", () => {
    expect(resolveLessonTypeLabel(labels, "lecture", "Lecture")).toBe("Лекция")
    expect(resolveLessonTypeLabel(labels, "Лекция", null)).toBe("Лекция")
  })

  it("names an unlisted type as the server does, else by its stored value", () => {
    expect(resolveLessonTypeLabel(labels, "colloquium", "Коллоквиум")).toBe("Коллоквиум")
    expect(resolveLessonTypeLabel(labels, "colloquium", "  ")).toBe("colloquium")
    expect(resolveLessonTypeLabel(labels, "colloquium", undefined)).toBe("colloquium")
    expect(resolveLessonTypeLabel(labels, null, "Коллоквиум")).toBe("Коллоквиум")
    expect(resolveLessonTypeLabel(labels, undefined, null)).toBe("")
  })
})

describe("useScheduleConfig — fallback branches (broken resources)", () => {
  it("filters malformed ordered ids while retaining valid order", () => {
    const inst = makeI18n({
      weekdays: {
        order: ["", 0, null, "first", "second", ""],
        items: {
          first: { backend: ["F"], long: "First", short: "F" },
          second: { backend: ["S"], long: "Second", short: "S" },
        },
      },
      lessonTypes: {
        order: ["", 0, null, "lecture", ""],
        items: { lecture: { backend: ["lecture"], label: "Lecture", color: "red" } },
      },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs.map((item) => item.id)).toEqual(["first", "second"])
    expect(result.current.lessonTypeConfigs.map((item) => item.id)).toEqual(["lecture"])
  })

  it("ignores malformed backend aliases and falls back to canonical identity", () => {
    const inst = makeI18n({
      weekdays: {
        order: ["mixed", "empty"],
        items: {
          mixed: { backend: ["", 42, "Valid", null], long: "Mixed", short: "Mx" },
          empty: { backend: [], long: "", short: "" },
        },
      },
      lessonTypes: {
        order: ["mixed", "empty"],
        items: {
          mixed: { backend: ["", 42, "valid"], label: "Mixed", color: "blue" },
          empty: { backend: [], label: "", color: "" },
        },
      },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs).toEqual([
      { id: "mixed", backend: ["Valid"], long: "Mixed", short: "Mx" },
      { id: "empty", backend: ["empty"], long: "empty", short: "emp" },
    ])
    expect(result.current.lessonTypeConfigs).toEqual([
      { id: "mixed", backend: ["valid"], label: "Mixed", color: "blue" },
      { id: "empty", backend: ["empty"], label: "empty", color: defaultLessonTypeColor },
    ])
  })

  it("uses field fallbacks for malformed weekday and lesson-type entries", () => {
    const inst = makeI18n({
      weekdays: {
        order: ["day"],
        items: {
          day: { backend: "backend", long: 99, short: null },
        },
      },
      lessonTypes: {
        order: ["type"],
        items: {
          type: { backend: "backend", label: 99, color: null },
        },
      },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs[0]).toEqual({
      id: "day",
      backend: ["backend"],
      long: "day",
      short: "day".slice(0, 3),
    })
    expect(result.current.lessonTypeConfigs[0]).toEqual({
      id: "type",
      backend: ["backend"],
      label: "type",
      color: defaultLessonTypeColor,
    })
  })

  it("guards all non-record i18n values and still exposes safe fallback maps", () => {
    const inst = makeI18n({
      weekdays: { items: null, order: "not-an-array" },
      lessonTypes: { items: "not-an-object", order: false },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs).toEqual(minimalWeekdayFallback)
    expect(result.current.lessonTypeConfigs).toEqual([minimalLessonTypeFallback])
    expect(result.current.weekdayBackend).toEqual(
      minimalWeekdayFallback.map((item) => item.backend[0])
    )
    expect(result.current.lessonTypeOptions).toEqual([
      { value: minimalLessonTypeFallback.id, label: minimalLessonTypeFallback.label },
    ])
  })

  it("weekdays.items array -> asRecord {} + empty order -> minimalWeekdayFallback", () => {
    const inst = makeI18n({ weekdays: { items: [], order: [] } })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs).toEqual(minimalWeekdayFallback)
  })

  it("lessonTypes primitives -> asRecord {} + empty -> [minimalLessonTypeFallback]", () => {
    const inst = makeI18n({ lessonTypes: { items: 42, order: 99 } })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.lessonTypeConfigs).toEqual([minimalLessonTypeFallback])
    expect(result.current.defaultLessonType).toBe("lesson")
  })

  it("weekdays.order not array -> uses Object.keys(items)", () => {
    const inst = makeI18n({
      weekdays: { items: { foo: { backend: ["F"], long: "Foo", short: "Fo" } } },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs[0]!.id).toBe("foo")
    expect(result.current.weekdayConfigs[0]!.long).toBe("Foo")
  })

  it("toConfig: entry undefined + no fallback-by-id -> inline id fallback", () => {
    const inst = makeI18n({ weekdays: { order: ["xyz"], items: {} } })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs[0]).toEqual({
      id: "xyz",
      backend: ["xyz"],
      long: "xyz",
      short: "xyz",
    })
  })

  it("toConfig: backend as a single string -> wrapped in array", () => {
    const inst = makeI18n({
      weekdays: { order: ["d1"], items: { d1: { backend: "SoloBackend", long: "L", short: "S" } } },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs[0]!.backend).toEqual(["SoloBackend"])
  })

  it("toConfig second loop appends items not present in order", () => {
    const inst = makeI18n({
      weekdays: {
        order: ["a"],
        items: {
          a: { backend: ["A"], long: "AA", short: "A" },
          b: { backend: ["B"], long: "BB", short: "B" },
        },
      },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs.map((c) => c.id)).toEqual(["a", "b"])
  })

  it("uses the fallback identity when a configured backend list is empty", () => {
    const inst = makeI18n({
      weekdays: { order: ["empty"], items: { empty: { backend: [], long: "Empty", short: "E" } } },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.weekdayConfigs[0]!.backend).toEqual(["empty"])
  })

  it("lessonType toConfig: backend-string + label/color fallbacks", () => {
    const inst = makeI18n({
      lessonTypes: { order: ["q"], items: { q: { backend: "single" } } },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.lessonTypeConfigs[0]).toEqual({
      id: "q",
      backend: ["single"],
      label: "q",
      color: defaultLessonTypeColor,
    })
  })

  it("lessonType toConfig uses an inline fallback for a missing ordered entry", () => {
    const inst = makeI18n({ lessonTypes: { order: ["missing"], items: {} } })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.lessonTypeConfigs[0]).toEqual({
      id: "missing",
      backend: ["missing"],
      label: "missing",
      color: defaultLessonTypeColor,
    })
  })

  it("appends lesson types that are absent from the configured order", () => {
    const inst = makeI18n({
      lessonTypes: {
        order: ["first"],
        items: {
          first: { backend: ["first"], label: "First" },
          extra: { backend: ["extra"], label: "Extra" },
        },
      },
    })
    const { result } = renderHook(() => useScheduleConfig(), { wrapper: wrap(inst) })
    expect(result.current.lessonTypeConfigs.map((config) => config.id)).toEqual(["first", "extra"])
  })
})
