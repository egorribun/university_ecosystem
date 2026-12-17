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
  setUser: vi.fn(),
  cancelQueries: vi.fn(),
  fetchQuery: vi.fn(),
  generateRecoveryCodes: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, loading: mocks.loading, setUser: mocks.setUser }),
}))

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({
    cancelQueries: mocks.cancelQueries,
    fetchQuery: mocks.fetchQuery,
  }),
}))

vi.mock("@/api/mfa", () => ({
  generateRecoveryCodes: mocks.generateRecoveryCodes,
}))

vi.mock("@/hooks/auth/useProfileSync", () => ({
  currentUserQueryKey: ["users", "me"],
  fetchCurrentUser: vi.fn(),
}))

import { useRecoveryCodes } from "../useRecoveryCodes"

const CODES_A = ["AAAA-BBBB-CCCC-DDDD", "1111-2222-3333-4444"]
const CODES_B = ["EEEE-FFFF-GGGG-HHHH"]

const account = (id: string, recoveryCodesLeft = 4): User => ({
  id,
  email: `${id}@example.test`,
  is_active: true,
  recovery_codes_left: recoveryCodesLeft,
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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function createStrictI18n() {
  return createStrictI18nFromBundles({ en: { settings: enSettings } })
}

async function renderRecoveryCodes(openStepUpFor: (action: () => Promise<void>) => void = vi.fn()) {
  const { i18n, failedNamespaces } = await createStrictI18n()
  const setSnackbar = vi.fn()
  const wrapper = ({ children }: PropsWithChildren) => (
    <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
  )
  const hook = renderHook(() => useRecoveryCodes({ setSnackbar, openStepUpFor }), { wrapper })
  return { ...hook, i18n, failedNamespaces, setSnackbar, openStepUpFor }
}

beforeEach(() => {
  vi.resetAllMocks()
  rotateBrowserSession()
  mocks.user = account("user-1")
  mocks.loading = false
  mocks.cancelQueries.mockResolvedValue(undefined)
  mocks.fetchQuery.mockResolvedValue(account("user-1", 10))
  mocks.generateRecoveryCodes.mockResolvedValue({ codes: CODES_A })
})

describe("useRecoveryCodes edge cases", () => {
  it("loads the settings namespace on demand without failures and announces generated codes", async () => {
    const { result, setSnackbar, failedNamespaces } = await renderRecoveryCodes()

    await act(() => result.current.handleGenerateRecoveryCodes())

    expect(failedNamespaces).toEqual([])
    expect(result.current.recoveryCodes).toEqual(CODES_A)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.recovery.snackbar.generated,
      severity: "success",
    })
  })

  it("commits the generate control enabled before passive effects run", async () => {
    const { i18n, failedNamespaces } = await createStrictI18n()
    let initialDisabled: boolean | undefined

    function RecoveryHarness() {
      const { recoveryBusy } = useRecoveryCodes({ setSnackbar: vi.fn(), openStepUpFor: vi.fn() })
      const buttonRef = useRef<HTMLButtonElement>(null)
      const capturedRef = useRef(false)

      useLayoutEffect(() => {
        if (!capturedRef.current && buttonRef.current) {
          capturedRef.current = true
          initialDisabled = buttonRef.current.disabled
        }
      }, [])

      return (
        <button ref={buttonRef} type="button" disabled={recoveryBusy}>
          Generate codes
        </button>
      )
    }

    render(
      <I18nextProvider i18n={i18n}>
        <RecoveryHarness />
      </I18nextProvider>
    )

    expect(initialDisabled).toBe(false)
    expect(failedNamespaces).toEqual([])
  })

  it("resets generated codes, errors, and busy state when switching accounts", async () => {
    const { result, rerender } = await renderRecoveryCodes()

    await act(() => result.current.handleGenerateRecoveryCodes())
    expect(result.current.recoveryCodes).toEqual(CODES_A)

    mocks.generateRecoveryCodes.mockRejectedValueOnce(
      createAxiosError(429, { detail: "Too many requests" })
    )
    await act(() => result.current.handleGenerateRecoveryCodes())
    expect(result.current.recoveryError).toBe("Too many requests")

    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()

    expect(result.current.recoveryCodes).toBeNull()
    expect(result.current.recoveryError).toBeNull()
    expect(result.current.recoveryBusy).toBe(false)
  })

  it("clears a prior generation error when retrying recovery code generation", async () => {
    mocks.generateRecoveryCodes
      .mockRejectedValueOnce(createAxiosError(429, { detail: "Too many requests" }))
      .mockResolvedValueOnce({ codes: CODES_A })
    const { result } = await renderRecoveryCodes()

    await act(() => result.current.handleGenerateRecoveryCodes())
    expect(result.current.recoveryError).toBe("Too many requests")

    await act(() => result.current.handleGenerateRecoveryCodes())
    expect(result.current.recoveryError).toBeNull()
    expect(result.current.recoveryCodes).toEqual(CODES_A)
  })

  it("does not replay a step-up generation after the original account lifetime ends and returns", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      replayStepUp = action
    })
    mocks.generateRecoveryCodes
      .mockRejectedValueOnce(createAxiosError(428, { detail: "Step-up required" }))
      .mockResolvedValueOnce({ codes: CODES_A })
    const { result, rerender } = await renderRecoveryCodes(openStepUpFor)

    await act(() => result.current.handleGenerateRecoveryCodes())
    expect(openStepUpFor).toHaveBeenCalledOnce()

    mocks.user = null
    rerender()
    mocks.user = account("user-1")
    rerender()

    await act(async () => {
      await replayStepUp?.()
    })

    expect(mocks.generateRecoveryCodes).toHaveBeenCalledOnce()
    expect(result.current.recoveryCodes).toBeNull()
  })

  it("surfaces a repeated 428 during step-up replay as an error without reopening step-up", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      replayStepUp = action
    })
    mocks.generateRecoveryCodes.mockRejectedValue(
      createAxiosError(428, { detail: "Step-up still required" })
    )
    const { result, setSnackbar } = await renderRecoveryCodes(openStepUpFor)

    await act(() => result.current.handleGenerateRecoveryCodes())
    expect(openStepUpFor).toHaveBeenCalledOnce()

    await act(async () => {
      await replayStepUp?.()
    })

    expect(openStepUpFor).toHaveBeenCalledOnce()
    expect(mocks.generateRecoveryCodes).toHaveBeenCalledTimes(2)
    expect(result.current.recoveryError).toBe("Step-up still required")
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: "Step-up still required",
      severity: "error",
    })
  })

  it("keeps the active account busy when a stale account generation request settles", async () => {
    const pendingA = deferred<{ codes: string[] }>()
    const pendingB = deferred<{ codes: string[] }>()
    mocks.generateRecoveryCodes
      .mockReturnValueOnce(pendingA.promise)
      .mockReturnValueOnce(pendingB.promise)
    mocks.fetchQuery.mockResolvedValue(account("user-2", 10))
    const { result, rerender } = await renderRecoveryCodes()

    let generateA!: Promise<void>
    act(() => {
      generateA = result.current.handleGenerateRecoveryCodes()
    })
    expect(result.current.recoveryBusy).toBe(true)

    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()
    expect(result.current.recoveryBusy).toBe(false)

    let generateB!: Promise<void>
    act(() => {
      generateB = result.current.handleGenerateRecoveryCodes()
    })
    expect(result.current.recoveryBusy).toBe(true)

    try {
      await act(async () => {
        pendingA.resolve({ codes: CODES_A })
        await generateA
      })

      expect(result.current.recoveryBusy).toBe(true)
      expect(result.current.recoveryCodes).toBeNull()
    } finally {
      await act(async () => {
        pendingB.resolve({ codes: CODES_B })
        await generateB
      })
    }

    expect(result.current.recoveryBusy).toBe(false)
    expect(result.current.recoveryCodes).toEqual(CODES_B)
  })
})
