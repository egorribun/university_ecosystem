import { Suspense, useLayoutEffect, useRef, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import {
  createLazyI18n,
  createSyncI18n,
  SUSPENDING_LAZY_I18N,
} from "@/tests/__tests__/lazyI18n.helper"
import type { SetSnackbar } from "@/pages/settings/types"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { MfaTotpEnrollment, TotpEnrollmentStart } from "@/types/Mfa"
import type { User } from "@/types/User"

type SnackbarEntry = Parameters<SetSnackbar>[0]

const GENERATION_KEY = "ecosystem.session.generation.v1"

const mocks = vi.hoisted(() => ({
  loading: false,
  user: null as User | null,
  setUser: vi.fn(),
  fetchCurrentUser: vi.fn(),
  startTotpEnrollment: vi.fn(),
  confirmTotpEnrollment: vi.fn(),
  deleteTotpEnrollment: vi.fn(),
  deletePendingTotpEnrollment: vi.fn(),
  displayZone: "Europe/Moscow" as string | null,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, setUser: mocks.setUser, loading: mocks.loading }),
}))

vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusDisplayTimezone: () => mocks.displayZone,
}))

vi.mock("@/hooks/auth/useProfileSync", () => ({
  currentUserQueryKey: ["users", "me"],
  fetchCurrentUser: mocks.fetchCurrentUser,
}))

vi.mock("@/api/mfa", () => ({
  startTotpEnrollment: mocks.startTotpEnrollment,
  confirmTotpEnrollment: mocks.confirmTotpEnrollment,
  deleteTotpEnrollment: mocks.deleteTotpEnrollment,
  deletePendingTotpEnrollment: mocks.deletePendingTotpEnrollment,
}))

import { useTotpEnrollment } from "../useTotpEnrollment"

const makeUser = (overrides: Partial<User> = {}): User => ({
  id: "user-1",
  email: "student@example.test",
  is_active: true,
  mfa_required: false,
  mfa_default_method: null,
  mfa_last_verified_at: null,
  totp_enrollments: [],
  ...overrides,
})

const makeEnrollment = (overrides: Partial<MfaTotpEnrollment> = {}): MfaTotpEnrollment => ({
  id: "totp-1",
  user_id: "user-1",
  created_at: "2026-07-01T00:00:00Z",
  is_active: true,
  ...overrides,
})

const makeDraft = (id = "totp-1", userId = "user-1"): TotpEnrollmentStart => ({
  enrollment: makeEnrollment({ id, user_id: userId }),
  secret: ["example", "value"].join("-"),
  otpauth_url: "otpauth://totp/example",
})

function createHttpError(status: number, detail: string): AxiosError {
  return new AxiosError(detail, "ERR_BAD_RESPONSE", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { detail },
  })
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

let syncI18n: Awaited<ReturnType<typeof createSyncI18n>> | null = null

function FirstPaintTotpProbe({ onFirstCommit }: { onFirstCommit: (disabled: boolean) => void }) {
  const { totpBusy, defaultMethodText } = useTotpEnrollment({
    setSnackbar: () => undefined,
    openStepUpFor: () => undefined,
  })
  const buttonRef = useRef<HTMLButtonElement>(null)
  const recordedRef = useRef(false)

  useLayoutEffect(() => {
    if (!recordedRef.current) {
      recordedRef.current = true
      onFirstCommit(Boolean(buttonRef.current?.disabled))
    }
  }, [onFirstCommit])

  return (
    <div>
      <p>{defaultMethodText}</p>
      <button ref={buttonRef} type="button" disabled={totpBusy}>
        Start setup
      </button>
    </div>
  )
}

function renderSyncTotpHook(openStepUpFor = vi.fn<(action: () => Promise<void>) => void>()) {
  if (!syncI18n) {
    throw new Error("Expected sync i18n instance to be initialized before rendering hook")
  }
  const i18n = syncI18n
  const snackbars: SnackbarEntry[] = []
  const setSnackbar: SetSnackbar = (next) => {
    snackbars.push(next)
  }
  const queryClient = new QueryClient()
  const wrapper = ({ children }: PropsWithChildren) => (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </I18nextProvider>
  )
  const hook = renderHook(() => useTotpEnrollment({ setSnackbar, openStepUpFor }), { wrapper })
  return { ...hook, snackbars, openStepUpFor, queryClient }
}

describe("useTotpEnrollment edge cases", () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    rotateBrowserSession()
    syncI18n = createSyncI18n(
      { en: { settings: enSettings, common: enCommon } },
      { ns: ["settings", "common"], defaultNS: "common" }
    )
    mocks.loading = false
    mocks.displayZone = "Europe/Moscow"
    mocks.user = makeUser()
    mocks.setUser.mockImplementation((next: User | ((previous: User | null) => User | null)) => {
      mocks.user = typeof next === "function" ? next(mocks.user) : next
    })
    mocks.fetchCurrentUser.mockResolvedValue(makeUser())
    mocks.startTotpEnrollment.mockReset().mockResolvedValue(makeDraft())
    mocks.confirmTotpEnrollment.mockReset().mockResolvedValue(undefined)
    mocks.deleteTotpEnrollment
      .mockReset()
      .mockResolvedValue({ mfa_default_method: null, mfa_required: false })
    mocks.deletePendingTotpEnrollment.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    syncI18n = null
    cleanup()
  })

  it("loads settings and common namespaces lazily, renders enabled on initial paint, and recomputes derived status text", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        settings: enSettings,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const queryClient = new QueryClient()
    let disabledOnFirstPaint: boolean | null = null

    render(
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <QueryClientProvider client={queryClient}>
            <FirstPaintTotpProbe
              onFirstCommit={(disabled) => {
                disabledOnFirstPaint = disabled
              }}
            />
          </QueryClientProvider>
        </Suspense>
      </I18nextProvider>
    )

    expect(await screen.findByText(enSettings.security.status.noDefault)).toBeInTheDocument()
    expect(disabledOnFirstPaint).toBe(false)
    expect(failedNamespaces).toEqual([])

    const wrapper = ({ children }: PropsWithChildren) => (
      <I18nextProvider i18n={instance}>
        <Suspense fallback={null}>
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        </Suspense>
      </I18nextProvider>
    )
    const { result, rerender } = renderHook(
      () => useTotpEnrollment({ setSnackbar: vi.fn(), openStepUpFor: vi.fn() }),
      { wrapper }
    )
    await waitFor(() => expect(result.current).not.toBeNull())

    expect(result.current.mfaDisabledMessage).toBe(enSettings.security.status.mfaDisabled)
    expect(result.current.defaultMethodText).toBe(enSettings.security.status.noDefault)
    expect(result.current.lastVerifiedText).toBe(enSettings.security.status.notVerified)

    mocks.user = makeUser({
      mfa_required: true,
      mfa_default_method: "totp",
      mfa_last_verified_at: "2026-07-30T10:00:00Z",
    })
    rerender()

    expect(result.current.mfaDisabledMessage).toBe(
      enSettings.security.status.mfaDisabledWasRequired
    )
    expect(result.current.defaultMethodText).toBe(enSettings.security.status.defaultTotp)
    expect(result.current.lastVerifiedText).toContain("Last verified ")
    expect(result.current.lastVerifiedText).not.toBe(enSettings.security.status.notVerified)

    mocks.user = makeUser({
      mfa_required: true,
      totp_enrollments: [makeEnrollment({ confirmed_at: "2026-07-01T01:00:00Z" })],
    })
    rerender()

    expect(result.current.mfaDisabledMessage).toBeNull()
    expect(failedNamespaces).toEqual([])
    queryClient.clear()
  })

  it("clears prior totpError when retrying setup and when switching accounts", async () => {
    mocks.startTotpEnrollment
      .mockRejectedValueOnce(createHttpError(400, "First start error"))
      .mockResolvedValueOnce(makeDraft())
      .mockRejectedValueOnce(createHttpError(400, "Second start error"))

    const { result, rerender, queryClient } = renderSyncTotpHook()

    await act(async () => {
      await result.current.handleStartTotp()
    })
    expect(result.current.totpError).toBe("First start error")

    await act(async () => {
      await result.current.handleStartTotp()
    })
    expect(result.current.totpError).toBeNull()

    await act(async () => {
      await result.current.handleStartTotp()
    })
    expect(result.current.totpError).toBe("Second start error")

    rotateBrowserSession()
    mocks.user = makeUser({ id: "user-2" })
    rerender()

    expect(result.current.totpError).toBeNull()
    queryClient.clear()
  })

  it("preserves payload and avoids reopening step-up when a step-up start retry returns another 428", async () => {
    let retryAction: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      retryAction = action
    })
    mocks.startTotpEnrollment
      .mockRejectedValueOnce(createHttpError(428, "Step-up required"))
      .mockRejectedValueOnce(createHttpError(428, "Verification still required"))

    const { result, snackbars, queryClient } = renderSyncTotpHook(openStepUpFor)

    await act(async () => {
      await result.current.handleStartTotp({ payload: { label: "Security key" } })
    })
    expect(openStepUpFor).toHaveBeenCalledTimes(1)
    expect(retryAction).toBeDefined()

    await act(async () => {
      await retryAction?.()
    })

    expect(mocks.startTotpEnrollment).toHaveBeenCalledTimes(2)
    expect(mocks.startTotpEnrollment).toHaveBeenNthCalledWith(2, { label: "Security key" })
    expect(openStepUpFor).toHaveBeenCalledTimes(1)
    expect(result.current.totpError).toBe("Verification still required")
    expect(snackbars).toEqual([{ text: "Verification still required", severity: "error" }])
    queryClient.clear()
  })

  it("does not replay a step-up start continuation after the account mount lifetime resets", async () => {
    let retryAction: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      retryAction = action
    })
    mocks.startTotpEnrollment.mockRejectedValueOnce(createHttpError(428, "Step-up required"))

    const { result, rerender, queryClient } = renderSyncTotpHook(openStepUpFor)

    await act(async () => {
      await result.current.handleStartTotp()
    })
    expect(mocks.startTotpEnrollment).toHaveBeenCalledTimes(1)
    expect(retryAction).toBeDefined()

    // Detaching and reattaching the same user ends the original mount lifetime
    // while keeping the browser session epoch and generation unchanged.
    mocks.user = null
    rerender()
    mocks.user = makeUser({ id: "user-1" })
    rerender()

    await act(async () => {
      await retryAction?.()
    })

    expect(mocks.startTotpEnrollment).toHaveBeenCalledTimes(1)
    queryClient.clear()
  })

  it("does not burn the auto-resume attempt when the queued check runs under a foreign browser generation", async () => {
    const originalGeneration = localStorage.getItem(GENERATION_KEY)
    expect(originalGeneration).not.toBeNull()
    mocks.user = makeUser({
      id: "user-1",
      totp_enrollments: [makeEnrollment({ id: "pending-1", confirmed_at: null })],
    })

    const { result, rerender, queryClient } = renderSyncTotpHook()

    try {
      // Mutate localStorage before the queued microtask executes without notifying
      // the React subscription so captureOperation keeps the same identity.
      localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce: "other-tab", hash: null }))
      await act(async () => {})
      expect(mocks.startTotpEnrollment).not.toHaveBeenCalled()
    } finally {
      if (originalGeneration === null) {
        localStorage.removeItem(GENERATION_KEY)
      } else {
        localStorage.setItem(GENERATION_KEY, originalGeneration)
      }
    }
    mocks.user = makeUser({
      id: "user-1",
      totp_enrollments: [makeEnrollment({ id: "pending-1", confirmed_at: null })],
    })
    rerender()

    await waitFor(() =>
      expect(mocks.startTotpEnrollment).toHaveBeenCalledWith({ reuse_existing: true })
    )
    await waitFor(() => expect(result.current.totpDraft).toEqual(makeDraft()))
    queryClient.clear()
  })

  it("cancels a queued auto-resume when the pending enrollment disappears before the microtask executes", async () => {
    mocks.user = makeUser({
      id: "user-1",
      totp_enrollments: [makeEnrollment({ id: "pending-1", confirmed_at: null })],
    })

    const { rerender, queryClient } = renderSyncTotpHook()

    // Remove the pending enrollment synchronously before the microtask runs,
    // while keeping the same user mounted so session ownership stays valid.
    mocks.user = makeUser({ id: "user-1", totp_enrollments: [] })
    rerender()

    await act(async () => {})
    expect(mocks.startTotpEnrollment).not.toHaveBeenCalled()
    queryClient.clear()
  })

  it("does not trigger auto-resume when a manual draft is already open", async () => {
    const { result, rerender, queryClient } = renderSyncTotpHook()

    await act(async () => {
      await result.current.handleStartTotp()
    })
    expect(mocks.startTotpEnrollment).toHaveBeenCalledTimes(1)
    expect(result.current.totpDraft).toEqual(makeDraft())

    mocks.user = makeUser({
      id: "user-1",
      totp_enrollments: [makeEnrollment({ id: "totp-1", confirmed_at: null })],
    })
    rerender()
    await act(async () => {})

    expect(mocks.startTotpEnrollment).toHaveBeenCalledTimes(1)
    queryClient.clear()
  })

  it.each(["confirm", "cancel"] as const)(
    "uses the pending enrollment id for %s without an open draft",
    async (action) => {
      mocks.user = makeUser({
        id: "user-1",
        totp_enrollments: [makeEnrollment({ id: "pending-from-profile", confirmed_at: null })],
      })
      mocks.startTotpEnrollment.mockRejectedValueOnce(createHttpError(400, "Resume failed"))

      const { result, queryClient } = renderSyncTotpHook()

      await waitFor(() => expect(result.current.totpError).toBe("Resume failed"))
      expect(result.current.totpDraft).toBeNull()

      if (action === "confirm") {
        await act(async () => {
          await result.current.handleConfirmTotp("654321")
        })
        expect(mocks.confirmTotpEnrollment).toHaveBeenCalledWith({
          enrollment_id: "pending-from-profile",
          code: "654321",
        })
      } else {
        await act(async () => {
          await result.current.handleCancelTotp()
        })
        expect(mocks.deletePendingTotpEnrollment).toHaveBeenCalledWith("pending-from-profile")
      }
      queryClient.clear()
    }
  )

  it("tracks busy state, clears prior errors, and reports the translated fallback during confirmation", async () => {
    const { result, snackbars, queryClient } = renderSyncTotpHook()

    await act(async () => {
      await result.current.handleStartTotp()
    })

    mocks.confirmTotpEnrollment.mockRejectedValueOnce(new Error("transport down"))
    await act(async () => {
      await result.current.handleConfirmTotp("000000")
    })
    expect(result.current.totpError).toBe(enSettings.security.snackbar.totpConfirmFailed)
    expect(result.current.totpBusy).toBe(false)

    const pendingConfirm = deferred<void>()
    mocks.confirmTotpEnrollment.mockReturnValueOnce(pendingConfirm.promise)

    let confirmOp!: Promise<void>
    act(() => {
      confirmOp = result.current.handleConfirmTotp("123456")
    })
    expect(result.current.totpBusy).toBe(true)
    expect(result.current.totpError).toBeNull()

    await act(async () => {
      pendingConfirm.resolve()
      await confirmOp
    })

    expect(result.current.totpBusy).toBe(false)
    expect(result.current.totpDraft).toBeNull()
    expect(snackbars).toEqual([
      { text: enSettings.security.snackbar.totpEnabled, severity: "success" },
    ])
    queryClient.clear()
  })

  it("tracks busy state, clears prior errors, and reports the translated fallback during cancellation", async () => {
    const { result, snackbars, queryClient } = renderSyncTotpHook()

    await act(async () => {
      await result.current.handleStartTotp()
    })

    mocks.deletePendingTotpEnrollment.mockRejectedValueOnce(new Error("transport down"))
    await act(async () => {
      await result.current.handleCancelTotp()
    })
    expect(result.current.totpError).toBe(enSettings.security.snackbar.totpCancelFailed)
    expect(result.current.totpBusy).toBe(false)
    expect(snackbars).toEqual([
      { text: enSettings.security.snackbar.totpCancelFailed, severity: "error" },
    ])

    const pendingCancel = deferred<void>()
    mocks.deletePendingTotpEnrollment.mockReturnValueOnce(pendingCancel.promise)

    let cancelOp!: Promise<void>
    act(() => {
      cancelOp = result.current.handleCancelTotp()
    })
    expect(result.current.totpBusy).toBe(true)
    expect(result.current.totpError).toBeNull()

    await act(async () => {
      pendingCancel.resolve()
      await cancelOp
    })

    expect(result.current.totpBusy).toBe(false)
    expect(result.current.totpDraft).toBeNull()
    queryClient.clear()
  })

  it("tracks busy state, applies returned MFA fields to the matching user, and reports translated fallback on disable failure", async () => {
    let stepUpAction: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      stepUpAction = action
    })
    mocks.user = makeUser({
      id: "user-1",
      mfa_default_method: "totp",
      mfa_required: true,
    })

    const { result, snackbars, queryClient } = renderSyncTotpHook(openStepUpFor)

    mocks.deleteTotpEnrollment.mockRejectedValueOnce(new Error("transport down"))
    act(() => {
      result.current.handleDisableTotp("totp-1")
    })
    await act(async () => {
      await stepUpAction?.()
    })
    expect(result.current.totpBusy).toBe(false)
    expect(snackbars).toEqual([
      { text: enSettings.security.snackbar.totpDisableFailed, severity: "error" },
    ])

    const pendingDelete = deferred<{ mfa_default_method: null; mfa_required: boolean }>()
    const pendingRefresh = deferred<User>()
    mocks.deleteTotpEnrollment.mockReturnValueOnce(pendingDelete.promise)
    mocks.fetchCurrentUser.mockReturnValueOnce(pendingRefresh.promise)

    act(() => {
      result.current.handleDisableTotp("totp-1")
    })
    let disableOp!: Promise<void>
    act(() => {
      disableOp = stepUpAction!()
    })
    expect(result.current.totpBusy).toBe(true)

    await act(async () => {
      pendingDelete.resolve({ mfa_default_method: null, mfa_required: false })
    })
    await waitFor(() => expect(mocks.fetchCurrentUser).toHaveBeenCalledTimes(1))
    expect(mocks.user?.mfa_default_method).toBeNull()
    expect(mocks.user?.mfa_required).toBe(false)

    await act(async () => {
      pendingRefresh.resolve(
        makeUser({ id: "user-1", mfa_default_method: null, mfa_required: false })
      )
      await disableOp
    })
    expect(result.current.totpBusy).toBe(false)
    queryClient.clear()
  })

  it("does not overwrite a foreign account's MFA fields when the auth store changes before disable completes", async () => {
    let stepUpAction: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn((action: () => Promise<void>) => {
      stepUpAction = action
    })
    mocks.user = makeUser({
      id: "user-1",
      mfa_default_method: "totp",
      mfa_required: true,
    })

    const { result, queryClient } = renderSyncTotpHook(openStepUpFor)

    const pendingDelete = deferred<{ mfa_default_method: null; mfa_required: boolean }>()
    mocks.deleteTotpEnrollment.mockReturnValueOnce(pendingDelete.promise)
    mocks.fetchCurrentUser.mockResolvedValueOnce(
      makeUser({ id: "user-2", mfa_default_method: "totp", mfa_required: true })
    )

    act(() => {
      result.current.handleDisableTotp("totp-1")
    })
    let disableOp!: Promise<void>
    act(() => {
      disableOp = stepUpAction!()
    })

    // Simulate the backing auth store switching to user-2 before the hook rerenders.
    mocks.user = makeUser({
      id: "user-2",
      mfa_default_method: "totp",
      mfa_required: true,
    })

    await act(async () => {
      pendingDelete.resolve({ mfa_default_method: null, mfa_required: false })
      await disableOp
    })

    expect(mocks.user?.id).toBe("user-2")
    expect(mocks.user?.mfa_default_method).toBe("totp")
    expect(mocks.user?.mfa_required).toBe(true)
    queryClient.clear()
  })

  it.each(["start", "confirm", "cancel", "disable"] as const)(
    "preserves account B's busy state when account A's stale %s request settles",
    async (kind) => {
      let stepUpAction: (() => Promise<void>) | undefined
      const openStepUpFor = vi.fn((action: () => Promise<void>) => {
        stepUpAction = action
      })
      const { result, rerender, queryClient } = renderSyncTotpHook(openStepUpFor)

      if (kind === "confirm" || kind === "cancel") {
        await act(async () => {
          await result.current.handleStartTotp()
        })
      }

      const pendingA = deferred<unknown>()
      let accountAOp!: Promise<void>

      if (kind === "start") {
        mocks.startTotpEnrollment.mockReturnValueOnce(pendingA.promise)
        act(() => {
          accountAOp = result.current.handleStartTotp()
        })
      } else if (kind === "confirm") {
        mocks.confirmTotpEnrollment.mockReturnValueOnce(pendingA.promise)
        act(() => {
          accountAOp = result.current.handleConfirmTotp("123456")
        })
      } else if (kind === "cancel") {
        mocks.deletePendingTotpEnrollment.mockReturnValueOnce(pendingA.promise)
        act(() => {
          accountAOp = result.current.handleCancelTotp()
        })
      } else {
        mocks.deleteTotpEnrollment.mockReturnValueOnce(pendingA.promise)
        act(() => {
          result.current.handleDisableTotp("totp-1")
        })
        act(() => {
          accountAOp = stepUpAction!()
        })
      }

      rotateBrowserSession()
      mocks.user = makeUser({ id: "user-2" })
      rerender()

      const pendingB = deferred<TotpEnrollmentStart>()
      mocks.startTotpEnrollment.mockReturnValueOnce(pendingB.promise)
      let accountBOp!: Promise<void>
      act(() => {
        accountBOp = result.current.handleStartTotp()
      })
      expect(result.current.totpBusy).toBe(true)

      await act(async () => {
        pendingA.resolve(makeDraft("stale-a", "user-1"))
        await accountAOp
      })

      expect(result.current.totpBusy).toBe(true)

      await act(async () => {
        pendingB.resolve(makeDraft("active-b", "user-2"))
        await accountBOp
      })
      expect(result.current.totpBusy).toBe(false)
      queryClient.clear()
    }
  )

  it.each(["confirm", "cancel"] as const)(
    "preserves account B's active draft when account A's stale %s completes",
    async (kind) => {
      const { result, rerender, queryClient } = renderSyncTotpHook()

      await act(async () => {
        await result.current.handleStartTotp()
      })

      const pendingA = deferred<void>()
      let accountAOp!: Promise<void>
      if (kind === "confirm") {
        mocks.confirmTotpEnrollment.mockReturnValueOnce(pendingA.promise)
        act(() => {
          accountAOp = result.current.handleConfirmTotp("123456")
        })
      } else {
        mocks.deletePendingTotpEnrollment.mockReturnValueOnce(pendingA.promise)
        act(() => {
          accountAOp = result.current.handleCancelTotp()
        })
      }

      rotateBrowserSession()
      mocks.user = makeUser({ id: "user-2" })
      rerender()

      const draftB = makeDraft("totp-b", "user-2")
      mocks.startTotpEnrollment.mockResolvedValueOnce(draftB)
      await act(async () => {
        await result.current.handleStartTotp()
      })
      expect(result.current.totpDraft).toEqual(draftB)

      await act(async () => {
        pendingA.resolve()
        await accountAOp
      })

      expect(result.current.totpDraft).toEqual(draftB)
      queryClient.clear()
    }
  )
})
