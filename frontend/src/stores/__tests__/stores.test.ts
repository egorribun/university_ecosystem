/**
 * Unit tests for Zustand stores.
 */

import { describe, it, expect, beforeEach, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { PendingMfaState, UserState } from "@/types/Auth"

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: vi.fn((key: string) => store[key] || null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key]
    }),
    clear: vi.fn(() => {
      store = {}
    }),
  }
})()

Object.defineProperty(window, "localStorage", { value: localStorageMock })

describe("scheduleUIStore", () => {
  beforeEach(() => {
    localStorageMock.clear()
    vi.resetModules()
  })

  it("should have default state", async () => {
    const { useScheduleUIStore } = await import("../scheduleUIStore")
    const state = useScheduleUIStore.getState()

    expect(state.weekOffset).toBe(0)
    expect(state.viewMode).toBe("week")
    expect(state.hiddenWeekdays).toEqual([])
    expect(state.showPastLessons).toBe(true)
    expect(state.compactMode).toBe(false)
  })

  it("should navigate weeks", async () => {
    const { useScheduleUIStore } = await import("../scheduleUIStore")

    act(() => {
      useScheduleUIStore.getState().nextWeek()
    })
    expect(useScheduleUIStore.getState().weekOffset).toBe(1)

    act(() => {
      useScheduleUIStore.getState().nextWeek()
    })
    expect(useScheduleUIStore.getState().weekOffset).toBe(2)

    act(() => {
      useScheduleUIStore.getState().previousWeek()
    })
    expect(useScheduleUIStore.getState().weekOffset).toBe(1)

    act(() => {
      useScheduleUIStore.getState().goToCurrentWeek()
    })
    expect(useScheduleUIStore.getState().weekOffset).toBe(0)
  })

  it("should toggle weekday visibility", async () => {
    const { useScheduleUIStore } = await import("../scheduleUIStore")

    act(() => {
      useScheduleUIStore.getState().toggleWeekday(0)
    })
    expect(useScheduleUIStore.getState().hiddenWeekdays).toContain(0)

    act(() => {
      useScheduleUIStore.getState().toggleWeekday(0)
    })
    expect(useScheduleUIStore.getState().hiddenWeekdays).not.toContain(0)
  })

  it("should change view mode", async () => {
    const { useScheduleUIStore } = await import("../scheduleUIStore")

    act(() => {
      useScheduleUIStore.getState().setViewMode("day")
    })
    expect(useScheduleUIStore.getState().viewMode).toBe("day")

    act(() => {
      useScheduleUIStore.getState().setViewMode("list")
    })
    expect(useScheduleUIStore.getState().viewMode).toBe("list")
  })

  it("should toggle display preferences", async () => {
    const { useScheduleUIStore } = await import("../scheduleUIStore")

    act(() => {
      useScheduleUIStore.getState().togglePastLessons()
    })
    expect(useScheduleUIStore.getState().showPastLessons).toBe(false)

    act(() => {
      useScheduleUIStore.getState().toggleCompactMode()
    })
    expect(useScheduleUIStore.getState().compactMode).toBe(true)
  })
})

describe("useAuthStore", () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it("should have default state", async () => {
    const { useAuthStore } = await import("../useAuthStore")
    const state = useAuthStore.getState()

    expect(state.user).toBeNull()
    expect(state.loading).toBe(true)
    expect(state.pendingMfa).toBeNull()
    expect(state.authOperation).toBe(false)
  })

  it("should update user state with direct value or updater function", async () => {
    const { useAuthStore } = await import("../useAuthStore")

    const mockUser = {
      id: "user-123",
      email: "user@example.com",
      name: "User",
    } as unknown as UserState

    act(() => {
      useAuthStore.getState().setUser(mockUser)
    })
    expect(useAuthStore.getState().user).toEqual(mockUser)

    act(() => {
      useAuthStore
        .getState()
        .setUser((prev) => ({ ...(prev as object), name: "Updated Name" }) as unknown as UserState)
    })
    expect(useAuthStore.getState().user).toEqual({ ...mockUser, name: "Updated Name" })
  })

  it("should update loading state", async () => {
    const { useAuthStore } = await import("../useAuthStore")

    act(() => {
      useAuthStore.getState().setLoading(false)
    })
    expect(useAuthStore.getState().loading).toBe(false)
  })

  it("should update pending MFA state", async () => {
    const { useAuthStore } = await import("../useAuthStore")

    const mockMfa = { ticket: "mfa-ticket", methods: [] } as unknown as PendingMfaState

    act(() => {
      useAuthStore.getState().setPendingMfa(mockMfa)
    })
    expect(useAuthStore.getState().pendingMfa).toEqual(mockMfa)
  })

  it("should update auth operation state", async () => {
    const { useAuthStore } = await import("../useAuthStore")

    act(() => {
      useAuthStore.getState().setAuthOperation(true)
    })
    expect(useAuthStore.getState().authOperation).toBe(true)
  })
})

describe("store selector hooks and remaining actions", () => {
  beforeEach(() => {
    localStorageMock.clear()
    vi.resetModules()
  })

  it("scheduleUI: setWeekOffset, setHiddenWeekdays, resetPreferences", async () => {
    const { useScheduleUIStore } = await import("../scheduleUIStore")

    act(() => {
      useScheduleUIStore.getState().setWeekOffset(5)
      useScheduleUIStore.getState().setHiddenWeekdays([1, 2])
    })
    expect(useScheduleUIStore.getState().weekOffset).toBe(5)
    expect(useScheduleUIStore.getState().hiddenWeekdays).toEqual([1, 2])

    act(() => {
      useScheduleUIStore.getState().resetPreferences()
    })
    expect(useScheduleUIStore.getState().weekOffset).toBe(0)
    expect(useScheduleUIStore.getState().hiddenWeekdays).toEqual([])
  })

  it("scheduleUI: selector hooks reflect store state", async () => {
    const mod = await import("../scheduleUIStore")

    expect(renderHook(() => mod.useWeekOffset()).result.current).toBe(0)
    expect(renderHook(() => mod.useViewMode()).result.current).toBe("week")
    expect(renderHook(() => mod.useHiddenWeekdays()).result.current).toEqual([])
    expect(
      renderHook(() => mod.useScheduleDisplayPreferences()).result.current.showPastLessons
    ).toBe(true)

    const { result } = renderHook(() => mod.useScheduleUIActions())
    expect(typeof result.current.nextWeek).toBe("function")
  })

  it("auth: selector hooks reflect store state", async () => {
    const mod = await import("../useAuthStore")

    expect(renderHook(() => mod.useAuthUser()).result.current).toBeNull()
    expect(renderHook(() => mod.useAuthLoading()).result.current).toBe(true)
    expect(renderHook(() => mod.useAuthPendingMfa()).result.current).toBeNull()
    expect(renderHook(() => mod.useAuthOperation()).result.current).toBe(false)

    const { result } = renderHook(() => mod.useAuthActions())
    expect(typeof result.current.setUser).toBe("function")
    act(() => {
      result.current.setLoading(false)
    })
    expect(mod.useAuthStore.getState().loading).toBe(false)
  })
})
