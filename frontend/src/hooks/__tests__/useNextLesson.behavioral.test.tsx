// Behavioral tests for deriveNextLessonInfo reactivity across schedule and group selection updates.
import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

type ScheduleHookSnapshot = {
  nextLesson: { room?: string; subject?: string } | null
  timeLeftShort: string
  isOwnGroupSelected: boolean
}

const mockUseScheduleData = vi.fn<() => ScheduleHookSnapshot>()

vi.mock("@/hooks/useScheduleData", () => ({
  useScheduleData: () => mockUseScheduleData(),
}))

import { useScheduleData } from "@/hooks/useScheduleData"
import { deriveNextLessonInfo } from "../useNextLesson"

describe("deriveNextLessonInfo — behavioral contracts", () => {
  beforeEach(() => {
    mockUseScheduleData.mockReset()
  })

  it("recomputes map navigation info when isOwnGroupSelected changes across renders", () => {
    const lesson = { room: "ГУК-305", subject: "Linear Algebra" }
    mockUseScheduleData.mockReturnValue({
      nextLesson: lesson,
      timeLeftShort: "12m",
      isOwnGroupSelected: false,
    })

    const { result, rerender } = renderHook(() => {
      const { nextLesson, timeLeftShort, isOwnGroupSelected } = useScheduleData()
      return deriveNextLessonInfo(nextLesson, timeLeftShort, isOwnGroupSelected)
    })
    expect(result.current).toBeNull()

    mockUseScheduleData.mockReturnValue({
      nextLesson: lesson,
      timeLeftShort: "12m",
      isOwnGroupSelected: true,
    })
    rerender()

    expect(result.current).toEqual({
      building: "ГУК",
      floor: 3,
      roomId: "ГУК-305",
      subject: "Linear Algebra",
      timeLeft: "12m",
    })

    mockUseScheduleData.mockReturnValue({
      nextLesson: lesson,
      timeLeftShort: "12m",
      isOwnGroupSelected: false,
    })
    rerender()

    expect(result.current).toBeNull()
  })

  it("updates parsed building, floor, room, subject, and remaining time when schedule data changes", () => {
    const firstLesson = { room: "ГУК-305", subject: "Linear Algebra" }
    mockUseScheduleData.mockReturnValue({
      nextLesson: firstLesson,
      timeLeftShort: "20m",
      isOwnGroupSelected: true,
    })

    const { result, rerender } = renderHook(() => {
      const { nextLesson, timeLeftShort, isOwnGroupSelected } = useScheduleData()
      return deriveNextLessonInfo(nextLesson, timeLeftShort, isOwnGroupSelected)
    })
    expect(result.current).toEqual({
      building: "ГУК",
      floor: 3,
      roomId: "ГУК-305",
      subject: "Linear Algebra",
      timeLeft: "20m",
    })

    mockUseScheduleData.mockReturnValue({
      nextLesson: firstLesson,
      timeLeftShort: "5m",
      isOwnGroupSelected: true,
    })
    rerender()

    expect(result.current).toEqual({
      building: "ГУК",
      floor: 3,
      roomId: "ГУК-305",
      subject: "Linear Algebra",
      timeLeft: "5m",
    })

    mockUseScheduleData.mockReturnValue({
      nextLesson: { room: "ЛК-204", subject: "Algorithms" },
      timeLeftShort: "5m",
      isOwnGroupSelected: true,
    })
    rerender()

    expect(result.current).toEqual({
      building: "ЛК",
      floor: 2,
      roomId: "ЛК-204",
      subject: "Algorithms",
      timeLeft: "5m",
    })
  })
})
