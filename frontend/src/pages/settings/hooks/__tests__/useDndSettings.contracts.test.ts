import type { ChangeEvent, FocusEvent } from "react"
import { act, renderHook } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  acceptBrowserSessionGeneration,
  invalidateSessionEpoch,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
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

const toggleEvent = {} as ChangeEvent<HTMLInputElement>
const changeEvent = (value: string) => ({ target: { value } }) as ChangeEvent<HTMLInputElement>
const blurEvent = (value: string) => ({ currentTarget: { value } }) as FocusEvent<HTMLInputElement>

const unprocessableZoneError = () => {
  const headers = new AxiosHeaders()
  const config = { headers }
  return new AxiosError("Unprocessable Entity", AxiosError.ERR_BAD_REQUEST, config, undefined, {
    data: { detail: "Invalid timezone" },
    status: 422,
    statusText: "Unprocessable Entity",
    headers,
    config,
  })
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const enabledUser = (id: string, start: string, end: string): MockUser => ({
  id,
  preferences: { dnd_enabled: true, dnd_start: start, dnd_end: end, timezone: null },
})

const disabledUser = (id: string): MockUser => ({
  id,
  preferences: { dnd_enabled: false, dnd_start: null, dnd_end: null, timezone: null },
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { promise, resolve, reject }
}

describe("useDndSettings contracts", () => {
  beforeEach(() => {
    mocks.user = disabledUser("user-1")
    mocks.setUser.mockReset()
    mocks.put.mockReset()
    mocks.logWarning.mockReset()
    mocks.zone = null
    localStorage.clear()
    acceptBrowserSessionGeneration()
  })

  afterEach(() => {
    localStorage.clear()
    acceptBrowserSessionGeneration()
  })

  it("keeps dndToggleSaving false during a time blur save and sets it true only for toggle saves", async () => {
    mocks.user = enabledUser("user-1", "22:00:00", "07:00:00")
    const blurPut = deferred<{ data: MockUser }>()
    const togglePut = deferred<{ data: MockUser }>()
    mocks.put.mockReturnValueOnce(blurPut.promise).mockReturnValueOnce(togglePut.promise)
    const { result } = renderHook(() => useDndSettings(vi.fn()))

    act(() => result.current.handleDndStartBlur(blurEvent("21:00")))
    expect(result.current.dndSaving).toBe(true)
    expect(result.current.dndToggleSaving).toBe(false)

    await act(async () => {
      blurPut.resolve({ data: enabledUser("user-1", "21:00:00", "07:00:00") })
      await blurPut.promise
    })
    expect(result.current.dndSaving).toBe(false)
    expect(result.current.dndToggleSaving).toBe(false)

    act(() => result.current.handleDndToggle(toggleEvent, false))
    expect(result.current.dndSaving).toBe(true)
    expect(result.current.dndToggleSaving).toBe(true)

    await act(async () => {
      togglePut.resolve({ data: disabledUser("user-1") })
      await togglePut.promise
    })
    expect(result.current.dndSaving).toBe(false)
    expect(result.current.dndToggleSaving).toBe(false)
  })

  it("queues one toggle off during a pending blur save, ignores duplicate toggles, and reports disabled once", async () => {
    mocks.user = enabledUser("user-1", "22:00:00", "07:00:00")
    const blurPut = deferred<{ data: MockUser }>()
    const togglePut = deferred<{ data: MockUser }>()
    mocks.put.mockReturnValueOnce(blurPut.promise).mockReturnValueOnce(togglePut.promise)
    const setSnackbar = vi.fn()
    const { result } = renderHook(() => useDndSettings(setSnackbar))

    act(() => result.current.handleDndStartBlur(blurEvent("21:00")))
    expect(result.current.dndToggleSaving).toBe(false)

    act(() => {
      result.current.handleDndToggle(toggleEvent, false)
      result.current.handleDndToggle(toggleEvent, true)
    })
    expect(result.current.dndEnabled).toBe(false)
    expect(result.current.dndToggleSaving).toBe(true)
    expect(mocks.put).toHaveBeenCalledTimes(1)

    await act(async () => {
      blurPut.resolve({ data: enabledUser("user-1", "21:00:00", "07:00:00") })
      await blurPut.promise
    })
    await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(2))
    expect(mocks.put).toHaveBeenNthCalledWith(2, "/users/me", {
      preferences: { dnd_enabled: false, dnd_start: null, dnd_end: null },
    })

    await act(async () => {
      togglePut.resolve({ data: disabledUser("user-1") })
      await togglePut.promise
    })
    await vi.waitFor(() => {
      expect(result.current.dndSaving).toBe(false)
      expect(result.current.dndToggleSaving).toBe(false)
    })
    expect(result.current.dndEnabled).toBe(false)
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: "settings:dnd.snackbar.disabled",
      severity: "success",
    })
    expect(mocks.put).toHaveBeenCalledTimes(2)
  })

  it("reverts the draft to the blur save result when a queued toggle off fails", async () => {
    mocks.user = enabledUser("user-1", "22:00:00", "07:00:00")
    const blurPut = deferred<{ data: MockUser }>()
    mocks.put
      .mockReturnValueOnce(blurPut.promise)
      .mockRejectedValueOnce(new AxiosError("toggle failed"))
    const setSnackbar = vi.fn()
    const { result } = renderHook(() => useDndSettings(setSnackbar))

    act(() => {
      result.current.handleDndStartBlur(blurEvent("21:00"))
      result.current.handleDndToggle(toggleEvent, false)
    })

    await act(async () => {
      blurPut.resolve({ data: enabledUser("user-1", "21:00:00", "07:00:00") })
      await blurPut.promise
    })

    await vi.waitFor(() => {
      expect(setSnackbar).toHaveBeenCalledWith({
        text: "settings:dnd.snackbar.updateFailed",
        severity: "error",
      })
      expect(result.current.dndSaving).toBe(false)
    })
    expect(result.current.dndEnabled).toBe(true)
    expect(result.current.dndStart).toBe("21:00")
    expect(result.current.dndEnd).toBe("07:00")
  })

  it("omits a second request when a queued toggle off matches the blur save response", async () => {
    mocks.user = enabledUser("user-1", "22:00:00", "07:00:00")
    const blurPut = deferred<{ data: MockUser }>()
    mocks.put.mockReturnValueOnce(blurPut.promise)
    const { result } = renderHook(() => useDndSettings(vi.fn()))

    act(() => {
      result.current.handleDndStartBlur(blurEvent("21:00"))
      result.current.handleDndToggle(toggleEvent, false)
    })

    await act(async () => {
      blurPut.resolve({ data: disabledUser("user-1") })
      await blurPut.promise
    })

    await vi.waitFor(() => {
      expect(result.current.dndSaving).toBe(false)
      expect(result.current.dndToggleSaving).toBe(false)
    })
    expect(mocks.put).toHaveBeenCalledTimes(1)
    expect(result.current.dndEnabled).toBe(false)
  })

  it("ignores an opposite toggle fired in the same tick even after the first save settles", async () => {
    const firstPut = deferred<{ data: MockUser }>()
    mocks.put.mockReturnValueOnce(firstPut.promise)
    const { result } = renderHook(() => useDndSettings(vi.fn()))

    act(() => {
      result.current.handleDndToggle(toggleEvent, true)
      result.current.handleDndToggle(toggleEvent, false)
    })

    await act(async () => {
      firstPut.resolve({ data: enabledUser("user-1", "22:00:00", "07:00:00") })
      await firstPut.promise
    })

    await vi.waitFor(() => {
      expect(result.current.dndSaving).toBe(false)
      expect(result.current.dndToggleSaving).toBe(false)
    })
    expect(mocks.put).toHaveBeenCalledTimes(1)
    expect(result.current.dndEnabled).toBe(true)
  })

  it("sends only one request when end blur fires twice in the same tick", async () => {
    mocks.user = enabledUser("user-1", "22:00:00", "07:00:00")
    const firstPut = deferred<{ data: MockUser }>()
    mocks.put.mockReturnValueOnce(firstPut.promise)
    const { result } = renderHook(() => useDndSettings(vi.fn()))

    act(() => {
      result.current.handleDndEndBlur(blurEvent("06:00"))
      result.current.handleDndEndBlur(blurEvent("05:00"))
    })

    expect(mocks.put).toHaveBeenCalledExactlyOnceWith("/users/me", {
      preferences: { dnd_enabled: true, dnd_start: "22:00:00", dnd_end: "06:00:00" },
    })
    expect(result.current.dndEnd).toBe("06:00")

    await act(async () => {
      firstPut.resolve({ data: enabledUser("user-1", "22:00:00", "06:00:00") })
      await firstPut.promise
    })
    expect(result.current.dndSaving).toBe(false)
    expect(mocks.put).toHaveBeenCalledTimes(1)
  })

  it("clears toggle saving and drops a queued toggle when switching accounts", async () => {
    mocks.user = enabledUser("user-1", "22:00:00", "07:00:00")
    const firstBlur = deferred<{ data: MockUser }>()
    const secondBlur = deferred<{ data: MockUser }>()
    mocks.put.mockReturnValueOnce(firstBlur.promise).mockReturnValueOnce(secondBlur.promise)
    const { result, rerender } = renderHook(() => useDndSettings(vi.fn()))

    act(() => {
      result.current.handleDndStartBlur(blurEvent("21:00"))
      result.current.handleDndToggle(toggleEvent, false)
    })
    expect(result.current.dndToggleSaving).toBe(true)

    mocks.user = enabledUser("user-2", "22:00:00", "07:00:00")
    rerender()
    expect(result.current.dndSaving).toBe(false)
    expect(result.current.dndToggleSaving).toBe(false)

    act(() => result.current.handleDndStartBlur(blurEvent("20:00")))
    await act(async () => {
      secondBlur.resolve({ data: enabledUser("user-2", "20:00:00", "07:00:00") })
      await secondBlur.promise
    })
    await act(async () => {
      firstBlur.resolve({ data: enabledUser("user-1", "21:00:00", "07:00:00") })
      await firstBlur.promise
    })

    expect(mocks.put).toHaveBeenCalledTimes(2)
    expect(result.current.dndEnabled).toBe(true)
    expect(result.current.dndStart).toBe("20:00")
  })

  it("keeps the new account toggle lock when an older account toggle settles late", async () => {
    const firstToggle = deferred<{ data: MockUser }>()
    const secondToggle = deferred<{ data: MockUser }>()
    mocks.put.mockReturnValueOnce(firstToggle.promise).mockReturnValueOnce(secondToggle.promise)
    const { result, rerender } = renderHook(() => useDndSettings(vi.fn()))

    act(() => result.current.handleDndToggle(toggleEvent, true))
    expect(result.current.dndToggleSaving).toBe(true)

    mocks.user = disabledUser("user-2")
    rerender()
    expect(result.current.dndToggleSaving).toBe(false)

    act(() => result.current.handleDndToggle(toggleEvent, true))
    expect(result.current.dndToggleSaving).toBe(true)

    await act(async () => {
      firstToggle.resolve({ data: enabledUser("user-1", "22:00:00", "07:00:00") })
      await firstToggle.promise
    })
    expect(result.current.dndToggleSaving).toBe(true)

    act(() => result.current.handleDndToggle(toggleEvent, false))
    expect(result.current.dndEnabled).toBe(true)

    await act(async () => {
      secondToggle.resolve({ data: enabledUser("user-2", "22:00:00", "07:00:00") })
      await secondToggle.promise
    })
    expect(result.current.dndToggleSaving).toBe(false)
    expect(mocks.put).toHaveBeenCalledTimes(2)
  })

  it("retries quiet hours without timezone after unmount on 422 without updating unmounted state", async () => {
    mocks.zone = "Europe/Moscow"
    const firstPut = deferred<{ data: MockUser }>()
    const secondPut = deferred<{ data: MockUser }>()
    mocks.put.mockReturnValueOnce(firstPut.promise).mockReturnValueOnce(secondPut.promise)
    const setSnackbar = vi.fn()
    const { result, unmount } = renderHook(() => useDndSettings(setSnackbar))

    act(() => result.current.handleDndToggle(toggleEvent, true))
    expect(mocks.put).toHaveBeenCalledExactlyOnceWith("/users/me", {
      preferences: {
        dnd_enabled: true,
        dnd_start: "22:00:00",
        dnd_end: "07:00:00",
        timezone: "Europe/Moscow",
      },
    })

    unmount()

    await act(async () => {
      firstPut.reject(unprocessableZoneError())
      await firstPut.promise.catch(() => undefined)
    })

    await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledTimes(2))
    expect(mocks.put).toHaveBeenNthCalledWith(2, "/users/me", {
      preferences: {
        dnd_enabled: true,
        dnd_start: "22:00:00",
        dnd_end: "07:00:00",
      },
    })

    await act(async () => {
      secondPut.resolve({ data: enabledUser("user-1", "22:00:00", "07:00:00") })
      await secondPut.promise
      await flushMicrotasks()
    })
    expect(mocks.setUser).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("does not retry quiet hours without timezone on 422 after unmount when session epoch is invalidated", async () => {
    mocks.zone = "Europe/Moscow"
    const firstPut = deferred<{ data: MockUser }>()
    mocks.put
      .mockReturnValueOnce(firstPut.promise)
      .mockResolvedValue({ data: enabledUser("user-1", "22:00:00", "07:00:00") })
    const setSnackbar = vi.fn()
    const { result, unmount } = renderHook(() => useDndSettings(setSnackbar))

    act(() => result.current.handleDndToggle(toggleEvent, true))
    expect(mocks.put).toHaveBeenCalledTimes(1)

    unmount()
    invalidateSessionEpoch()

    await act(async () => {
      firstPut.reject(unprocessableZoneError())
      await firstPut.promise.catch(() => undefined)
      await flushMicrotasks()
    })

    expect(mocks.put).toHaveBeenCalledTimes(1)
    expect(mocks.setUser).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("does not retry quiet hours without timezone on 422 after unmount when browser session rotates", async () => {
    mocks.zone = "Europe/Moscow"
    const firstPut = deferred<{ data: MockUser }>()
    mocks.put
      .mockReturnValueOnce(firstPut.promise)
      .mockResolvedValue({ data: enabledUser("user-1", "22:00:00", "07:00:00") })
    const setSnackbar = vi.fn()
    const { result, unmount } = renderHook(() => useDndSettings(setSnackbar))

    act(() => result.current.handleDndToggle(toggleEvent, true))
    expect(mocks.put).toHaveBeenCalledTimes(1)

    unmount()
    rotateBrowserSession()

    await act(async () => {
      firstPut.reject(unprocessableZoneError())
      await firstPut.promise.catch(() => undefined)
      await flushMicrotasks()
    })

    expect(mocks.put).toHaveBeenCalledTimes(1)
    expect(mocks.setUser).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("does not retry quiet hours without timezone on 422 after switching accounts", async () => {
    mocks.zone = "Europe/Moscow"
    const firstPut = deferred<{ data: MockUser }>()
    mocks.put
      .mockReturnValueOnce(firstPut.promise)
      .mockResolvedValue({ data: enabledUser("user-1", "22:00:00", "07:00:00") })
    const setSnackbar = vi.fn()
    const { result, rerender } = renderHook(() => useDndSettings(setSnackbar))

    act(() => result.current.handleDndToggle(toggleEvent, true))
    expect(mocks.put).toHaveBeenCalledTimes(1)

    mocks.user = disabledUser("user-2")
    rerender()

    await act(async () => {
      firstPut.reject(unprocessableZoneError())
      await firstPut.promise.catch(() => undefined)
      await flushMicrotasks()
    })

    expect(mocks.put).toHaveBeenCalledTimes(1)
    expect(mocks.setUser).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("does not retry an unmounted quiet-hours save on 422 after a newer save starts for the same account", async () => {
    mocks.zone = "Europe/Moscow"
    const firstPut = deferred<{ data: MockUser }>()
    const secondPut = deferred<{ data: MockUser }>()
    mocks.put
      .mockReturnValueOnce(firstPut.promise)
      .mockReturnValueOnce(secondPut.promise)
      .mockResolvedValue({ data: enabledUser("user-1", "22:00:00", "07:00:00") })
    const firstSnackbar = vi.fn()
    const secondSnackbar = vi.fn()
    const firstMount = renderHook(() => useDndSettings(firstSnackbar))

    act(() => firstMount.result.current.handleDndToggle(toggleEvent, true))
    expect(mocks.put).toHaveBeenCalledTimes(1)
    expect(mocks.put).toHaveBeenNthCalledWith(1, "/users/me", {
      preferences: {
        dnd_enabled: true,
        dnd_start: "22:00:00",
        dnd_end: "07:00:00",
        timezone: "Europe/Moscow",
      },
    })

    firstMount.unmount()

    const secondMount = renderHook(() => useDndSettings(secondSnackbar))
    act(() => secondMount.result.current.handleDndStartChange(changeEvent("23:00")))
    act(() => secondMount.result.current.handleDndToggle(toggleEvent, true))
    expect(mocks.put).toHaveBeenCalledTimes(2)
    expect(mocks.put).toHaveBeenNthCalledWith(2, "/users/me", {
      preferences: {
        dnd_enabled: true,
        dnd_start: "23:00:00",
        dnd_end: "07:00:00",
        timezone: "Europe/Moscow",
      },
    })

    await act(async () => {
      firstPut.reject(unprocessableZoneError())
      await firstPut.promise.catch(() => undefined)
      await flushMicrotasks()
    })

    expect(mocks.put).toHaveBeenCalledTimes(2)
    expect(firstSnackbar).not.toHaveBeenCalled()

    await act(async () => {
      secondPut.resolve({
        data: {
          id: "user-1",
          preferences: {
            dnd_enabled: true,
            dnd_start: "23:00:00",
            dnd_end: "07:00:00",
            timezone: "Europe/Moscow",
          },
        },
      })
      await secondPut.promise
      await flushMicrotasks()
    })

    expect(mocks.put).toHaveBeenCalledTimes(2)
    expect(firstSnackbar).not.toHaveBeenCalled()
    expect(mocks.setUser).toHaveBeenCalledTimes(1)
  })
})
