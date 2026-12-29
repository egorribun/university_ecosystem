import { rotateBrowserSession } from "@/stores/sessionEpoch"
import { AxiosError } from "axios"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import { usePasswordChange } from "../usePasswordChange"

const mocks = vi.hoisted(() => ({
  user: { id: "user-1" },
  post: vi.fn(),
  invalidateQueries: vi.fn(),
  t: (key: string, options?: { count?: number; sessions?: string }) =>
    [key, options?.count, options?.sessions].filter((part) => part !== undefined).join(":"),
}))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: mocks.user, loading: false }) }))

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: mocks.t }) }))
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}))
vi.mock("@/api/client", () => ({ default: { post: mocks.post } }))

const sessionsQueryKey = ["sessions"] as const

/** The account's present password; the policy does not apply to it. */
const CURRENT = "old-password"
/** A new password that meets every rule of the server's policy. */
const ACCEPTED = "New-password-1"

const renderPasswordChange = (openStepUpFor?: (action: () => Promise<void>) => void) => {
  const setSnackbar = vi.fn()
  const hook = renderHook(() => usePasswordChange({ setSnackbar, sessionsQueryKey, openStepUpFor }))
  return { ...hook, setSnackbar }
}

const setValidPasswords = (result: ReturnType<typeof renderPasswordChange>["result"]) => {
  act(() => {
    result.current.setCurrentPasswordValue(CURRENT)
    result.current.setNewPasswordValue(ACCEPTED)
    result.current.setConfirmPasswordValue(ACCEPTED)
  })
}

/** A 400 whose problem body `data` the server sent. */
const rejected = (data: unknown) => {
  const error = new AxiosError("rejected")
  error.response = { status: 400, data } as AxiosError["response"]
  return error
}

describe("usePasswordChange", () => {
  beforeEach(() => {
    rotateBrowserSession()
    mocks.user = { id: "user-1" }
    mocks.post.mockReset()
    mocks.invalidateQueries.mockReset().mockResolvedValue(undefined)
  })

  it("reports missing current and new passwords before it calls the API", async () => {
    const { result } = renderPasswordChange()

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.currentPasswordError).toBe(
      "settings:security.password.errors.currentRequired"
    )
    expect(result.current.passwordError).toBe("settings:security.password.errors.newRequired")
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it("rejects mismatched confirmation locally", async () => {
    const { result } = renderPasswordChange()
    act(() => {
      result.current.setCurrentPasswordValue(CURRENT)
      result.current.setNewPasswordValue(ACCEPTED)
      result.current.setConfirmPasswordValue("different-password")
    })

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("settings:security.password.errors.mismatch")
    expect(result.current.confirmPasswordMessage).toBe("settings:security.password.errors.mismatch")
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it("reports a missing confirmation and keeps the confirm message visible", async () => {
    const { result } = renderPasswordChange()
    act(() => {
      result.current.setCurrentPasswordValue(CURRENT)
      result.current.setNewPasswordValue(ACCEPTED)
    })

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("settings:security.password.errors.confirmRequired")
    expect(result.current.confirmPasswordMessage).toBe(
      "settings:security.password.errors.confirmRequired"
    )
  })

  it("marks the new-required error as a new-password error", async () => {
    const { result } = renderPasswordChange()
    act(() => result.current.setCurrentPasswordValue("old-password"))

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("settings:security.password.errors.newRequired")
    expect(result.current.isNewPasswordError).toBe(true)
    expect(result.current.confirmPasswordMessage).toBeNull()
  })

  it.each([
    ["too short", "Short-1", "auth:validation.passwordMinLength"],
    ["missing a character class", "new-password-1", "auth:validation.charClasses"],
    ["over the length limit", `Aa1!${"x".repeat(197)}`, "auth:fieldErrors.password.tooLong"],
  ])(
    "puts a new password %s on the new-password field before it calls the API",
    async (_label, candidate, message) => {
      const { result } = renderPasswordChange()
      act(() => {
        result.current.setCurrentPasswordValue(CURRENT)
        result.current.setNewPasswordValue(candidate)
        result.current.setConfirmPasswordValue(candidate)
      })

      await act(async () => {
        await result.current.handlePasswordSubmit()
      })

      expect(result.current.passwordError).toBe(message)
      expect(result.current.isNewPasswordError).toBe(true)
      expect(result.current.confirmPasswordMessage).toBeNull()
      expect(mocks.post).not.toHaveBeenCalled()
    }
  )

  it("reports a policy rule before a missing confirmation", async () => {
    const { result } = renderPasswordChange()
    act(() => {
      result.current.setCurrentPasswordValue(CURRENT)
      result.current.setNewPasswordValue("short")
    })

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("auth:validation.passwordMinLength")
    expect(result.current.isNewPasswordError).toBe(true)
  })

  it.each([
    ["password_too_weak", "auth:fieldErrors.password.tooWeak"],
    ["password_breached", "auth:reset.pwnedWarning"],
    ["password_missing_classes", "auth:validation.charClasses"],
  ])("puts a server rejection of the new password for %s on its field", async (reason, message) => {
    mocks.post.mockRejectedValue(
      rejected({ detail: "Bad request: rejected", code: "password_rejected", reason })
    )
    const { result, setSnackbar } = renderPasswordChange()
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe(message)
    expect(result.current.isNewPasswordError).toBe(true)
    expect(result.current.confirmPasswordMessage).toBeNull()
    expect(result.current.currentPasswordError).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()
    // The fields stay filled, so the person can change the new password.
    expect(result.current.newPasswordValue).toBe(ACCEPTED)
  })

  it("keeps the server's text for a password rejection without a known rule", async () => {
    mocks.post.mockRejectedValue(
      rejected({ detail: "Bad request: too common", code: "password_rejected" })
    )
    const { result } = renderPasswordChange()
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("Bad request: too common")
    expect(result.current.isNewPasswordError).toBe(true)
  })

  it("moves a later confirmation error back to the confirmation field", async () => {
    mocks.post.mockRejectedValue(
      rejected({ code: "password_rejected", reason: "password_too_weak" })
    )
    const { result } = renderPasswordChange()
    setValidPasswords(result)
    await act(async () => {
      await result.current.handlePasswordSubmit()
    })
    expect(result.current.isNewPasswordError).toBe(true)

    act(() => result.current.setConfirmPasswordValue("different-password"))
    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("settings:security.password.errors.mismatch")
    expect(result.current.isNewPasswordError).toBe(false)
    expect(result.current.confirmPasswordMessage).toBe("settings:security.password.errors.mismatch")
  })

  it("updates the password, clears fields, and refreshes session data", async () => {
    mocks.post.mockResolvedValue({ data: { ok: true, revoked_sessions: 2 } })
    const { result, setSnackbar } = renderPasswordChange()
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(mocks.post).toHaveBeenCalledWith("/users/me/password", {
      current_password: CURRENT,
      new_password: ACCEPTED,
    })
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: sessionsQueryKey })
    expect(setSnackbar).toHaveBeenCalledWith({
      text: "settings:security.password.updated:2:settings:counts.otherSessions:2",
      severity: "success",
    })
    expect(result.current.currentPasswordValue).toBe("")
    expect(result.current.newPasswordValue).toBe("")
    expect(result.current.confirmPasswordValue).toBe("")
  })

  it("clears fields and refreshes sessions even when the API reports ok=false", async () => {
    mocks.post.mockResolvedValue({ data: { ok: false, revoked_sessions: 0 } })
    const { result, setSnackbar } = renderPasswordChange()
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(setSnackbar).not.toHaveBeenCalled()
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: sessionsQueryKey })
    expect(result.current.currentPasswordValue).toBe("")
  })

  it("uses zero as the revoked-session count when the success payload omits it", async () => {
    mocks.post.mockResolvedValue({ data: { ok: true } })
    const { result, setSnackbar } = renderPasswordChange()
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(setSnackbar).toHaveBeenCalledWith({
      text: "settings:security.password.updated:0:settings:counts.otherSessions:0",
      severity: "success",
    })
  })

  it("delegates a required step-up challenge without showing a generic error", async () => {
    let retry: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      retry = action
    })
    const error = new AxiosError("step up required")
    error.response = { status: 428 } as AxiosError["response"]
    mocks.post.mockRejectedValueOnce(error).mockResolvedValueOnce({
      data: { ok: true, revoked_sessions: 1 },
    })
    const { result, setSnackbar } = renderPasswordChange(openStepUpFor)
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(openStepUpFor).toHaveBeenCalledOnce()
    expect(setSnackbar).not.toHaveBeenCalled()

    await act(async () => {
      await retry?.()
    })
    expect(mocks.post).toHaveBeenCalledTimes(2)
    expect(setSnackbar).toHaveBeenCalledWith({
      text: "settings:security.password.updated:1:settings:counts.otherSessions:1",
      severity: "success",
    })
  })

  it("falls back to the generic error when step-up is unavailable", async () => {
    const error = new AxiosError("step up required")
    error.response = { status: 428 } as AxiosError["response"]
    mocks.post.mockRejectedValue(error)
    const { result, setSnackbar } = renderPasswordChange()
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("settings:security.password.failed")
    expect(setSnackbar).toHaveBeenCalledWith({
      text: "settings:security.password.failed",
      severity: "error",
    })
  })

  it("does not reopen step-up when a retry explicitly skips it", async () => {
    const error = new AxiosError("step up required")
    error.response = { status: 428 } as AxiosError["response"]
    const openStepUpFor = vi.fn()
    mocks.post.mockRejectedValue(error)
    const { result } = renderPasswordChange(openStepUpFor)
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit({ skipStepUp: true })
    })

    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.passwordError).toBe("settings:security.password.failed")
  })

  it("handles classified Axios details without a generic snackbar", async () => {
    const currentInvalid = new AxiosError("bad current")
    currentInvalid.response = {
      status: 400,
      data: { detail: "settings:security.password.errors.currentInvalid" },
    } as AxiosError["response"]
    const samePassword = new AxiosError("same")
    samePassword.response = {
      status: 400,
      data: { detail: "settings:security.password.errors.same" },
    } as AxiosError["response"]
    const genericDetail = new AxiosError("generic")
    genericDetail.response = {
      status: 400,
      data: { detail: "Server rejected password" },
    } as AxiosError["response"]
    mocks.post
      .mockRejectedValueOnce(currentInvalid)
      .mockRejectedValueOnce(samePassword)
      .mockRejectedValueOnce(genericDetail)
    const { result, setSnackbar } = renderPasswordChange()

    setValidPasswords(result)
    await act(async () => {
      await result.current.handlePasswordSubmit()
    })
    expect(result.current.currentPasswordError).toBe(
      "settings:security.password.errors.currentInvalid"
    )
    expect(setSnackbar).not.toHaveBeenCalled()

    setValidPasswords(result)
    await act(async () => {
      await result.current.handlePasswordSubmit()
    })
    expect(result.current.passwordError).toBe("settings:security.password.errors.same")
    expect(result.current.isNewPasswordError).toBe(true)
    expect(result.current.confirmPasswordMessage).toBeNull()

    setValidPasswords(result)
    await act(async () => {
      await result.current.handlePasswordSubmit()
    })
    expect(result.current.passwordError).toBe("Server rejected password")
    expect(result.current.confirmPasswordMessage).toBeNull()
    expect(result.current.isNewPasswordError).toBe(false)
    expect(setSnackbar).toHaveBeenCalledWith({
      text: "Server rejected password",
      severity: "error",
    })
  })

  it.each([
    [429, "Too many attempts"],
    [500, "Server unavailable"],
  ])(
    "reports a %i string detail via snackbar instead of a password field",
    async (status, detail) => {
      const error = new AxiosError("request failed")
      error.response = {
        status,
        data: { detail },
      } as AxiosError["response"]
      mocks.post.mockRejectedValue(error)
      const { result, setSnackbar } = renderPasswordChange()
      setValidPasswords(result)

      await act(async () => {
        await result.current.handlePasswordSubmit()
      })

      expect(result.current.passwordError).toBe(detail)
      expect(result.current.confirmPasswordMessage).toBeNull()
      expect(result.current.isNewPasswordError).toBe(false)
      expect(result.current.currentPasswordError).toBeNull()
      expect(setSnackbar).toHaveBeenCalledWith({ text: detail, severity: "error" })
    }
  )

  it("joins validation-array details and reports the combined error", async () => {
    const error = new AxiosError("validation")
    error.response = {
      status: 422,
      data: { detail: [{ msg: "Too short" }, { ignored: true }, { msg: "Too common" }] },
    } as AxiosError["response"]
    mocks.post.mockRejectedValue(error)
    const { result, setSnackbar } = renderPasswordChange()
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("Too short; Too common")
    expect(setSnackbar).toHaveBeenCalledWith({ text: "Too short; Too common", severity: "error" })
  })

  it("ignores a second submit while the first request is still busy", async () => {
    let resolvePost!: (value: unknown) => void
    mocks.post.mockReturnValue(new Promise((resolve) => (resolvePost = resolve)))
    const { result } = renderPasswordChange()
    setValidPasswords(result)

    let firstSubmit!: Promise<void>
    act(() => {
      firstSubmit = result.current.handlePasswordSubmit()
    })
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1))
    await act(async () => {
      await result.current.handlePasswordSubmit()
    })
    expect(mocks.post).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolvePost({ data: { ok: false, revoked_sessions: 0 } })
      await firstSubmit
    })
    expect(result.current.passwordBusy).toBe(false)
  })

  it("shows a fallback error and snackbar for an unclassified API failure", async () => {
    mocks.post.mockRejectedValue(new Error("offline"))
    const { result, setSnackbar } = renderPasswordChange()
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("settings:security.password.failed")
    expect(setSnackbar).toHaveBeenCalledWith({
      text: "settings:security.password.failed",
      severity: "error",
    })
  })

  it("falls back when an Axios validation array contains no messages", async () => {
    const error = new AxiosError("validation")
    error.response = {
      status: 422,
      data: { detail: [null, { code: "ignored" }] },
    } as AxiosError["response"]
    mocks.post.mockRejectedValue(error)
    const { result, setSnackbar } = renderPasswordChange()
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(result.current.passwordError).toBe("settings:security.password.failed")
    expect(setSnackbar).toHaveBeenCalledWith({
      text: "settings:security.password.failed",
      severity: "error",
    })
  })

  it("does not replay a password step-up action after the account changes", async () => {
    mocks.post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 428 } })
    const openStepUpFor = vi.fn()
    const { result, rerender } = renderPasswordChange(openStepUpFor)
    setValidPasswords(result)
    await act(() => result.current.handlePasswordSubmit())
    expect(openStepUpFor).toHaveBeenCalledOnce()
    rotateBrowserSession()
    mocks.user = { id: "user-2" }
    rerender()
    await act(() => openStepUpFor.mock.calls[0]![0]())
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })
  it.each(["success", "failure"] as const)(
    "ignores a stale password %s after switching accounts",
    async (outcome) => {
      let resolve!: (value: unknown) => void
      let reject!: (reason: unknown) => void
      const pending = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
      })
      mocks.post.mockReturnValueOnce(pending)
      const { result, rerender, setSnackbar } = renderPasswordChange()
      setValidPasswords(result)
      let operation!: Promise<void>
      act(() => {
        operation = result.current.handlePasswordSubmit()
      })
      rotateBrowserSession()
      mocks.user = { id: "user-2" }
      rerender()
      act(() => result.current.setCurrentPasswordValue("account-b-current"))
      await act(async () => {
        if (outcome === "success") resolve({ data: { ok: true, revoked_sessions: 2 } })
        else reject(new Error("Account A failed"))
        await operation
      })
      expect(result.current.currentPasswordValue).toBe("account-b-current")
      expect(result.current.passwordBusy).toBe(false)
      expect(result.current.passwordError).toBeNull()
      expect(setSnackbar).not.toHaveBeenCalled()
      expect(mocks.invalidateQueries).not.toHaveBeenCalled()
    }
  )
  it("does not open step-up for an ordinary server failure", async () => {
    const error = new AxiosError("server error")
    error.response = {
      status: 500,
      data: { detail: "Server unavailable" },
    } as AxiosError["response"]
    mocks.post.mockRejectedValue(error)
    const openStepUpFor = vi.fn()
    const { result, setSnackbar } = renderPasswordChange(openStepUpFor)
    setValidPasswords(result)

    await act(async () => {
      await result.current.handlePasswordSubmit()
    })

    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.passwordError).toBe("Server unavailable")
    expect(result.current.confirmPasswordMessage).toBeNull()
    expect(setSnackbar).toHaveBeenCalledWith({ text: "Server unavailable", severity: "error" })
  })
  it("handles an Axios network error without a response as an ordinary failure", async () => {
    const error = new AxiosError("network error")
    mocks.post.mockRejectedValue(error)
    const openStepUpFor = vi.fn()
    const { result, setSnackbar } = renderPasswordChange(openStepUpFor)
    setValidPasswords(result)

    await act(async () => {
      await expect(result.current.handlePasswordSubmit()).resolves.toBeUndefined()
    })

    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.passwordError).toBe("settings:security.password.failed")
    expect(result.current.passwordBusy).toBe(false)
    expect(setSnackbar).toHaveBeenCalledWith({
      text: "settings:security.password.failed",
      severity: "error",
    })
  })

  it("keeps the active account busy when a stale account request settles", async () => {
    let resolveFirst!: (value: unknown) => void
    let resolveSecond!: (value: unknown) => void
    mocks.post
      .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveSecond = resolve)))
    const { result, rerender, setSnackbar } = renderPasswordChange()
    setValidPasswords(result)

    let firstOperation!: Promise<void>
    act(() => {
      firstOperation = result.current.handlePasswordSubmit()
    })
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1))

    rotateBrowserSession()
    mocks.user = { id: "user-2" }
    rerender()
    setValidPasswords(result)

    let secondOperation!: Promise<void>
    act(() => {
      secondOperation = result.current.handlePasswordSubmit()
    })
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2))
    expect(result.current.passwordBusy).toBe(true)

    await act(async () => {
      resolveFirst({ data: { ok: false, revoked_sessions: 0 } })
      await firstOperation
    })

    expect(result.current.passwordBusy).toBe(true)
    expect(setSnackbar).not.toHaveBeenCalled()
    expect(mocks.invalidateQueries).not.toHaveBeenCalled()

    await act(async () => {
      resolveSecond({ data: { ok: false, revoked_sessions: 0 } })
      await secondOperation
    })

    expect(result.current.passwordBusy).toBe(false)
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: sessionsQueryKey })
  })
})
