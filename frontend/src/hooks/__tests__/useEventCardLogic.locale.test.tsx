import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: vi.fn(() => ({ user: { id: "u-1", role: "student" } })),
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: vi.fn(() => vi.fn()),
}))

vi.mock("react-i18next", () => ({
  useTranslation: vi.fn(() => ({
    t: (s: string) => s,
    i18n: { language: "ru" },
  })),
}))

vi.mock("@/hooks/useEventRegistration", () => ({
  useEventRegistration: vi.fn(() => ({
    isRegistered: false,
    participantCount: 0,
    register: vi.fn(),
    unregister: vi.fn(),
  })),
}))

import { useEventCardLogic } from "../useEventCardLogic"

describe("useEventCardLogic active locale formatting (FE-CORE-024)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-01T09:00:00Z"))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("formats upcoming relative time in the active i18n language instead of hardcoded en-US", () => {
    const { result } = renderHook(() =>
      useEventCardLogic({
        id: "event-ru",
        title: "Lecture",
        starts_at: "2026-12-01T11:00:00Z",
        ends_at: "2026-12-01T12:00:00Z",
      })
    )

    expect(result.current.timeStatus.status).toBe("soon")
    if (result.current.timeStatus.status === "soon") {
      // Russian RelativeTimeFormat produces Cyrillic (e.g. "через 2 часа"), not English "in 2 hours".
      expect(result.current.timeStatus.timeText).toMatch(/[А-Яа-яЁё]/)
    }
  })
})
