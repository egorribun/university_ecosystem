import { act, render, renderHook, waitFor } from "@testing-library/react"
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
  endExpiredSession: vi.fn(),
  cancelQueries: vi.fn(),
  fetchQuery: vi.fn(),
  startEmailVerification: vi.fn(),
  startEmailMfaEnablement: vi.fn(),
  resendEmailMfaChallenge: vi.fn(),
  verifyMfaChallenge: vi.fn(),
  disableEmailMfa: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: mocks.user,
    loading: mocks.loading,
    setUser: mocks.setUser,
    endExpiredSession: mocks.endExpiredSession,
  }),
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

const SESSION_GENERATION_KEY = "ecosystem.session.generation.v1"

function withOtherTabSession(run: () => Promise<void> | void) {
  const previous = localStorage.getItem(SESSION_GENERATION_KEY)
  localStorage.setItem(SESSION_GENERATION_KEY, JSON.stringify({ nonce: "other-tab", hash: null }))
  const restore = () => {
    if (previous === null) localStorage.removeItem(SESSION_GENERATION_KEY)
    else localStorage.setItem(SESSION_GENERATION_KEY, previous)
  }
  try {
    const result = run()
    if (result instanceof Promise) return result.finally(restore)
    restore()
    return result
  } catch (error) {
    restore()
    throw error
  }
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

  it("reports emailMfaEnabled and emailVerified flags from user timestamps", async () => {
    mocks.user = account("user-1", {
      email_verified_at: "2026-08-01T00:00:00Z",
      email_mfa_enabled_at: "2026-08-02T00:00:00Z",
    })
    const { result, rerender } = await renderEmailMfa()
    expect(result.current.emailVerified).toBe(true)
    expect(result.current.emailMfaEnabled).toBe(true)

    mocks.user = account("user-1", {
      email_verified_at: "2026-08-01T00:00:00Z",
      email_mfa_enabled_at: null,
    })
    rerender()
    expect(result.current.emailVerified).toBe(true)
    expect(result.current.emailMfaEnabled).toBe(false)

    mocks.user = account("user-1", {
      email_verified_at: null,
      email_mfa_enabled_at: null,
    })
    rerender()
    expect(result.current.emailVerified).toBe(false)
    expect(result.current.emailMfaEnabled).toBe(false)

    mocks.user = null
    rerender()
    expect(result.current.emailVerified).toBe(false)
    expect(result.current.emailMfaEnabled).toBe(false)
  })

  it("starts email verification for an unverified user and confirms with the verified message", async () => {
    mocks.user = account("user-1", { email_verified_at: null })
    const refreshed = account("user-1", { email_verified_at: "2026-08-25T16:00:00Z" })
    mocks.fetchQuery.mockResolvedValueOnce(refreshed)
    const { result, setSnackbar } = await renderEmailMfa()

    await act(() => result.current.handleStartEmailMfa())
    expect(mocks.startEmailVerification).toHaveBeenCalledOnce()
    expect(mocks.startEmailMfaEnablement).not.toHaveBeenCalled()
    expect(result.current.emailChallenge).toEqual(challengeA)

    await act(() => result.current.handleConfirmEmailMfa("654321"))
    expect(mocks.verifyMfaChallenge).toHaveBeenCalledWith({
      method: "email_otp",
      code: "654321",
      challenge_token: challengeA.challenge_token,
    })
    expect(mocks.setUser).toHaveBeenCalledWith(refreshed)
    expect(result.current.emailChallenge).toBeNull()
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.snackbar.emailVerified,
      severity: "success",
    })
  })

  it("starts enablement for a verified user and confirms with the enabled message", async () => {
    const refreshed = account("user-1", { email_mfa_enabled_at: "2026-08-25T16:00:00Z" })
    mocks.fetchQuery.mockResolvedValueOnce(refreshed)
    const { result, setSnackbar } = await renderEmailMfa()

    await act(() => result.current.handleStartEmailMfa())
    expect(mocks.startEmailMfaEnablement).toHaveBeenCalledOnce()
    expect(mocks.startEmailVerification).not.toHaveBeenCalled()

    await act(() => result.current.handleConfirmEmailMfa("123456"))
    expect(mocks.setUser).toHaveBeenCalledWith(refreshed)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.snackbar.emailMfaEnabled,
      severity: "success",
    })
  })

  it("sends the rotated challenge token when confirming after a resend", async () => {
    const { result } = await renderEmailMfa()

    await act(() => result.current.handleStartEmailMfa())
    await act(() => result.current.handleResendEmailMfa())
    await act(() => result.current.handleConfirmEmailMfa("222333"))

    expect(mocks.resendEmailMfaChallenge).toHaveBeenCalledWith(challengeA.challenge_token)
    expect(mocks.verifyMfaChallenge).toHaveBeenCalledWith({
      method: "email_otp",
      code: "222333",
      challenge_token: "rotated-token-a",
    })
  })

  it("clears both the challenge and error on cancel and ignores account-switched challenge state", async () => {
    const { result, rerender } = await renderEmailMfa()

    await act(() => result.current.handleStartEmailMfa())
    mocks.verifyMfaChallenge.mockRejectedValueOnce(createAxiosError(400, { detail: "Bad code" }))
    await act(() => result.current.handleConfirmEmailMfa("000000"))
    expect(result.current.emailChallenge).toEqual(challengeA)
    expect(result.current.emailMfaError).toBe("Bad code")

    act(() => result.current.handleCancelEmailMfa())
    expect(result.current.emailChallenge).toBeNull()
    expect(result.current.emailMfaError).toBeNull()

    await act(() => result.current.handleStartEmailMfa())
    expect(result.current.emailChallenge).toEqual(challengeA)
    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()
    expect(result.current.emailChallenge).toBeNull()
  })

  it("ends the expired session without setting an error on 401 or session-revoked 403", async () => {
    const { result, setSnackbar } = await renderEmailMfa()
    await act(() => result.current.handleStartEmailMfa())

    mocks.verifyMfaChallenge.mockRejectedValueOnce(createAxiosError(401, { detail: "Expired" }))
    await act(() => result.current.handleConfirmEmailMfa("123456"))
    expect(mocks.endExpiredSession).toHaveBeenCalledTimes(1)
    expect(result.current.emailMfaError).toBeNull()
    expect(result.current.emailMfaBusy).toBe(false)
    expect(setSnackbar).not.toHaveBeenCalled()

    mocks.verifyMfaChallenge.mockRejectedValueOnce(
      createAxiosError(403, { type: "https://api.university.edu/probs/session-revoked" })
    )
    await act(() => result.current.handleConfirmEmailMfa("123456"))
    expect(mocks.endExpiredSession).toHaveBeenCalledTimes(2)
    expect(result.current.emailMfaError).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()

    mocks.verifyMfaChallenge.mockRejectedValueOnce(createAxiosError(403, { detail: "Forbidden" }))
    await act(() => result.current.handleConfirmEmailMfa("123456"))
    expect(mocks.endExpiredSession).toHaveBeenCalledTimes(2)
    expect(result.current.emailMfaError).toBe("Forbidden")

    mocks.resendEmailMfaChallenge.mockRejectedValueOnce(
      createAxiosError(401, { detail: "Expired" })
    )
    await act(() => result.current.handleResendEmailMfa())
    expect(mocks.endExpiredSession).toHaveBeenCalledTimes(3)
    expect(result.current.emailMfaError).toBeNull()
    expect(result.current.emailMfaBusy).toBe(false)
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("ignores confirm and resend without a challenge, and ignores all actions when busy or stale", async () => {
    const pendingStart = deferred<MfaMethodChallenge>()
    const openStepUpFor = vi.fn()
    const { result } = await renderEmailMfa({ openStepUpFor })

    await act(() => result.current.handleConfirmEmailMfa("123456"))
    await act(() => result.current.handleResendEmailMfa())
    expect(mocks.verifyMfaChallenge).not.toHaveBeenCalled()
    expect(mocks.resendEmailMfaChallenge).not.toHaveBeenCalled()

    await withOtherTabSession(async () => {
      await act(() => result.current.handleStartEmailMfa())
      act(() => result.current.handleDisableEmailMfa())
    })
    expect(mocks.startEmailMfaEnablement).not.toHaveBeenCalled()
    expect(openStepUpFor).not.toHaveBeenCalled()

    await act(() => result.current.handleStartEmailMfa())
    await withOtherTabSession(async () => {
      await act(() => result.current.handleConfirmEmailMfa("123456"))
      await act(() => result.current.handleResendEmailMfa())
    })
    expect(mocks.verifyMfaChallenge).not.toHaveBeenCalled()
    expect(mocks.resendEmailMfaChallenge).not.toHaveBeenCalled()

    mocks.startEmailMfaEnablement.mockReturnValueOnce(pendingStart.promise)
    let startOp!: Promise<void>
    act(() => {
      startOp = result.current.handleStartEmailMfa()
    })
    expect(result.current.emailMfaBusy).toBe(true)
    await act(() => result.current.handleStartEmailMfa())
    await act(() => result.current.handleConfirmEmailMfa("123456"))
    await act(() => result.current.handleResendEmailMfa())
    act(() => result.current.handleDisableEmailMfa())
    expect(mocks.startEmailMfaEnablement).toHaveBeenCalledTimes(2)
    expect(mocks.verifyMfaChallenge).not.toHaveBeenCalled()
    expect(mocks.resendEmailMfaChallenge).not.toHaveBeenCalled()
    expect(openStepUpFor).not.toHaveBeenCalled()

    await act(async () => {
      pendingStart.resolve(challengeA)
      await startOp
    })
    expect(result.current.emailMfaBusy).toBe(false)
  })

  it.each([
    ["confirm", "null"],
    ["confirm", "rejected"],
    ["disable", "null"],
    ["disable", "rejected"],
  ] as const)(
    "warns when refreshing the user after %s returns %s",
    async (action, refreshOutcome) => {
      let replayStepUp: (() => Promise<void>) | undefined
      const openStepUpFor = vi.fn((fn: () => Promise<void>) => {
        replayStepUp = fn
      })
      const { result, setSnackbar } = await renderEmailMfa({ openStepUpFor })

      if (action === "confirm") {
        await act(() => result.current.handleStartEmailMfa())
      }
      if (refreshOutcome === "null") mocks.fetchQuery.mockResolvedValueOnce(null)
      else mocks.fetchQuery.mockRejectedValueOnce(new Error("refresh failed"))

      await act(async () => {
        if (action === "confirm") {
          await result.current.handleConfirmEmailMfa("123456")
        } else {
          result.current.handleDisableEmailMfa()
          await replayStepUp?.()
        }
      })

      expect(result.current.emailMfaBusy).toBe(false)
      if (action === "confirm") expect(result.current.emailChallenge).toBeNull()
      expect(setSnackbar).toHaveBeenLastCalledWith({
        text: enSettings.security.snackbar.emailMfaSavedRefreshFailed,
        severity: "warning",
      })
    }
  )

  it("reports disable failure with API detail or localized fallback", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((fn: () => Promise<void>) => {
      replayStepUp = fn
    })
    const { result, setSnackbar } = await renderEmailMfa({ openStepUpFor })

    mocks.disableEmailMfa.mockRejectedValueOnce(createAxiosError(400, { detail: "Cannot disable" }))
    await act(async () => {
      result.current.handleDisableEmailMfa()
      await replayStepUp?.()
    })
    expect(result.current.emailMfaBusy).toBe(false)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: "Cannot disable",
      severity: "error",
    })

    mocks.disableEmailMfa.mockRejectedValueOnce(new Error("offline"))
    await act(async () => {
      result.current.handleDisableEmailMfa()
      await replayStepUp?.()
    })
    // The second attempt asked for its own step-up and did not replay the first.
    expect(openStepUpFor).toHaveBeenCalledTimes(2)
    expect(result.current.emailMfaBusy).toBe(false)
    expect(setSnackbar).toHaveBeenLastCalledWith({
      text: enSettings.security.snackbar.emailMfaDisableFailed,
      severity: "error",
    })
  })

  it("suppresses stale start, confirm, resend, and disable outcomes after switching accounts", async () => {
    let replayStepUp: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((fn: () => Promise<void>) => {
      replayStepUp = fn
    })
    const { result, rerender, setSnackbar } = await renderEmailMfa({ openStepUpFor })

    // Stale start resolve does not populate the new account's challenge.
    const startResolve = deferred<MfaMethodChallenge>()
    mocks.startEmailMfaEnablement.mockReturnValueOnce(startResolve.promise)
    let op!: Promise<void>
    act(() => {
      op = result.current.handleStartEmailMfa()
    })
    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()
    await act(async () => {
      startResolve.resolve(challengeA)
      await op
    })
    expect(result.current.emailChallenge).toBeNull()

    // Stale start 428 rejection does not open step-up or show an error.
    const start428 = deferred<MfaMethodChallenge>()
    mocks.startEmailMfaEnablement.mockReturnValueOnce(start428.promise)
    act(() => {
      op = result.current.handleStartEmailMfa()
    })
    rotateBrowserSession()
    mocks.user = account("user-3")
    rerender()
    await act(async () => {
      start428.reject(createAxiosError(428, { detail: "Step-up" }))
      await op
    })
    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.emailMfaError).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()

    // Stale confirm 401 rejection does not end the new account's session.
    await act(() => result.current.handleStartEmailMfa())
    const confirm401 = deferred<Record<string, never>>()
    mocks.verifyMfaChallenge.mockReturnValueOnce(confirm401.promise)
    act(() => {
      op = result.current.handleConfirmEmailMfa("123456")
    })
    rotateBrowserSession()
    mocks.user = account("user-4")
    rerender()
    await act(async () => {
      confirm401.reject(createAxiosError(401, { detail: "Expired" }))
      await op
    })
    expect(mocks.endExpiredSession).not.toHaveBeenCalled()
    expect(result.current.emailMfaError).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()

    // Stale resend 401 rejection does not end the new account's session.
    await act(() => result.current.handleStartEmailMfa())
    const resend401 = deferred<MfaMethodChallenge>()
    mocks.resendEmailMfaChallenge.mockReturnValueOnce(resend401.promise)
    act(() => {
      op = result.current.handleResendEmailMfa()
    })
    rotateBrowserSession()
    mocks.user = account("user-5")
    rerender()
    await act(async () => {
      resend401.reject(createAxiosError(401, { detail: "Expired" }))
      await op
    })
    expect(mocks.endExpiredSession).not.toHaveBeenCalled()
    expect(result.current.emailMfaError).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()

    // Stale resend resolve does not overwrite the new account's challenge or show a snackbar.
    await act(() => result.current.handleStartEmailMfa())
    const resendResolve = deferred<MfaMethodChallenge>()
    mocks.resendEmailMfaChallenge.mockReturnValueOnce(resendResolve.promise)
    act(() => {
      op = result.current.handleResendEmailMfa()
    })
    rotateBrowserSession()
    mocks.user = account("user-10")
    rerender()
    await act(async () => {
      resendResolve.resolve({ ...challengeA, challenge_token: "stale-rotated-token" })
      await op
    })
    expect(result.current.emailChallenge).toBeNull()
    expect(setSnackbar).not.toHaveBeenCalled()

    // Stale confirm resolve skips profile refresh and snackbar.
    await act(() => result.current.handleStartEmailMfa())
    const confirmResolve = deferred<Record<string, never>>()
    mocks.verifyMfaChallenge.mockReturnValueOnce(confirmResolve.promise)
    act(() => {
      op = result.current.handleConfirmEmailMfa("123456")
    })
    rotateBrowserSession()
    mocks.user = account("user-6")
    rerender()
    await act(async () => {
      confirmResolve.resolve({})
      await op
    })
    expect(mocks.fetchQuery).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()

    // Stale disable reject suppresses error snackbar.
    const disableReject = deferred<{ disabled: boolean }>()
    mocks.disableEmailMfa.mockReturnValueOnce(disableReject.promise)
    act(() => result.current.handleDisableEmailMfa())
    act(() => {
      op = replayStepUp!()
    })
    rotateBrowserSession()
    mocks.user = account("user-7")
    rerender()
    await act(async () => {
      disableReject.reject(createAxiosError(400, { detail: "Old error" }))
      await op
    })
    expect(setSnackbar).not.toHaveBeenCalled()

    // Stale refresh after disable skips snackbar and setUser.
    const disableRefresh = deferred<User>()
    mocks.fetchQuery.mockReturnValueOnce(disableRefresh.promise)
    act(() => result.current.handleDisableEmailMfa())
    act(() => {
      op = replayStepUp!()
    })
    await waitFor(() => expect(mocks.fetchQuery).toHaveBeenCalledOnce())
    rotateBrowserSession()
    mocks.user = account("user-8")
    rerender()
    await act(async () => {
      disableRefresh.resolve(account("user-7"))
      await op
    })
    expect(mocks.setUser).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()

    // Stale refresh after confirm skips snackbar and setUser.
    await act(() => result.current.handleStartEmailMfa())
    const confirmRefresh = deferred<User>()
    const verifyBeforeRefresh = deferred<Record<string, never>>()
    mocks.verifyMfaChallenge.mockReturnValueOnce(verifyBeforeRefresh.promise)
    mocks.fetchQuery.mockReturnValueOnce(confirmRefresh.promise)
    act(() => {
      op = result.current.handleConfirmEmailMfa("123456")
    })
    await act(async () => {
      verifyBeforeRefresh.resolve({})
      await Promise.resolve()
    })
    await waitFor(() => expect(mocks.fetchQuery).toHaveBeenCalledTimes(2))
    rotateBrowserSession()
    mocks.user = account("user-9")
    rerender()
    await act(async () => {
      confirmRefresh.resolve(account("user-8"))
      await op
    })
    expect(mocks.setUser).not.toHaveBeenCalled()
    expect(setSnackbar).not.toHaveBeenCalled()
  })

  it("ignores a stale start 400 error while keeping the next account busy", async () => {
    const start400 = deferred<MfaMethodChallenge>()
    const activeStart = deferred<MfaMethodChallenge>()
    mocks.startEmailMfaEnablement
      .mockReturnValueOnce(start400.promise)
      .mockReturnValueOnce(activeStart.promise)
    const { result, rerender, setSnackbar } = await renderEmailMfa()

    let obsoleteOp!: Promise<void>
    act(() => {
      obsoleteOp = result.current.handleStartEmailMfa()
    })
    rotateBrowserSession()
    mocks.user = account("user-2")
    rerender()
    let activeOp!: Promise<void>
    act(() => {
      activeOp = result.current.handleStartEmailMfa()
    })
    expect(result.current.emailMfaBusy).toBe(true)

    try {
      await act(async () => {
        start400.reject(createAxiosError(400, { detail: "Stale start failure" }))
        await obsoleteOp
      })
      expect(result.current.emailMfaError).toBeNull()
      expect(setSnackbar).not.toHaveBeenCalled()
      expect(result.current.emailMfaBusy).toBe(true)
    } finally {
      await act(async () => {
        activeStart.resolve(challengeB)
        await activeOp
      })
    }
    expect(result.current.emailMfaBusy).toBe(false)
  })
})
