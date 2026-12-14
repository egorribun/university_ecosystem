import { AxiosError } from "axios"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"

const mocks = vi.hoisted(() => ({
  user: { id: "user-1", recovery_codes_left: 4 } as { id: string; recovery_codes_left?: number },
  generate: vi.fn(),
  refreshUser: vi.fn(),
  isCurrent: vi.fn(() => true),
  captureOperation: vi.fn(),
}))

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: mocks.user }) }))
vi.mock("@/api/mfa", () => ({ generateRecoveryCodes: mocks.generate }))
vi.mock("@/hooks/useProfileSessionGuard", () => ({
  useProfileSessionGuard: () => mocks.captureOperation,
}))
vi.mock("../useSessionProfileRefresh", () => ({
  useSessionProfileRefresh: () => mocks.refreshUser,
}))

import { useRecoveryCodes } from "../useRecoveryCodes"

const CODES = ["AAAA-BBBB-CCCC-DDDD", "1111-2222-3333-4444"]

const rejection = (status: number, detail?: string) => {
  const error = new AxiosError("request failed")
  error.response = {
    status,
    data: detail === undefined ? undefined : { detail },
  } as AxiosError["response"]
  return error
}

const setup = (openStepUpFor: (action: () => Promise<void>) => void = vi.fn()) => {
  const setSnackbar = vi.fn()
  const hook = renderHook(() => useRecoveryCodes({ setSnackbar, openStepUpFor }))
  return { ...hook, setSnackbar, openStepUpFor }
}

beforeEach(() => {
  mocks.user = { id: "user-1", recovery_codes_left: 4 }
  mocks.generate.mockReset().mockResolvedValue({ codes: CODES })
  mocks.refreshUser.mockReset().mockResolvedValue({ id: "user-1" })
  mocks.isCurrent.mockReset().mockReturnValue(true)
  mocks.captureOperation.mockReset().mockReturnValue(mocks.isCurrent)
})

describe("useRecoveryCodes", () => {
  it("reports how many unused codes are left, and none when the profile has no count", () => {
    expect(setup().result.current.recoveryCodesLeft).toBe(4)

    mocks.user = { id: "user-1" }
    expect(setup().result.current.recoveryCodesLeft).toBe(0)
  })

  it("generates codes, keeps them for display and refreshes the profile count", async () => {
    const { result, setSnackbar } = setup()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(result.current.recoveryCodes).toEqual(CODES)
    expect(result.current.recoveryBusy).toBe(false)
    expect(result.current.recoveryError).toBeNull()
    expect(mocks.refreshUser).toHaveBeenCalledWith(mocks.isCurrent)
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: "settings:security.recovery.snackbar.generated",
      severity: "success",
    })
  })

  it("warns, but still shows the codes, when the profile refresh fails", async () => {
    mocks.refreshUser.mockRejectedValue(new Error("offline"))
    const { result, setSnackbar } = setup()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(result.current.recoveryCodes).toEqual(CODES)
    expect(setSnackbar).toHaveBeenCalledExactlyOnceWith({
      text: "settings:security.recovery.snackbar.generatedRefreshFailed",
      severity: "warning",
    })
  })

  it("warns when the refreshed profile is not available", async () => {
    mocks.refreshUser.mockResolvedValue(null)
    const { result, setSnackbar } = setup()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(setSnackbar).toHaveBeenCalledWith(expect.objectContaining({ severity: "warning" }))
  })

  it("asks for step-up on a 428 and generates once it is done", async () => {
    mocks.generate.mockRejectedValueOnce(rejection(428, "step up"))
    const openStepUpFor = vi.fn()
    const { result } = setup(openStepUpFor)

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(openStepUpFor).toHaveBeenCalledTimes(1)
    expect(result.current.recoveryCodes).toBeNull()
    expect(result.current.recoveryError).toBeNull()
    expect(result.current.recoveryBusy).toBe(false)

    await act(async () => {
      await openStepUpFor.mock.calls[0]![0]()
    })

    expect(mocks.generate).toHaveBeenCalledTimes(2)
    expect(result.current.recoveryCodes).toEqual(CODES)
  })

  it("does not resume after step-up once the session changed", async () => {
    mocks.generate.mockRejectedValueOnce(rejection(428))
    const openStepUpFor = vi.fn()
    const { result } = setup(openStepUpFor)
    await act(() => result.current.handleGenerateRecoveryCodes())

    mocks.isCurrent.mockReturnValue(false)
    await act(async () => {
      await openStepUpFor.mock.calls[0]![0]()
    })

    expect(mocks.generate).toHaveBeenCalledTimes(1)
  })

  it("does not ask for step-up twice in a row", async () => {
    mocks.generate.mockRejectedValue(rejection(428, "step up again"))
    const openStepUpFor = vi.fn()
    const { result, setSnackbar } = setup(openStepUpFor)
    await act(() => result.current.handleGenerateRecoveryCodes({ skipStepUp: true }))

    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.recoveryError).toBe("step up again")
    expect(setSnackbar).toHaveBeenCalledWith({ text: "step up again", severity: "error" })
  })

  it("shows the server's message for a rejected request", async () => {
    mocks.generate.mockRejectedValue(rejection(429, "Too many requests"))
    const { result, setSnackbar } = setup()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(result.current.recoveryCodes).toBeNull()
    expect(result.current.recoveryError).toBe("Too many requests")
    expect(setSnackbar).toHaveBeenCalledWith({ text: "Too many requests", severity: "error" })
  })

  it("uses a generic message when the request never reached the server", async () => {
    mocks.generate.mockRejectedValue(new AxiosError("Network Error"))
    const { result } = setup()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(result.current.recoveryError).toBe("settings:security.recovery.snackbar.generateFailed")
  })

  it("ignores a second request while one is running", async () => {
    let finish!: (value: { codes: string[] }) => void
    mocks.generate.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const { result } = setup()

    act(() => {
      void result.current.handleGenerateRecoveryCodes()
    })
    await waitFor(() => expect(result.current.recoveryBusy).toBe(true))
    await act(() => result.current.handleGenerateRecoveryCodes())
    expect(mocks.generate).toHaveBeenCalledTimes(1)

    await act(async () => finish({ codes: CODES }))
    expect(result.current.recoveryCodes).toEqual(CODES)
  })

  it("drops the result when the session is no longer current", async () => {
    mocks.isCurrent.mockReturnValueOnce(true).mockReturnValue(false)
    const { result, setSnackbar } = setup()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(result.current.recoveryCodes).toBeNull()
    expect(mocks.refreshUser).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("keeps quiet when the session changes while the profile refreshes", async () => {
    mocks.isCurrent
      .mockReturnValueOnce(true) // before the request
      .mockReturnValueOnce(true) // after the codes arrive
      .mockReturnValue(false) // after the profile refresh
    const { result, setSnackbar } = setup()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(mocks.refreshUser).toHaveBeenCalledTimes(1)
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("drops a failure when the session is no longer current", async () => {
    mocks.generate.mockRejectedValue(rejection(500, "boom"))
    mocks.isCurrent.mockReturnValueOnce(true).mockReturnValue(false)
    const { result, setSnackbar } = setup()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(result.current.recoveryError).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("does nothing when the session is not current at the start", async () => {
    mocks.isCurrent.mockReturnValue(false)
    const { result } = setup()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(mocks.generate).not.toHaveBeenCalled()
  })

  it("hides the codes once the user confirms they are saved", async () => {
    const { result } = setup()
    await act(() => result.current.handleGenerateRecoveryCodes())

    act(() => result.current.handleDismissRecoveryCodes())

    expect(result.current.recoveryCodes).toBeNull()
  })
})
