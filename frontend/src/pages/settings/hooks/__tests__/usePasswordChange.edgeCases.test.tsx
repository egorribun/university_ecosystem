import { act, render, renderHook } from "@testing-library/react"
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios"
import { createStrictI18n as createStrictI18nFromBundles } from "@/pages/__tests__/b047LazyI18n.helper"
import { useLayoutEffect, useRef, type PropsWithChildren } from "react"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enSettings from "@/i18n/locales/en/settings.json"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  user: null as User | null,
  loading: false,
  post: vi.fn(),
  invalidateQueries: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: mocks.loading }),
}))

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}))

vi.mock("@/api/client", () => ({
  default: { post: mocks.post },
}))

import { usePasswordChange, type UsePasswordChangeReturn } from "../usePasswordChange"

const sessionsQueryKey = ["sessions"] as const
const CURRENT_PASSWORD = ["current", "example", "value"].join("-")
const VALID_NEW_PASSWORD = ["New", "example", "1"].join("-")

const account = (id: string): User => ({
  id,
  email: `${id}@example.test`,
  is_active: true,
})

function createAxiosError<T>(status: number, data: T, message = "Request failed"): AxiosError<T> {
  const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders() }
  return new AxiosError<T>(message, undefined, config, undefined, {
    data,
    status,
    statusText: "",
    headers: new AxiosHeaders(),
    config,
  })
}

async function createStrictI18n() {
  return createStrictI18nFromBundles({ en: { settings: enSettings } })
}

async function renderPasswordChange(openStepUpFor?: (action: () => Promise<void>) => void) {
  const { i18n, failedNamespaces } = await createStrictI18n()
  const setSnackbar = vi.fn()
  const wrapper = ({ children }: PropsWithChildren) => (
    <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
  )
  const hook = renderHook(
    () => usePasswordChange({ setSnackbar, sessionsQueryKey, openStepUpFor }),
    { wrapper }
  )
  return { ...hook, i18n, failedNamespaces, setSnackbar }
}

function fillValidPasswords(result: { current: UsePasswordChangeReturn }) {
  act(() => {
    result.current.setCurrentPasswordValue(CURRENT_PASSWORD)
    result.current.setNewPasswordValue(VALID_NEW_PASSWORD)
    result.current.setConfirmPasswordValue(VALID_NEW_PASSWORD)
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  rotateBrowserSession()
  mocks.user = account("user-1")
  mocks.loading = false
  mocks.post.mockReset()
  mocks.invalidateQueries.mockReset().mockResolvedValue(undefined)
})

describe("usePasswordChange edge cases", () => {
  it("loads the settings namespace on demand and reports localized empty-form errors", async () => {
    const { result, failedNamespaces } = await renderPasswordChange()

    expect(result.current.isNewPasswordError).toBe(false)
    expect(result.current.confirmPasswordMessage).toBeNull()

    await act(() => result.current.handlePasswordSubmit())

    expect(failedNamespaces).toEqual([])
    expect(result.current.currentPasswordError).toBe(
      enSettings.security.password.errors.currentRequired
    )
    expect(result.current.passwordError).toBe(enSettings.security.password.errors.newRequired)
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it("commits empty password inputs and an enabled submit control before passive effects run", async () => {
    const { i18n, failedNamespaces } = await createStrictI18n()
    let initialSnapshot:
      { current: string; next: string; confirm: string; disabled: boolean } | undefined

    function PasswordHarness() {
      const state = usePasswordChange({ setSnackbar: vi.fn(), sessionsQueryKey })
      const currentRef = useRef<HTMLInputElement>(null)
      const newRef = useRef<HTMLInputElement>(null)
      const confirmRef = useRef<HTMLInputElement>(null)
      const submitRef = useRef<HTMLButtonElement>(null)
      const capturedRef = useRef(false)

      useLayoutEffect(() => {
        if (
          !capturedRef.current &&
          currentRef.current &&
          newRef.current &&
          confirmRef.current &&
          submitRef.current
        ) {
          capturedRef.current = true
          initialSnapshot = {
            current: currentRef.current.value,
            next: newRef.current.value,
            confirm: confirmRef.current.value,
            disabled: submitRef.current.disabled,
          }
        }
      }, [])

      return (
        <form>
          <input
            ref={currentRef}
            aria-label="Current password"
            value={state.currentPasswordValue}
            onChange={(event) => state.setCurrentPasswordValue(event.target.value)}
          />
          <input
            ref={newRef}
            aria-label="New password"
            value={state.newPasswordValue}
            onChange={(event) => state.setNewPasswordValue(event.target.value)}
          />
          <input
            ref={confirmRef}
            aria-label="Confirm password"
            value={state.confirmPasswordValue}
            onChange={(event) => state.setConfirmPasswordValue(event.target.value)}
          />
          <button ref={submitRef} type="submit" disabled={state.passwordBusy}>
            Update password
          </button>
        </form>
      )
    }

    render(
      <I18nextProvider i18n={i18n}>
        <PasswordHarness />
      </I18nextProvider>
    )

    expect(initialSnapshot).toEqual({
      current: "",
      next: "",
      confirm: "",
      disabled: false,
    })
    expect(failedNamespaces).toEqual([])
  })

  it("stops submission when only the current password is missing", async () => {
    const { result } = await renderPasswordChange()
    act(() => {
      result.current.setNewPasswordValue(VALID_NEW_PASSWORD)
      result.current.setConfirmPasswordValue(VALID_NEW_PASSWORD)
    })

    await act(() => result.current.handlePasswordSubmit())

    expect(result.current.currentPasswordError).toBe(
      enSettings.security.password.errors.currentRequired
    )
    expect(result.current.passwordError).toBeNull()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it("clears previous current and new password errors when a subsequent submit succeeds", async () => {
    mocks.post.mockResolvedValueOnce({ data: { ok: true, revoked_sessions: 0 } })
    const { result } = await renderPasswordChange()

    await act(() => result.current.handlePasswordSubmit())
    expect(result.current.currentPasswordError).toBe(
      enSettings.security.password.errors.currentRequired
    )
    expect(result.current.passwordError).toBe(enSettings.security.password.errors.newRequired)

    fillValidPasswords(result)
    await act(() => result.current.handlePasswordSubmit())

    expect(result.current.currentPasswordError).toBeNull()
    expect(result.current.passwordError).toBeNull()
  })

  it("clears active password errors when switching accounts", async () => {
    const { result, rerender } = await renderPasswordChange()

    await act(() => result.current.handlePasswordSubmit())
    expect(result.current.currentPasswordError).toBe(
      enSettings.security.password.errors.currentRequired
    )
    expect(result.current.passwordError).toBe(enSettings.security.password.errors.newRequired)

    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()

    expect(result.current.currentPasswordError).toBeNull()
    expect(result.current.passwordError).toBeNull()
  })

  it("clears in-progress password fields when switching accounts or rotating the browser session", async () => {
    const { result, rerender } = await renderPasswordChange()
    const nextDraftValue = ["Example", "Pass", "1!"].join("-")

    act(() => {
      result.current.setCurrentPasswordValue(CURRENT_PASSWORD)
      result.current.setNewPasswordValue(nextDraftValue)
      result.current.setConfirmPasswordValue(nextDraftValue)
    })
    expect(result.current.currentPasswordValue).toBe(CURRENT_PASSWORD)
    expect(result.current.newPasswordValue).toBe(nextDraftValue)
    expect(result.current.confirmPasswordValue).toBe(nextDraftValue)

    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()

    expect(result.current.currentPasswordValue).toBe("")
    expect(result.current.newPasswordValue).toBe("")
    expect(result.current.confirmPasswordValue).toBe("")
  })

  it("ignores non-object entries in validation detail arrays without throwing", async () => {
    mocks.post.mockRejectedValueOnce(
      createAxiosError(422, { detail: ["unstructured text", { msg: "Too common" }] })
    )
    const { result, setSnackbar } = await renderPasswordChange()
    fillValidPasswords(result)

    await act(() => result.current.handlePasswordSubmit())

    expect(result.current.passwordError).toBe("Too common")
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: "Too common",
      severity: "error",
    })
  })

  it("clears the form and invalidates sessions when a response omits data", async () => {
    mocks.post.mockResolvedValueOnce({ data: undefined })
    const { result, setSnackbar } = await renderPasswordChange()
    fillValidPasswords(result)

    await act(() => result.current.handlePasswordSubmit())

    expect(setSnackbar).not.toHaveBeenCalled()
    expect(result.current.passwordError).toBeNull()
    expect(result.current.currentPasswordValue).toBe("")
    expect(result.current.newPasswordValue).toBe("")
    expect(result.current.confirmPasswordValue).toBe("")
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: sessionsQueryKey })
  })

  it("does not replay a step-up password change after the original account lifetime ends and returns", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      replayStepUp = action
    })
    mocks.post
      .mockRejectedValueOnce(createAxiosError(428, {}))
      .mockResolvedValueOnce({ data: { ok: true, revoked_sessions: 1 } })
    const { result, rerender } = await renderPasswordChange(openStepUpFor)
    fillValidPasswords(result)

    await act(() => result.current.handlePasswordSubmit())
    expect(openStepUpFor).toHaveBeenCalledOnce()

    mocks.user = null
    rerender()
    mocks.user = account("user-1")
    rerender()

    await act(async () => {
      await replayStepUp?.()
    })

    expect(mocks.post).toHaveBeenCalledOnce()
  })

  it("surfaces a repeated 428 during step-up replay as an error without reopening step-up", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      replayStepUp = action
    })
    mocks.post.mockRejectedValue(createAxiosError(428, {}))
    const { result, setSnackbar } = await renderPasswordChange(openStepUpFor)
    fillValidPasswords(result)

    await act(() => result.current.handlePasswordSubmit())
    expect(openStepUpFor).toHaveBeenCalledOnce()

    await act(async () => {
      await replayStepUp?.()
    })

    expect(openStepUpFor).toHaveBeenCalledOnce()
    expect(mocks.post).toHaveBeenCalledTimes(2)
    expect(result.current.passwordError).toBe(enSettings.security.password.failed)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.password.failed,
      severity: "error",
    })
  })
})
