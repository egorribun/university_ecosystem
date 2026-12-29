import type { ChangeEvent, FocusEvent } from "react"
import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useDndSettings } from "../useDndSettings"

type MockUser = {
  id: string
  preferences: {
    dnd_enabled: boolean
    dnd_start: string | null
    dnd_end: string | null
    timezone?: string | null
  } | null
}

const mocks = vi.hoisted(() => ({
  user: null as MockUser | null,
  setUser: vi.fn(),
  put: vi.fn(),
  zone: null as string | null,
  logWarning: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, setUser: mocks.setUser }),
}))
vi.mock("@/api/client", () => ({ default: { put: mocks.put } }))
vi.mock("@/utils/browserTimeZone", () => ({ getBrowserTimeZone: () => mocks.zone }))
vi.mock("@/app/logger", () => ({ logWarning: mocks.logWarning }))

const blurEvent = (value: string) => ({ currentTarget: { value } }) as FocusEvent<HTMLInputElement>
const toggleEvent = {} as ChangeEvent<HTMLInputElement>

function quietHoursUser(
  id: string,
  timezone: string | null = null,
  start = "22:00:00",
  end = "07:00:00"
): MockUser {
  return {
    id,
    preferences: { dnd_enabled: true, dnd_start: start, dnd_end: end, timezone },
  }
}

describe("useDndSettings edge cases", () => {
  beforeEach(() => {
    mocks.user = {
      id: "user-1",
      preferences: { dnd_enabled: false, dnd_start: null, dnd_end: null, timezone: null },
    }
    mocks.setUser.mockReset()
    mocks.put.mockReset()
    mocks.logWarning.mockReset()
    mocks.zone = null
  })

  it("omits timezone when editing an already-enabled quiet-hours range or disabling quiet hours", async () => {
    mocks.zone = "Europe/Moscow"
    mocks.user = quietHoursUser("user-1", "UTC")
    const updatedRange = quietHoursUser("user-1", "UTC", "21:00:00", "07:00:00")
    const disabledUser: MockUser = {
      id: "user-1",
      preferences: { dnd_enabled: false, dnd_start: null, dnd_end: null, timezone: "UTC" },
    }
    mocks.put
      // 1st call: mount effect reports browser zone independently
      .mockResolvedValueOnce({ data: quietHoursUser("user-1", "UTC") })
      // 2nd call: editing an already-enabled range
      .mockResolvedValueOnce({ data: updatedRange })
      // 3rd call: disabling quiet hours
      .mockResolvedValueOnce({ data: disabledUser })

    const setSnackbar = vi.fn()
    const { result, rerender } = renderHook(() => useDndSettings(setSnackbar))
    await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(1))

    await act(async () => {
      result.current.handleDndStartBlur(blurEvent("21:00"))
      await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(2))
    })
    expect(mocks.put).toHaveBeenNthCalledWith(2, "/users/me", {
      preferences: { dnd_enabled: true, dnd_start: "21:00:00", dnd_end: "07:00:00" },
    })

    mocks.user = updatedRange
    rerender()
    await act(async () => {
      result.current.handleDndToggle(toggleEvent, false)
      await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(3))
    })
    expect(mocks.put).toHaveBeenNthCalledWith(3, "/users/me", {
      preferences: { dnd_enabled: false, dnd_start: null, dnd_end: null },
    })
  })

  it("ignores a save response whose user id does not match the signed-in account", async () => {
    const setSnackbar = vi.fn()
    mocks.put.mockResolvedValueOnce({ data: quietHoursUser("user-other", null) })
    const { result } = renderHook(() => useDndSettings(setSnackbar))

    await act(async () => {
      result.current.handleDndToggle(toggleEvent, true)
      await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledOnce())
      await Promise.resolve()
    })

    expect(mocks.setUser).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()
    expect(result.current.dndSaving).toBe(false)
  })

  it("does not clear dndSaving for a new account when a previous account's save settles late", async () => {
    let resolveFirst!: (value: unknown) => void
    let resolveSecond!: (value: unknown) => void
    mocks.put
      .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveSecond = resolve)))

    const setSnackbar = vi.fn()
    const { result, rerender } = renderHook(() => useDndSettings(setSnackbar))

    act(() => {
      result.current.handleDndToggle(toggleEvent, true)
    })
    expect(result.current.dndSaving).toBe(true)

    // Switch accounts while the first write is still in flight.
    mocks.user = {
      id: "user-2",
      preferences: { dnd_enabled: false, dnd_start: null, dnd_end: null, timezone: null },
    }
    rerender()
    expect(result.current.dndSaving).toBe(false)

    // Start a write for the second account.
    act(() => {
      result.current.handleDndToggle(toggleEvent, true)
    })
    expect(result.current.dndSaving).toBe(true)

    // The first account's stale write settles: it must not clear the second account's saving flag.
    await act(async () => {
      resolveFirst({ data: quietHoursUser("user-1", null) })
      await Promise.resolve()
    })
    expect(result.current.dndSaving).toBe(true)

    // Now the second account's write finishes and clears saving.
    await act(async () => {
      resolveSecond({ data: quietHoursUser("user-2", null) })
      await Promise.resolve()
    })
    expect(result.current.dndSaving).toBe(false)
  })

  it("reports the browser time zone after a user with quiet hours enabled signs in", async () => {
    mocks.zone = "Europe/Moscow"
    mocks.user = null
    const updated = quietHoursUser("user-1", "Europe/Moscow")
    mocks.put.mockResolvedValueOnce({ data: updated })

    const { rerender } = renderHook(() => useDndSettings(vi.fn()))
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.put).not.toHaveBeenCalled()

    mocks.user = quietHoursUser("user-1", null)
    rerender()

    await vi.waitFor(() =>
      expect(mocks.put).toHaveBeenCalledExactlyOnceWith("/users/me", {
        preferences: { timezone: "Europe/Moscow" },
      })
    )
    expect(mocks.setUser).toHaveBeenCalledWith(updated)
  })

  it("keeps a queued toggle-off off while an earlier range save resolves and updates user", async () => {
    mocks.user = quietHoursUser("user-1", null, "22:00:00", "07:00:00")
    let resolveFirst!: (value: unknown) => void
    let resolveSecond!: (value: unknown) => void
    mocks.put
      .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveSecond = resolve)))

    const { result, rerender } = renderHook(() => useDndSettings(vi.fn()))
    mocks.setUser.mockImplementation((next: MockUser) => {
      mocks.user = next
      rerender()
    })

    act(() => {
      result.current.handleDndStartBlur(blurEvent("21:00"))
    })
    await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(1))

    act(() => {
      result.current.handleDndToggle(toggleEvent, false)
    })
    expect(result.current.dndEnabled).toBe(false)
    expect(result.current.dndToggleSaving).toBe(true)

    await act(async () => {
      resolveFirst({ data: quietHoursUser("user-1", null, "21:00:00", "07:00:00") })
      await vi.waitFor(() => expect(mocks.setUser).toHaveBeenCalledTimes(1))
    })
    await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(2))
    expect(result.current.dndEnabled).toBe(false)
    expect(result.current.dndToggleSaving).toBe(true)

    await act(async () => {
      resolveSecond({
        data: {
          id: "user-1",
          preferences: { dnd_enabled: false, dnd_start: null, dnd_end: null, timezone: null },
        },
      })
      await vi.waitFor(() => expect(mocks.setUser).toHaveBeenCalledTimes(2))
    })
    await vi.waitFor(() => expect(result.current.dndSaving).toBe(false))
    expect(result.current.dndEnabled).toBe(false)
    expect(result.current.dndToggleSaving).toBe(false)
    expect(result.current.dndSaving).toBe(false)
  })
})
