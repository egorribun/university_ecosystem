import { act, render, renderHook } from "@testing-library/react"
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios"
import { createStrictI18n as createStrictI18nFromBundles } from "@/tests/helpers/lazyI18n"
import { useLayoutEffect, useRef, type PropsWithChildren } from "react"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import ruSettings from "@/i18n/locales/ru/settings.json"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { MfaMethodChallenge } from "@/types/Mfa"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  user: null as User | null,
  loading: false,
  setUser: vi.fn(),
  cancelQueries: vi.fn(),
  fetchQuery: vi.fn(),
  startEmailVerification: vi.fn(),
  startEmailMfaEnablement: vi.fn(),
  resendEmailMfaChallenge: vi.fn(),
  verifyMfaChallenge: vi.fn(),
  disableEmailMfa: vi.fn(),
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
  startEmailVerification: mocks.startEmailVerification,
  startEmailMfaEnablement: mocks.startEmailMfaEnablement,
  resendEmailMfaChallenge: mocks.resendEmailMfaChallenge,
  verifyMfaChallenge: mocks.verifyMfaChallenge,
  disableEmailMfa: mocks.disableEmailMfa,
}))

vi.mock("@/hooks/auth/useProfileSync", () => ({
  currentUserQueryKey: ["users", "me"],
  fetchCurrentUser: vi.fn(),
}))

import { useEmailMfa } from "../useEmailMfa"
import { deferred } from "@/tests/helpers/testHarness"

const account = (id: string, overrides: Partial<User> = {}): User => ({
  id,
  email: `${id}@example.test`,
  is_active: true,
  email_verified_at: "2026-08-01T00:00:00Z",
  email_mfa_enabled_at: null,
  ...overrides,
})

const challengeA: MfaMethodChallenge = {
  method: "email_otp",
  challenge_token: "challenge-token-a",
  challenge_expires_at: "2026-08-25T16:00:00Z",
  delivery_hint: "a***@example.test",
  resend_available_at: "2026-08-25T15:59:00Z",
}

const challengeB: MfaMethodChallenge = {
  ...challengeA,
  challenge_token: "challenge-token-b",
  delivery_hint: "b***@example.test",
}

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

function createStrictI18n(language: "en" | "ru" = "en") {
  return createStrictI18nFromBundles(
    {
      en: { settings: enSettings, common: enCommon },
      ru: { settings: ruSettings, common: ruCommon },
    },
    language
  )
}

async function renderEmailMfa(
  options: {
    language?: "en" | "ru"
    openStepUpFor?: (action: () => Promise<void>) => void
  } = {}
) {
  const { i18n, failedNamespaces } = createStrictI18n(options.language ?? "en")
  const setSnackbar = vi.fn()
  const openStepUpFor = options.openStepUpFor ?? vi.fn()
  const wrapper = ({ children }: PropsWithChildren) => (
    <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
  )
  const hook = renderHook(() => useEmailMfa({ setSnackbar, openStepUpFor }), { wrapper })
  return { ...hook, i18n, failedNamespaces, setSnackbar, openStepUpFor }
}

beforeEach(() => {
  vi.resetAllMocks()
  rotateBrowserSession()
  mocks.user = account("user-1")
  mocks.loading = false
  mocks.cancelQueries.mockResolvedValue(undefined)
  mocks.fetchQuery.mockResolvedValue(
    account("user-1", { email_mfa_enabled_at: "2026-08-25T16:00:00Z" })
  )
  mocks.startEmailMfaEnablement.mockResolvedValue(challengeA)
  mocks.startEmailVerification.mockResolvedValue(challengeA)
  mocks.resendEmailMfaChallenge.mockResolvedValue({
    ...challengeA,
    challenge_token: "rotated-token-a",
  })
  mocks.verifyMfaChallenge.mockResolvedValue({})
  mocks.disableEmailMfa.mockResolvedValue({ disabled: true })
})

describe("useEmailMfa edge cases", () => {
  it("loads required translation namespaces on demand and reports localized resend and confirm feedback", async () => {
    const { result, setSnackbar, failedNamespaces } = await renderEmailMfa()

    await act(() => result.current.handleStartEmailMfa())
    await act(() => result.current.handleResendEmailMfa())

    expect(failedNamespaces).toEqual([])
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.snackbar.emailMfaResent,
      severity: "success",
    })

    mocks.resendEmailMfaChallenge.mockRejectedValueOnce(new Error("offline"))
    await act(() => result.current.handleResendEmailMfa())

    expect(result.current.emailMfaError).toBe(enSettings.security.snackbar.emailMfaResendFailed)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.snackbar.emailMfaResendFailed,
      severity: "error",
    })

    mocks.verifyMfaChallenge.mockRejectedValueOnce(new Error("offline"))
    await act(() => result.current.handleConfirmEmailMfa("123456"))

    expect(result.current.emailMfaError).toBe(enSettings.security.snackbar.emailMfaConfirmFailed)
    expect(failedNamespaces).toEqual([])
  })

  it("uses the updated Russian fallback message after switching interface language", async () => {
    const { result, i18n, setSnackbar, failedNamespaces } = await renderEmailMfa({
      language: "en",
    })

    await act(async () => {
      await i18n.changeLanguage("ru")
    })

    mocks.startEmailMfaEnablement.mockRejectedValueOnce(new Error("offline"))
    await act(() => result.current.handleStartEmailMfa())

    expect(failedNamespaces).toEqual([])
    expect(result.current.emailMfaError).toBe(ruSettings.security.snackbar.emailMfaStartFailed)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: ruSettings.security.snackbar.emailMfaStartFailed,
      severity: "error",
    })
  })

  it("commits email MFA controls as enabled before passive effects run", async () => {
    const { i18n, failedNamespaces } = createStrictI18n("en")
    let initialDisabled: boolean | undefined

    function EmailMfaHarness() {
      const { emailMfaBusy } = useEmailMfa({ setSnackbar: vi.fn(), openStepUpFor: vi.fn() })
      const buttonRef = useRef<HTMLButtonElement>(null)
      const capturedRef = useRef(false)
      useLayoutEffect(() => {
        if (!capturedRef.current && buttonRef.current) {
          capturedRef.current = true
          initialDisabled = buttonRef.current.disabled
        }
      }, [])
      return (
        <button ref={buttonRef} type="button" disabled={emailMfaBusy}>
          Enable email codes
        </button>
      )
    }

    render(
      <I18nextProvider i18n={i18n}>
        <EmailMfaHarness />
      </I18nextProvider>
    )

    expect(initialDisabled).toBe(false)
    expect(failedNamespaces).toEqual([])
  })

  it("clears a prior error at the start of start, resend, and confirm attempts", async () => {
    const { result } = await renderEmailMfa()

    mocks.startEmailMfaEnablement.mockRejectedValueOnce(
      createAxiosError(400, { detail: "Start blocked" })
    )
    await act(() => result.current.handleStartEmailMfa())
    expect(result.current.emailMfaError).toBe("Start blocked")

    await act(() => result.current.handleStartEmailMfa())
    expect(result.current.emailMfaError).toBeNull()

    mocks.verifyMfaChallenge.mockRejectedValueOnce(createAxiosError(400, { detail: "Wrong code" }))
    await act(() => result.current.handleConfirmEmailMfa("000000"))
    expect(result.current.emailMfaError).toBe("Wrong code")

    await act(() => result.current.handleResendEmailMfa())
    expect(result.current.emailMfaError).toBeNull()

    mocks.verifyMfaChallenge.mockRejectedValueOnce(
      createAxiosError(400, { detail: "Expired code" })
    )
    await act(() => result.current.handleConfirmEmailMfa("111111"))
    expect(result.current.emailMfaError).toBe("Expired code")

    await act(() => result.current.handleConfirmEmailMfa("123456"))
    expect(result.current.emailMfaError).toBeNull()
  })

  it("clears an active email MFA error when switching accounts", async () => {
    const { result, rerender } = await renderEmailMfa()

    mocks.startEmailMfaEnablement.mockRejectedValueOnce(
      createAxiosError(400, { detail: "Email blocked" })
    )
    await act(() => result.current.handleStartEmailMfa())
    expect(result.current.emailMfaError).toBe("Email blocked")

    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()

    expect(result.current.emailMfaError).toBeNull()
  })

  it("surfaces a repeated 428 during step-up replay as an error without reopening step-up", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      replayStepUp = action
    })
    mocks.startEmailMfaEnablement.mockRejectedValue(
      createAxiosError(428, { detail: "Step-up still required" })
    )
    const { result, setSnackbar } = await renderEmailMfa({ openStepUpFor })

    await act(() => result.current.handleStartEmailMfa())
    expect(openStepUpFor).toHaveBeenCalledOnce()

    await act(async () => {
      await replayStepUp?.()
    })

    expect(openStepUpFor).toHaveBeenCalledOnce()
    expect(mocks.startEmailMfaEnablement).toHaveBeenCalledTimes(2)
    expect(result.current.emailMfaError).toBe("Step-up still required")
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: "Step-up still required",
      severity: "error",
    })
  })

  it("does not replay a step-up start action after the account unmounts its lifetime and returns", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      replayStepUp = action
    })
    mocks.startEmailMfaEnablement
      .mockRejectedValueOnce(createAxiosError(428, { detail: "Step-up required" }))
      .mockResolvedValueOnce(challengeA)
    const { result, rerender } = await renderEmailMfa({ openStepUpFor })

    await act(() => result.current.handleStartEmailMfa())
    expect(openStepUpFor).toHaveBeenCalledOnce()

    mocks.user = null
    rerender()
    mocks.user = account("user-1")
    rerender()

    await act(async () => {
      await replayStepUp?.()
    })

    expect(mocks.startEmailMfaEnablement).toHaveBeenCalledOnce()
    expect(result.current.emailChallenge).toBeNull()
  })

  it("preserves a new account's active challenge and busy state when a stale confirmation resolves", async () => {
    const pendingVerifyA = deferred<Record<string, never>>()
    const pendingResendB = deferred<MfaMethodChallenge>()
    mocks.verifyMfaChallenge.mockReturnValueOnce(pendingVerifyA.promise)
    mocks.startEmailMfaEnablement
      .mockResolvedValueOnce(challengeA)
      .mockResolvedValueOnce(challengeB)
    mocks.resendEmailMfaChallenge.mockReturnValueOnce(pendingResendB.promise)
    const { result, rerender } = await renderEmailMfa()

    await act(() => result.current.handleStartEmailMfa())
    let confirmA!: Promise<void>
    act(() => {
      confirmA = result.current.handleConfirmEmailMfa("123456")
    })
    expect(result.current.emailMfaBusy).toBe(true)

    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()

    await act(() => result.current.handleStartEmailMfa())
    expect(result.current.emailChallenge).toEqual(challengeB)

    let resendB!: Promise<void>
    act(() => {
      resendB = result.current.handleResendEmailMfa()
    })
    expect(result.current.emailMfaBusy).toBe(true)

    try {
      await act(async () => {
        pendingVerifyA.resolve({})
        await confirmA
      })

      expect(result.current.emailChallenge).toEqual(challengeB)
      expect(result.current.emailMfaBusy).toBe(true)
    } finally {
      await act(async () => {
        pendingResendB.resolve({ ...challengeB, challenge_token: "rotated-token-b" })
        await resendB
      })
    }

    expect(result.current.emailMfaBusy).toBe(false)
  })

  it("keeps a new account busy when a stale resend request settles", async () => {
    const pendingResendA = deferred<MfaMethodChallenge>()
    const pendingStartB = deferred<MfaMethodChallenge>()
    mocks.startEmailMfaEnablement
      .mockResolvedValueOnce(challengeA)
      .mockReturnValueOnce(pendingStartB.promise)
    mocks.resendEmailMfaChallenge.mockReturnValueOnce(pendingResendA.promise)
    const { result, rerender } = await renderEmailMfa()

    await act(() => result.current.handleStartEmailMfa())
    let resendA!: Promise<void>
    act(() => {
      resendA = result.current.handleResendEmailMfa()
    })
    expect(result.current.emailMfaBusy).toBe(true)

    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()

    let startB!: Promise<void>
    act(() => {
      startB = result.current.handleStartEmailMfa()
    })
    expect(result.current.emailMfaBusy).toBe(true)

    try {
      await act(async () => {
        pendingResendA.resolve({ ...challengeA, challenge_token: "rotated-token-a" })
        await resendA
      })

      expect(result.current.emailMfaBusy).toBe(true)
    } finally {
      await act(async () => {
        pendingStartB.resolve(challengeB)
        await startB
      })
    }

    expect(result.current.emailMfaBusy).toBe(false)
  })

  it("tracks busy state through step-up disable and clears busy once finished", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      replayStepUp = action
    })
    const pendingDisable = deferred<{ disabled: boolean }>()
    mocks.disableEmailMfa.mockReturnValueOnce(pendingDisable.promise)
    const { result, setSnackbar } = await renderEmailMfa({ openStepUpFor })

    act(() => result.current.handleDisableEmailMfa())
    expect(openStepUpFor).toHaveBeenCalledOnce()

    let disablePromise!: Promise<void>
    act(() => {
      disablePromise = replayStepUp!()
    })
    expect(result.current.emailMfaBusy).toBe(true)

    await act(async () => {
      pendingDisable.resolve({ disabled: true })
      await disablePromise
    })

    expect(result.current.emailMfaBusy).toBe(false)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.snackbar.emailMfaDisabled,
      severity: "success",
    })
  })

  it("keeps a new account busy when a stale disable request settles", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      replayStepUp = action
    })
    const pendingDisableA = deferred<{ disabled: boolean }>()
    const pendingStartB = deferred<MfaMethodChallenge>()
    mocks.disableEmailMfa.mockReturnValueOnce(pendingDisableA.promise)
    mocks.startEmailMfaEnablement.mockReturnValueOnce(pendingStartB.promise)
    const { result, rerender } = await renderEmailMfa({ openStepUpFor })

    act(() => result.current.handleDisableEmailMfa())
    let disableA!: Promise<void>
    act(() => {
      disableA = replayStepUp!()
    })
    expect(result.current.emailMfaBusy).toBe(true)

    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()

    let startB!: Promise<void>
    act(() => {
      startB = result.current.handleStartEmailMfa()
    })
    expect(result.current.emailMfaBusy).toBe(true)

    try {
      await act(async () => {
        pendingDisableA.resolve({ disabled: true })
        await disableA
      })

      expect(result.current.emailMfaBusy).toBe(true)
    } finally {
      await act(async () => {
        pendingStartB.resolve(challengeB)
        await startB
      })
    }

    expect(result.current.emailMfaBusy).toBe(false)
  })

  it("does not disable email MFA when the session changed before the step-up replay", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      replayStepUp = action
    })
    const { result, rerender } = await renderEmailMfa({ openStepUpFor })

    act(() => result.current.handleDisableEmailMfa())
    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()
    await act(async () => {
      await replayStepUp!()
    })

    expect(mocks.disableEmailMfa).not.toHaveBeenCalled()
    expect(result.current.emailMfaBusy).toBe(false)
  })
})
