import type { ReactNode } from "react"
import { useLayoutEffect } from "react"
import { renderHook, act, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AxiosError, AxiosHeaders } from "axios"

import { extractSigningKey, useAuthApi } from "./useAuthApi"
import type { User } from "@/types/User"
import { ChallengeLockedError, type LoginOutcome, type PendingMfaState } from "@/types/Auth"
import type { PendingMfaResponse } from "@/types/Mfa"
import {
  acceptBrowserSessionGeneration,
  captureSessionEpoch,
  hasFailedBrowserSessionRotation,
  invalidateSessionEpoch,
  isCurrentBrowserSession,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { deferred } from "@/tests/helpers/testHarness"

// ---------------------------------------------------------------------------
// Module mocks. The api layer is fully mocked — never hits MSW (a contract
// validator rejects off-schema responses). The push + epoch + profile-fetch
// dependencies are mocked so we can assert the success/failure branches in
// useAuthApi without their side effects running for real.
// ---------------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn((..._a: unknown[]) => Promise.resolve({ status: 200, data: {} })),
  apiGet: vi.fn((..._a: unknown[]) => Promise.resolve({ status: 200, data: {} })),
  i18n: {
    resolvedLanguage: "en" as string | undefined,
    language: "en" as string | undefined,
  },
  incrementSessionEpoch: vi.fn(),
  fetchCurrentUser: vi.fn((..._a: unknown[]) => Promise.resolve({ id: "u-1" })),
  hasPushConsent: vi.fn(() => false),
  setPushConsent: vi.fn(),
  syncPushForConfirmedIdentity: vi.fn(async (..._a: unknown[]) => null as unknown),
  releasePushServerBinding: vi.fn(async () => undefined as void),
  prefetchDashboardStories: vi.fn(),
  prefetchDashboardNews: vi.fn(),
  prefetchDashboardEvents: vi.fn(),
  prefetchEventsListQuery: vi.fn(),
  logWarning: vi.fn(),
  logError: vi.fn(),
  captureOfflineSession: vi.fn((): string | null => null),
  discardOfflineSession: vi.fn(async (_session: string) => {}),
}))

vi.mock("@/api/offlineSession", () => ({
  captureOfflineSession: mocks.captureOfflineSession,
  discardOfflineSession: mocks.discardOfflineSession,
}))

vi.mock("@/api/client", () => ({
  default: { post: mocks.apiPost, get: mocks.apiGet },
}))

vi.mock("@/api/interceptors/etagCache", () => ({
  incrementSessionEpoch: mocks.incrementSessionEpoch,
}))

vi.mock("./useProfileSync", () => ({
  fetchCurrentUser: mocks.fetchCurrentUser,
}))

vi.mock("@/push/subscribe", () => ({
  hasPushConsent: mocks.hasPushConsent,
  setPushConsent: mocks.setPushConsent,
  syncPushForConfirmedIdentity: mocks.syncPushForConfirmedIdentity,
  releasePushServerBinding: mocks.releasePushServerBinding,
}))

vi.mock("@/i18n/config", () => ({ default: mocks.i18n }))

vi.mock("@/hooks/useDashboardStories", () => ({
  prefetchDashboardStories: mocks.prefetchDashboardStories,
}))

vi.mock("@/hooks/useDashboardNews", () => ({
  prefetchDashboardNews: mocks.prefetchDashboardNews,
}))

vi.mock("@/hooks/useDashboardEvents", () => ({
  prefetchDashboardEvents: mocks.prefetchDashboardEvents,
}))

vi.mock("@/api/hooks/events", () => ({
  EVENTS_PAGE_SIZE: 20,
  prefetchEventsListQuery: mocks.prefetchEventsListQuery,
}))

vi.mock("@/app/logger", () => ({
  logWarning: mocks.logWarning,
  logError: mocks.logError,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && "count" in opts
        ? `${key}:${(opts as { count: number }).count}`
        : opts && "duration" in opts
          ? `${key}:${(opts as { duration: string }).duration}`
          : key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const wrapper = ({ children }: { children: ReactNode }) => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

type UseAuthApiArgs = Parameters<typeof useAuthApi>

type Wires = {
  user: UseAuthApiArgs[0]
  setUser: UseAuthApiArgs[1]
  updatePendingMfa: UseAuthApiArgs[2]
  handleUnauthorized: UseAuthApiArgs[3]
  updateSessionSigningKey: UseAuthApiArgs[4]
  authOperation: boolean
  setAuthOperation: UseAuthApiArgs[6]
  resetEtagCache: UseAuthApiArgs[7]
  pendingMfa?: PendingMfaState | null
}

const makeWires = (overrides: Partial<Wires> = {}): Wires => ({
  user: null,
  setUser: vi.fn(),
  updatePendingMfa: vi.fn(),
  handleUnauthorized: vi.fn(),
  updateSessionSigningKey: vi.fn(),
  authOperation: false,
  setAuthOperation: vi.fn(),
  resetEtagCache: vi.fn(),
  ...overrides,
})

const renderApi = (w: Wires) =>
  renderHook(
    () =>
      useAuthApi(
        w.user,
        w.setUser,
        w.updatePendingMfa,
        w.handleUnauthorized,
        w.updateSessionSigningKey,
        w.authOperation,
        w.setAuthOperation,
        w.resetEtagCache,
        w.pendingMfa
      ),
    { wrapper }
  )

const fullUser = (extra: Partial<User> = {}): User =>
  ({
    id: "u-1",
    email: "a@b.dev",
    full_name: "A",
    role: "student",
    ...extra,
  }) as unknown as User

const lockedError = (retryAfter?: string): AxiosError => {
  const headers = new AxiosHeaders()
  if (retryAfter !== undefined) headers.set("retry-after", retryAfter)
  const err = new AxiosError("locked")
  err.response = {
    status: 423,
    headers: retryAfter !== undefined ? { "retry-after": retryAfter } : {},
    data: {},
    statusText: "Locked",
    config: { headers } as never,
  }
  return err
}

const resetBrowserSessionState = () => {
  localStorage.clear()
  rotateBrowserSession()
  localStorage.clear()
  acceptBrowserSessionGeneration()
}

beforeEach(() => {
  resetBrowserSessionState()
  vi.clearAllMocks()
  mocks.i18n.resolvedLanguage = "en"
  mocks.i18n.language = "en"
  mocks.apiPost.mockResolvedValue({ status: 200, data: {} })
  mocks.apiGet.mockResolvedValue({ status: 200, data: {} })
  mocks.hasPushConsent.mockReturnValue(false)
  mocks.syncPushForConfirmedIdentity.mockResolvedValue(null)
  mocks.releasePushServerBinding.mockResolvedValue(undefined)
  mocks.captureOfflineSession.mockReturnValue(null)
  mocks.discardOfflineSession.mockResolvedValue(undefined)
  useLogoutNoticeStore.setState({
    notice: null,
    signedOut: false,
    pending: false,
    failed: false,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  resetBrowserSessionState()
})

// ---------------------------------------------------------------------------
// login — lines 126-212
// ---------------------------------------------------------------------------

describe("login", () => {
  it("returns null when authOperation is already in-flight (line ~132)", async () => {
    const w = makeWires({ authOperation: true })
    const { result } = renderApi(w)
    let out: unknown
    await act(async () => {
      out = await result.current.login("a@b.dev", "pw")
    })
    expect(out).toBeNull()
    expect(mocks.apiPost).not.toHaveBeenCalled()
    expect(w.setAuthOperation).not.toHaveBeenCalled()
  })

  it("no-ops when authOperation becomes in-flight after login callback creation", async () => {
    const w = makeWires({ authOperation: false })
    const { result, rerender } = renderApi(w)
    w.authOperation = true
    rerender()

    let output: unknown
    await act(async () => {
      output = await result.current.login("a@b.dev", "pw")
    })

    expect(output).toBeNull()
    expect(mocks.apiPost).not.toHaveBeenCalled()
    expect(w.setAuthOperation).not.toHaveBeenCalled()
  })

  it("posts to /auth/login with urlencoded body + trust_device flag (lines 135-149)", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: { user: fullUser() } })
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.login("a@b.dev", "pw", true)
    })
    expect(mocks.apiPost).toHaveBeenCalledWith(
      "/auth/login",
      expect.any(URLSearchParams),
      expect.objectContaining({ skipRateLimitQueue: true })
    )
    const body = mocks.apiPost.mock.calls[0]![1] as URLSearchParams
    expect(body.get("username")).toBe("a@b.dev")
    expect(body.get("password")).toBe("pw")
    expect(body.get("trust_device")).toBe("true")
    expect(w.setAuthOperation).toHaveBeenCalledWith(true)
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("omits trusted-device enrollment when login uses its default", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser() },
    })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })

    const body = mocks.apiPost.mock.calls[0]![1] as URLSearchParams
    expect(body.has("trust_device")).toBe(false)
  })
  it("returns pending state on 202 MFA challenge (lines 151-159)", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({
      status: 202,
      data: { status: "mfa_required", user_id: "u-1", methods: [] },
    })
    const { result } = renderApi(w)
    let out: unknown = null
    await act(async () => {
      out = await result.current.login("a@b.dev", "pw")
    })
    expect(out).toMatchObject({ reason: "login", user_id: "u-1" })
    expect(w.updatePendingMfa).toHaveBeenCalledWith(expect.objectContaining({ reason: "login" }))
  })

  it("on success sets user, bumps epoch and clears MFA (lines 161-184)", async () => {
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({
      status: 200,
      data: { user: fullUser(), session: { signing_key: "sk-1" } },
    })
    const { result } = renderApi(w)
    let out: unknown = "x"
    await act(async () => {
      out = await result.current.login("a@b.dev", "pw")
    })
    expect(out).toBe("signed-in")
    expect(w.updateSessionSigningKey).toHaveBeenCalledWith("sk-1")
    expect(mocks.incrementSessionEpoch).toHaveBeenCalled()
    expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "u-1" }))
    expect(useLogoutNoticeStore.getState().notice).toBeNull()
    expect(w.updatePendingMfa).toHaveBeenCalledWith(null)
  })

  it("starts a new sign-in without anything the previous sign-out left behind", async () => {
    useLogoutNoticeStore.setState({
      notice: "server-unconfirmed",
      signedOut: true,
      failed: true,
    })
    mocks.apiPost.mockResolvedValueOnce({ status: 200, data: { user: fullUser() } })
    const { result } = renderApi(makeWires())

    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })

    // The next sign-out in this session must not inherit the last one's latch or notices.
    expect(useLogoutNoticeStore.getState()).toMatchObject({
      notice: null,
      signedOut: false,
      failed: false,
    })
  })

  it("keeps login online when rotation storage fails for the exact current snapshot", async () => {
    const key = "ecosystem.session.generation.v1"
    const previous = localStorage.getItem(key)
    const original = JSON.stringify({ nonce: "owned-generation", hash: "profile-owned" })
    localStorage.setItem(key, original)
    acceptBrowserSessionGeneration()
    const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    const w = makeWires()
    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser({ id: "new-account" }), session: { signing_key: "new-key" } },
    })
    const { result } = renderApi(w)

    try {
      await act(async () => {
        await result.current.login("new@example.com", "password")
      })

      expect(mocks.apiPost).toHaveBeenCalledWith(
        "/auth/login",
        expect.any(URLSearchParams),
        expect.anything()
      )
      expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "new-account" }))
      expect(w.updateSessionSigningKey).toHaveBeenCalledWith("new-key")
      expect(localStorage.getItem(key)).toBe(original)
    } finally {
      storageWrite.mockRestore()
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
      acceptBrowserSessionGeneration()
    }
  })

  it("blocks login and reports a session-change error when storage is unreadable", async () => {
    const storageRead = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    const storageWrite = vi.spyOn(Storage.prototype, "setItem")
    const w = makeWires()
    const { result } = renderApi(w)

    try {
      await expect(
        act(async () => {
          await result.current.login("new@example.com", "password")
        })
      ).rejects.toThrow("login.sessionChanged")
      expect(mocks.apiPost).not.toHaveBeenCalled()
      expect(storageWrite).not.toHaveBeenCalled()
      expect(w.setAuthOperation).not.toHaveBeenCalled()
    } finally {
      storageWrite.mockRestore()
      storageRead.mockRestore()
    }
  })

  it("signs in after a confirmed logout removed this signed-out tab's marker", async () => {
    const key = "ecosystem.session.generation.v1"
    localStorage.setItem(key, JSON.stringify({ nonce: "signed-out", hash: "profile-old" }))
    acceptBrowserSessionGeneration()
    localStorage.removeItem(key)
    const w = makeWires({ user: null })
    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser({ id: "next-account" }), session: { signing_key: "next-key" } },
    })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("next@example.com", "password")
    })

    expect(mocks.apiPost).toHaveBeenCalledWith(
      "/auth/login",
      expect.any(URLSearchParams),
      expect.anything()
    )
    expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "next-account" }))
    expect(isCurrentBrowserSession()).toBe(true)
  })

  it("still refuses a login over a removed marker while this tab shows an account", async () => {
    const key = "ecosystem.session.generation.v1"
    localStorage.setItem(key, JSON.stringify({ nonce: "shown-account", hash: "profile-shown" }))
    acceptBrowserSessionGeneration()
    localStorage.removeItem(key)
    const w = makeWires({ user: fullUser({ id: "shown-account" }) })
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.login("next@example.com", "password")
      })
    ).rejects.toThrow("login.sessionChanged")
    expect(mocks.apiPost).not.toHaveBeenCalled()
    expect(w.setAuthOperation).not.toHaveBeenCalled()
  })

  it("allows a stale tab login only after verified fresh-generation takeover", async () => {
    const key = "ecosystem.session.generation.v1"
    const previous = localStorage.getItem(key)
    localStorage.setItem(key, JSON.stringify({ nonce: "tab-a", hash: "profile-a" }))
    acceptBrowserSessionGeneration()
    localStorage.setItem(key, JSON.stringify({ nonce: "tab-b", hash: "profile-b" }))
    const w = makeWires()
    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser({ id: "login-account" }), session: { signing_key: "new-key" } },
    })
    const { result } = renderApi(w)

    try {
      await act(async () => {
        await result.current.login("new@example.com", "password")
      })

      expect(mocks.apiPost).toHaveBeenCalledWith(
        "/auth/login",
        expect.any(URLSearchParams),
        expect.anything()
      )
      expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "login-account" }))
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).toEqual({
        nonce: expect.any(String),
        hash: null,
      })
      expect(JSON.parse(localStorage.getItem(key) ?? "null").nonce).not.toBe("tab-b")
    } finally {
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
      acceptBrowserSessionGeneration()
    }
  })

  it("hands push sync to the identity gate for exactly the logged-in account", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: { user: fullUser({ id: 42 } as never) } })
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })
    await vi.dynamicImportSettled()
    expect(mocks.syncPushForConfirmedIdentity).toHaveBeenCalledOnce()
    expect(mocks.syncPushForConfirmedIdentity).toHaveBeenCalledWith({ expectedUserId: "42" })
  })

  it("does not start a push sync for a pending MFA challenge", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({
      status: 202,
      data: { challenge_token: "ct", methods: [], expires_in: 60 },
    })
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })
    await vi.dynamicImportSettled()
    expect(mocks.syncPushForConfirmedIdentity).not.toHaveBeenCalled()
  })

  it.each([
    ["missing user property", { nope: true }],
    ["null response payload", null],
    ["truthy non-object user", { user: "malformed-profile" }],
  ] as const)(
    "rejects malformed login response payloads before changing auth state (%s)",
    async (_caseName, data) => {
      const w = makeWires()
      mocks.apiPost.mockResolvedValueOnce({ status: 200, data } as never)
      const { result } = renderApi(w)

      await expect(
        act(async () => {
          await result.current.login("test@example.com", "password")
        })
      ).rejects.toThrow("Invalid response from server")

      expect(w.setUser).not.toHaveBeenCalled()
      expect(w.updateSessionSigningKey).not.toHaveBeenCalled()
      expect(mocks.incrementSessionEpoch).not.toHaveBeenCalled()
      expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
    }
  )

  it("rejects a callable login payload even when it carries a user property", async () => {
    const w = makeWires()
    const callablePayload = Object.assign(() => undefined, { user: fullUser() })
    mocks.apiPost.mockResolvedValueOnce({ status: 200, data: callablePayload })
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.login("test@example.com", "password")
      })
    ).rejects.toThrow("Invalid response from server")

    expect(w.setUser).not.toHaveBeenCalled()
    expect(w.updateSessionSigningKey).not.toHaveBeenCalled()
  })

  it("maps 423 lockout WITHOUT retry-after to plain locked message (lines 196-197)", async () => {
    const w = makeWires()
    mocks.apiPost.mockRejectedValue(lockedError())
    const { result } = renderApi(w)
    await expect(
      act(async () => {
        await result.current.login("a@b.dev", "pw")
      })
    ).rejects.toThrow("login.locked")
  })

  it("maps 423 lockout WITH retry-after seconds to a duration message (lines 189-195)", async () => {
    const w = makeWires()
    const cause = lockedError("30")
    mocks.apiPost.mockRejectedValue(cause)
    const { result } = renderApi(w)
    await expect(
      act(async () => {
        await result.current.login("a@b.dev", "pw")
      })
    ).rejects.toMatchObject({
      message: expect.stringMatching(/login\.locked .*login\.lockedRetry/),
      cause,
    })
  })

  it.each([
    ["60", /login\.duration\.minutes:1/],
    ["3600", /login\.duration\.hours:1/],
  ])("uses the next lockout unit at the %s second boundary", async (retryAfter, expected) => {
    const w = makeWires()
    mocks.apiPost.mockRejectedValue(lockedError(retryAfter))
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.login("a@b.dev", "pw")
      })
    ).rejects.toThrow(expected)
  })

  it.each(["not-a-number", "-1"])(
    "keeps a plain lockout message for unusable Retry-After value %s",
    async (retryAfter) => {
      const w = makeWires()
      const cause = lockedError(retryAfter)
      mocks.apiPost.mockRejectedValue(cause)
      const { result } = renderApi(w)

      await expect(
        act(async () => {
          await result.current.login("a@b.dev", "pw")
        })
      ).rejects.toMatchObject({ message: "login.locked", cause })
      expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
    }
  )
  describe("lockout Retry-After public behavior", () => {
    it("keeps zero retry-after as the plain locked error", async () => {
      const w = makeWires()
      const cause = lockedError("0")
      mocks.apiPost.mockRejectedValue(cause)
      const { result } = renderApi(w)

      await expect(
        act(async () => {
          await result.current.login("a@b.dev", "pw")
        })
      ).rejects.toMatchObject({ message: "login.locked", cause })
    })

    it("reports the rounded positive seconds in the login lockout error", async () => {
      const w = makeWires()
      const cause = lockedError("30")
      mocks.apiPost.mockRejectedValue(cause)
      const { result } = renderApi(w)

      await expect(
        act(async () => {
          await result.current.login("a@b.dev", "pw")
        })
      ).rejects.toMatchObject({
        message: "login.locked login.lockedRetry:login.duration.seconds:30",
        cause,
      })
    })
  })

  it("rethrows an Axios transport error when the response is absent", async () => {
    const w = makeWires()
    const error = new AxiosError("transport failure")
    mocks.apiPost.mockRejectedValue(error)
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.login("a@b.dev", "pw")
      })
    ).rejects.toBe(error)
  })

  it("completes login cleanly when updating the session signing key rejects", async () => {
    const w = makeWires({
      updateSessionSigningKey: vi.fn().mockRejectedValueOnce(new Error("keystore unavailable")),
    })
    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser(), session: { signing_key: "sk-reject" } },
    })
    const { result } = renderApi(w)

    let out: unknown = "unset"
    await act(async () => {
      out = await result.current.login("a@b.dev", "pw")
    })

    expect(out).toBe("signed-in")
    expect(w.updateSessionSigningKey).toHaveBeenCalledWith("sk-reject")
    expect(mocks.incrementSessionEpoch).toHaveBeenCalled()
    expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "u-1" }))
    expect(w.updatePendingMfa).toHaveBeenCalledWith(null)
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("re-throws non-423 errors unchanged (line 198)", async () => {
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    const w = makeWires()
    const boom = new Error("network down")
    mocks.apiPost.mockRejectedValue(boom)
    const { result } = renderApi(w)
    await expect(
      act(async () => {
        await result.current.login("a@b.dev", "pw")
      })
    ).rejects.toThrow("network down")
    expect(useLogoutNoticeStore.getState().notice).toBe("server-unconfirmed")
  })
})

// ---------------------------------------------------------------------------
// prefetchDashboardData — group_id branch + catch (lines 110-121)
// ---------------------------------------------------------------------------

describe("login → prefetchDashboardData branches", () => {
  it("skips dashboard prefetches in LHCI synthetic-auth builds", async () => {
    vi.stubEnv("VITE_LHCI", "true")
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({
      status: 200,
      data: { user: fullUser({ group_id: "grp-1" }) },
    })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("a@b.dev", "pw")
      await result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
    })

    expect(mocks.prefetchDashboardStories).not.toHaveBeenCalled()
    expect(mocks.prefetchDashboardNews).not.toHaveBeenCalled()
    expect(mocks.prefetchDashboardEvents).not.toHaveBeenCalled()
    expect(mocks.prefetchEventsListQuery).not.toHaveBeenCalled()
  })

  it("prefetches dashboard data after login and events when the user has a group_id", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({
      status: 200,
      data: { user: fullUser({ group_id: "grp-1" }) },
    })
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })

    await waitFor(() => {
      expect(mocks.prefetchDashboardStories).toHaveBeenCalledWith(expect.anything())
      expect(mocks.prefetchDashboardNews).toHaveBeenCalledWith(expect.anything(), "en")
      expect(mocks.prefetchDashboardEvents).toHaveBeenCalledWith(expect.anything())
      expect(mocks.prefetchEventsListQuery).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ language: "en", is_active: true, limit: 20 })
      )
    })
    expect(w.setUser).toHaveBeenCalled()
  })

  it("falls back to the configured language and normalizes non-English locales to Russian", async () => {
    mocks.i18n.resolvedLanguage = undefined
    mocks.i18n.language = "fr"
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: { user: fullUser() } })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })

    await waitFor(() =>
      expect(mocks.prefetchDashboardNews).toHaveBeenCalledWith(expect.anything(), "ru")
    )
  })

  it("uses English from the configured language when the resolved language is absent", async () => {
    mocks.i18n.resolvedLanguage = undefined
    mocks.i18n.language = "en"
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: { user: fullUser() } })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })

    await waitFor(() =>
      expect(mocks.prefetchDashboardNews).toHaveBeenCalledWith(expect.anything(), "en")
    )
  })

  it("defaults dashboard prefetching to Russian when i18n exposes no active language", async () => {
    mocks.i18n.resolvedLanguage = undefined
    mocks.i18n.language = undefined
    const w = makeWires({})
    mocks.apiPost.mockResolvedValue({
      status: 200,
      data: { user: fullUser({ group_id: "grp-1" }) },
    })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })

    await waitFor(() =>
      expect(mocks.prefetchEventsListQuery).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ language: "ru" })
      )
    )
  })

  it("suppresses dashboard prefetch diagnostics outside development", async () => {
    vi.stubEnv("DEV", false)
    mocks.prefetchDashboardStories.mockImplementationOnce(() => {
      throw new Error("prefetch unavailable")
    })
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: { user: fullUser() } })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })

    await waitFor(() => expect(mocks.prefetchDashboardStories).toHaveBeenCalled())
    expect(mocks.logWarning).not.toHaveBeenCalled()
  })

  it("reports dashboard prefetch failures in development", async () => {
    // The prefetch is deliberately best-effort, but diagnostics remain
    // visible to developers when a statically linked prefetch callback throws.
    vi.stubEnv("DEV", true)
    const failure = new Error("prefetch unavailable")
    mocks.prefetchDashboardStories.mockImplementationOnce(() => {
      throw failure
    })
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: { user: fullUser() } })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })

    await waitFor(() => expect(mocks.prefetchDashboardStories).toHaveBeenCalled())
    expect(mocks.logWarning).toHaveBeenCalledWith(
      "Failed to prefetch dashboard data",
      expect.objectContaining({ error: failure })
    )
  })

  it("prefetches dashboard queries into the latest QueryClient after a provider swap", async () => {
    const firstClient = new QueryClient()
    const secondClient = new QueryClient()
    let activeClient = firstClient
    const swappableWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={activeClient}>{children}</QueryClientProvider>
    )
    const w = makeWires()
    mocks.apiPost.mockResolvedValueOnce({ status: 200, data: { user: fullUser() } })
    const { result, rerender } = renderHook(
      () =>
        useAuthApi(
          w.user,
          w.setUser,
          w.updatePendingMfa,
          w.handleUnauthorized,
          w.updateSessionSigningKey,
          w.authOperation,
          w.setAuthOperation,
          w.resetEtagCache,
          w.pendingMfa
        ),
      { wrapper: swappableWrapper }
    )

    activeClient = secondClient
    rerender()

    await act(async () => {
      await result.current.login("a@b.dev", "pw")
    })

    await waitFor(() => {
      expect(mocks.prefetchDashboardStories).toHaveBeenCalledOnce()
      expect(mocks.prefetchDashboardNews).toHaveBeenCalledOnce()
      expect(mocks.prefetchDashboardEvents).toHaveBeenCalledOnce()
    })
    expect(mocks.prefetchDashboardStories.mock.calls[0]?.[0]).toBe(secondClient)
    expect(mocks.prefetchDashboardNews.mock.calls[0]?.[0]).toBe(secondClient)
    expect(mocks.prefetchDashboardEvents.mock.calls[0]?.[0]).toBe(secondClient)
  })
})

// ---------------------------------------------------------------------------
// logout — lines 214-230
// ---------------------------------------------------------------------------

describe("logout", () => {
  const generationStorageKey = "ecosystem.session.generation.v1"
  // A tab that leaves only itself keeps storage, worker caches and siblings as they are.
  const localSignOut = { broadcast: false, persist: false, purgeWorkerCache: false }
  // A sign-out chosen here sends every tab to the plain login page.
  const explicitSignOut = { signedOut: true }
  const unconfirmedSignOut = { signedOut: true, unconfirmed: true }
  const seedCurrentGeneration = (nonce: string) => {
    localStorage.setItem(generationStorageKey, JSON.stringify({ nonce, hash: `profile-${nonce}` }))
    acceptBrowserSessionGeneration()
  }
  const restoreGeneration = (previous: string | null) => {
    if (previous === null) localStorage.removeItem(generationStorageKey)
    else localStorage.setItem(generationStorageKey, previous)
    acceptBrowserSessionGeneration()
  }

  it("posts /auth/logout + clears consent when user present (lines 216-223)", async () => {
    const w = makeWires({ user: fullUser() })
    mocks.hasPushConsent.mockReturnValue(true)
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.logout()
    })
    expect(mocks.setPushConsent).toHaveBeenCalledWith(false)
    expect(mocks.apiPost).toHaveBeenCalledWith("/auth/logout")
    expect(w.handleUnauthorized).toHaveBeenCalled()
  })

  it("discards the ending session's offline records before signing out", async () => {
    const w = makeWires({ user: fullUser() })
    mocks.captureOfflineSession.mockReturnValue("session-A")
    let finishDiscard!: () => void
    mocks.discardOfflineSession.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishDiscard = resolve
        })
    )
    const { result } = renderApi(w)

    let signOut!: Promise<unknown>
    await act(async () => {
      signOut = result.current.logout()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    // The answer to the sign-out request may clear this origin's storage, so it waits.
    expect(mocks.discardOfflineSession).toHaveBeenCalledExactlyOnceWith("session-A")
    expect(mocks.apiPost).not.toHaveBeenCalled()

    await act(async () => {
      finishDiscard()
      await signOut
    })
    expect(mocks.apiPost).toHaveBeenCalledWith("/auth/logout")
    expect(w.handleUnauthorized).toHaveBeenCalledOnce()
  })

  it("discards nothing for a session that was never verified", async () => {
    const w = makeWires({ user: fullUser() })
    mocks.captureOfflineSession.mockReturnValue("session-A")
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.logout()
    })
    expect(mocks.discardOfflineSession).toHaveBeenCalledWith("session-A")

    mocks.captureOfflineSession.mockReturnValue(null)
    await act(async () => {
      await result.current.logout()
    })
    expect(mocks.discardOfflineSession).toHaveBeenCalledOnce()
  })

  it("unbinds this browser endpoint on the server before ending the session", async () => {
    const w = makeWires({ user: fullUser() })
    const order: string[] = []
    mocks.releasePushServerBinding.mockImplementation(async () => {
      order.push("release")
    })
    mocks.apiPost.mockImplementation(async (url: unknown) => {
      order.push(String(url))
      return { status: 200, data: {} }
    })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.logout()
    })

    // The unbind needs the still-valid session, so it must finish first.
    expect(order).toEqual(["release", "/auth/logout"])
    expect(mocks.setPushConsent).not.toHaveBeenCalled()
    expect(w.handleUnauthorized).toHaveBeenCalledOnce()
  })

  it("still ends the session when the push unbind fails", async () => {
    const w = makeWires({ user: fullUser() })
    const failure = new Error("unbind failed")
    mocks.releasePushServerBinding.mockRejectedValue(failure)
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.logout()
    })

    expect(mocks.logWarning).toHaveBeenCalledWith("Failed to release push binding on logout")
    expect(mocks.apiPost).toHaveBeenCalledWith("/auth/logout")
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(w.handleUnauthorized).toHaveBeenCalledOnce()
  })

  it("skips the logout POST when there is no user, still unauthorizes (line 216 false branch)", async () => {
    const w = makeWires({ user: null })
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.logout()
    })
    expect(mocks.apiPost).not.toHaveBeenCalled()
    expect(mocks.releasePushServerBinding).not.toHaveBeenCalled()
    // A local no-op has no server proof and must not claim that logout was confirmed,
    // here or to the sibling tabs its broadcast signs out.
    expect(useLogoutNoticeStore.getState().notice).toBe("server-unconfirmed")
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(unconfirmedSignOut)
  })

  it("says so here too when there was no account to ask the server about", async () => {
    const w = makeWires({ user: null })
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.logout()
    })
    // The tab no longer hears its own broadcast, so it records this itself.
    expect(useLogoutNoticeStore.getState().notice).toBe("server-unconfirmed")
  })

  it("continues confirmed current-session cleanup when generation persistence fails", async () => {
    const previousGeneration = localStorage.getItem(generationStorageKey)
    seedCurrentGeneration("current-generation")
    const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    const w = makeWires({ user: fullUser() })
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    mocks.apiPost.mockRejectedValueOnce(new Error("follow-up logout failed after DELETE"))
    const { result } = renderApi(w)

    try {
      await act(async () => {
        await result.current.logout({ serverRevocationConfirmed: true })
      })

      expect(mocks.apiPost).toHaveBeenCalledWith("/auth/logout")
      expect(localStorage.getItem(generationStorageKey)).toContain("current-generation")
      expect(useLogoutNoticeStore.getState().notice).toBeNull()
      expect(w.handleUnauthorized).toHaveBeenCalledOnce()
      expect(mocks.logWarning).toHaveBeenCalledWith(
        "Logout request failed after the current session was revoked"
      )
    } finally {
      storageWrite.mockRestore()
      restoreGeneration(previousGeneration)
    }
  })

  it("does not post after failed rotation yields to a successor generation", async () => {
    let resolveRelease!: () => void
    let releaseSettled = false
    const releasePending = new Promise<void>((resolve) => {
      resolveRelease = () => {
        releaseSettled = true
        resolve()
      }
    })
    mocks.releasePushServerBinding.mockReturnValueOnce(releasePending)
    const previousGeneration = localStorage.getItem(generationStorageKey)
    seedCurrentGeneration("account-a-generation")
    const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    const w = makeWires({ user: fullUser({ id: "account-a" }) })
    const { result, rerender } = renderApi(w)
    let pending: Promise<boolean> | undefined

    try {
      act(() => {
        pending = result.current.logout()
      })
      await waitFor(() => expect(mocks.releasePushServerBinding).toHaveBeenCalledOnce())

      // Model a successor tab replacing the shared origin generation while A waits.
      localStorage.setItem(
        generationStorageKey,
        JSON.stringify({ nonce: "account-b-generation", hash: "account-b-profile" })
      )
      w.user = fullUser({ id: "account-b" })
      rerender()
      await act(async () => {
        resolveRelease()
        await pending
      })

      expect(mocks.apiPost).not.toHaveBeenCalled()
      expect(w.handleUnauthorized).not.toHaveBeenCalled()
    } finally {
      storageWrite.mockRestore()
      if (!releaseSettled) resolveRelease()
      if (pending) await act(async () => pending?.catch(() => undefined))
      restoreGeneration(previousGeneration)
    }
  })

  it("does not use failed-rotation fallback for a stale pre-binding", async () => {
    const previousGeneration = localStorage.getItem(generationStorageKey)
    seedCurrentGeneration("account-a-generation")
    // The active tab has already moved to B, but A has not accepted that generation.
    localStorage.setItem(
      generationStorageKey,
      JSON.stringify({ nonce: "account-b-generation", hash: "account-b-profile" })
    )
    const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    const w = makeWires({ user: fullUser({ id: "account-a" }) })
    const { result } = renderApi(w)

    try {
      let signedOut: boolean | undefined
      await act(async () => {
        signedOut = await result.current.logout()
      })

      // B's cookies never carry A's logout; A still leaves locally, without
      // clearing shared storage or signing B's tabs out.
      expect(mocks.apiPost).not.toHaveBeenCalled()
      expect(mocks.releasePushServerBinding).not.toHaveBeenCalled()
      expect(localStorage.getItem(generationStorageKey)).toContain("account-b-generation")
      // B's tab owns the service worker's shared caches, so A leaves them alone.
      expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(localSignOut)
      expect(signedOut).toBe(true)
      expect(useLogoutNoticeStore.getState()).toMatchObject({
        notice: "server-unconfirmed",
        signedOut: true,
      })
      expect(mocks.logWarning).toHaveBeenCalledExactlyOnceWith(
        "Server logout could not be confirmed; local cleanup will continue"
      )
    } finally {
      storageWrite.mockRestore()
      restoreGeneration(previousGeneration)
    }
  })

  it("does not post an old-account logout after push release yields to a successor", async () => {
    let resolveRelease!: () => void
    let releaseSettled = false
    const releasePending = new Promise<void>((resolve) => {
      resolveRelease = () => {
        releaseSettled = true
        resolve()
      }
    })
    mocks.releasePushServerBinding.mockReturnValueOnce(releasePending)
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    const w = makeWires({ user: fullUser({ id: "account-a" }) })
    const { result, rerender } = renderApi(w)
    let pending: Promise<boolean> | undefined

    try {
      act(() => {
        pending = result.current.logout()
      })
      await waitFor(() => expect(mocks.releasePushServerBinding).toHaveBeenCalledOnce())
      rotateBrowserSession()
      w.user = fullUser({ id: "account-b" })
      rerender()
      await act(async () => {
        resolveRelease()
        await pending
      })

      expect(mocks.apiPost).not.toHaveBeenCalled()
      expect(useLogoutNoticeStore.getState().notice).toBe("server-unconfirmed")
      expect(w.handleUnauthorized).not.toHaveBeenCalled()
    } finally {
      if (!releaseSettled) resolveRelease()
      if (pending) await act(async () => pending?.catch(() => undefined))
    }
  })

  it("clears the notice when current-session revocation is confirmed after user state clears", async () => {
    const w = makeWires({ user: null })
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.logout({ serverRevocationConfirmed: true })
    })

    expect(mocks.apiPost).not.toHaveBeenCalled()
    expect(mocks.releasePushServerBinding).not.toHaveBeenCalled()
    expect(useLogoutNoticeStore.getState().notice).toBeNull()
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(explicitSignOut)
  })

  it("keeps B's logout uncertainty when A's delayed successful logout arrives", async () => {
    let resolveAccountA!: (value: { status: number; data: object }) => void
    let accountASettled = false
    const accountAResponse = new Promise<{ status: number; data: object }>((resolve) => {
      resolveAccountA = (value) => {
        accountASettled = true
        resolve(value)
      }
    })
    mocks.apiPost
      .mockImplementationOnce(() => accountAResponse)
      .mockRejectedValueOnce(new Error("account B logout unavailable"))
    const w = makeWires({ user: fullUser({ id: "account-a" }) })
    const { result, rerender } = renderApi(w)
    let pendingAccountA: Promise<boolean> | undefined

    try {
      act(() => {
        pendingAccountA = result.current.logout()
      })
      await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(1))

      rotateBrowserSession()
      w.user = fullUser({ id: "account-b" })
      rerender()
      await act(async () => {
        await result.current.logout()
      })
      expect(mocks.apiPost).toHaveBeenCalledTimes(2)
      expect(useLogoutNoticeStore.getState().notice).toBe("server-unconfirmed")
      expect(w.handleUnauthorized).toHaveBeenCalledOnce()

      await act(async () => {
        resolveAccountA({ status: 200, data: {} })
        await pendingAccountA
      })

      expect(useLogoutNoticeStore.getState().notice).toBe("server-unconfirmed")
      expect(w.handleUnauthorized).toHaveBeenCalledOnce()
      // A's late answer finds B on screen: it reports the supersession and changes nothing.
      await expect(pendingAccountA).resolves.toBe(false)
      expect(mocks.logWarning.mock.calls).toEqual([
        ["Server logout could not be confirmed; local cleanup will continue"],
        ["Logout was superseded by another session change"],
      ])
    } finally {
      if (!accountASettled) resolveAccountA({ status: 200, data: {} })
      if (pendingAccountA) await act(async () => pendingAccountA?.catch(() => undefined))
    }
  })

  it("keeps a fixed in-memory notice when server logout cannot be confirmed", async () => {
    const w = makeWires({ user: fullUser() })
    mocks.apiPost.mockRejectedValue(new Error("sensitive transport detail"))
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.logout()
    })
    expect(useLogoutNoticeStore.getState().notice).toBe("server-unconfirmed")
    expect(mocks.logWarning).toHaveBeenCalledWith(
      "Server logout could not be confirmed; local cleanup will continue"
    )
    expect(JSON.stringify(mocks.logWarning.mock.calls)).not.toContain("sensitive transport detail")
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(w.handleUnauthorized).toHaveBeenCalledOnce()
  })

  it("does not show uncertainty after a current-session revoke was confirmed", async () => {
    const w = makeWires({ user: fullUser() })
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    mocks.apiPost.mockRejectedValue(new Error("follow-up logout failed"))
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.logout({ serverRevocationConfirmed: true })
    })
    expect(useLogoutNoticeStore.getState().notice).toBeNull()
    expect(mocks.logWarning).toHaveBeenCalledWith(
      "Logout request failed after the current session was revoked"
    )
    expect(mocks.logError).not.toHaveBeenCalled()
    expect(w.handleUnauthorized).toHaveBeenCalledOnce()
  })

  it("ignores a delayed logout failure after a successor account is confirmed", async () => {
    let rejectLogout!: (reason: Error) => void
    mocks.apiPost.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectLogout = reject
        })
    )
    const w = makeWires({ user: fullUser({ id: "account-a" }) })
    const { result, rerender } = renderApi(w)
    let pending!: Promise<boolean>
    act(() => {
      pending = result.current.logout()
    })
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledWith("/auth/logout"))

    rotateBrowserSession()
    w.user = fullUser({ id: "account-b" })
    rerender()
    await act(async () => {
      rejectLogout(new Error("account A response detail"))
      await pending
    })

    expect(useLogoutNoticeStore.getState().notice).toBeNull()
    expect(w.handleUnauthorized).not.toHaveBeenCalled()
    expect(JSON.stringify(mocks.logWarning.mock.calls)).not.toContain("account A response detail")
    expect(mocks.logWarning).toHaveBeenCalledExactlyOnceWith(
      "Logout was superseded by another session change"
    )
  })

  it("finishes a confirmed logout whose Clear-Site-Data removed the session marker", async () => {
    const w = makeWires({ user: fullUser() })
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    mocks.apiPost.mockImplementationOnce(async () => {
      // The browser applies the response's Clear-Site-Data before the request settles.
      localStorage.clear()
      return { status: 200, data: {} }
    })
    const { result } = renderApi(w)
    let signedOut: boolean | undefined

    await act(async () => {
      signedOut = await result.current.logout()
    })

    expect(signedOut).toBe(true)
    expect(mocks.apiPost).toHaveBeenCalledExactlyOnceWith("/auth/logout")
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(explicitSignOut)
    expect(useLogoutNoticeStore.getState()).toMatchObject({ notice: null, signedOut: true })
    expect(mocks.logWarning).not.toHaveBeenCalled()
    // The signed-out tab binds to the cleared marker, so its next sign-in is not refused.
    expect(isCurrentBrowserSession()).toBe(true)
  })

  it("signs the same account out locally when a cleared response meets a successor's marker", async () => {
    const w = makeWires({ user: fullUser({ id: "account-a" }) })
    mocks.apiPost.mockImplementationOnce(async () => {
      localStorage.clear()
      // Another tab signs in before this response is handled.
      localStorage.setItem(
        generationStorageKey,
        JSON.stringify({ nonce: "successor-generation", hash: "successor-profile" })
      )
      return { status: 200, data: {} }
    })
    const { result } = renderApi(w)
    let signedOut: boolean | undefined

    await act(async () => {
      signedOut = await result.current.logout()
    })

    // Account A is still on screen here, so it leaves without touching the successor.
    expect(signedOut).toBe(true)
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(localSignOut)
    expect(useLogoutNoticeStore.getState()).toMatchObject({ notice: null, signedOut: true })
    expect(localStorage.getItem(generationStorageKey)).toContain("successor-generation")
    expect(mocks.logWarning).toHaveBeenCalledExactlyOnceWith(
      "Logout lost its browser session; this tab signs its account out locally"
    )
  })

  const logoutFailure = (status?: number, data?: unknown, headers: Record<string, string> = {}) => {
    const failure = new AxiosError("logout failed")
    if (status !== undefined) {
      failure.response = { status, headers, data, statusText: "", config: {} as never }
    }
    return failure
  }
  const sessionRevokedProblem = {
    type: "https://api.university.edu/probs/session-revoked",
    title: "Unauthorized",
    status: 401,
    detail: "session expired or revoked",
  }

  it.each([
    ["a 401 without a body", () => logoutFailure(401, {})],
    ["the tenant boundary's 401", () => logoutFailure(401, { detail: "credentials_invalid" })],
    ["the gateway's revoked-session 401", () => logoutFailure(401, sessionRevokedProblem)],
    [
      "a 403 whose problem type says the session is revoked",
      () => logoutFailure(403, { ...sessionRevokedProblem, status: 403, title: "Forbidden" }),
    ],
  ] as const)(
    "treats %s on logout as a session the server already ended",
    async (_label, failure) => {
      const w = makeWires({ user: fullUser() })
      useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
      mocks.apiPost.mockRejectedValueOnce(failure())
      const { result } = renderApi(w)
      let signedOut: boolean | undefined

      await act(async () => {
        signedOut = await result.current.logout()
      })

      expect(signedOut).toBe(true)
      expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(explicitSignOut)
      expect(useLogoutNoticeStore.getState()).toMatchObject({ notice: null, signedOut: true })
      expect(mocks.logWarning).not.toHaveBeenCalled()
    }
  )

  it.each([
    ["a server error", () => logoutFailure(500, {})],
    ["no response", () => logoutFailure()],
    [
      "an unavailable session store",
      () => logoutFailure(503, { error: "auth_service_unavailable" }),
    ],
    [
      "a CSRF rejection",
      () =>
        logoutFailure(
          403,
          { type: "about:blank", title: "Forbidden", status: 403, detail: "CSRF token mismatch" },
          { "x-csrf-rejected": "1" }
        ),
    ],
    [
      "another 403 problem",
      () => logoutFailure(403, { type: "https://api.university.edu/probs/forbidden" }),
    ],
    ["a 403 with a text body", () => logoutFailure(403, "Forbidden")],
    ["a 403 without a body", () => logoutFailure(403, null)],
    [
      "a revoked-session problem under another status",
      () => logoutFailure(404, sessionRevokedProblem),
    ],
    ["a failure outside Axios", () => new TypeError("Failed to fetch")],
  ] as const)("keeps logout uncertainty for %s", async (_label, failure) => {
    const w = makeWires({ user: fullUser() })
    mocks.apiPost.mockRejectedValueOnce(failure())
    const { result } = renderApi(w)
    let signedOut: boolean | undefined

    await act(async () => {
      signedOut = await result.current.logout()
    })

    expect(signedOut).toBe(true)
    // Sibling tabs share the cookies, so the broadcast carries the doubt.
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(unconfirmedSignOut)
    expect(useLogoutNoticeStore.getState()).toMatchObject({
      notice: "server-unconfirmed",
      signedOut: true,
    })
  })

  it("signs a denied tab out locally without uncertainty after a confirmed revocation", async () => {
    const previousGeneration = localStorage.getItem(generationStorageKey)
    localStorage.setItem(generationStorageKey, "not-json")
    const w = makeWires({ user: fullUser() })
    const { result } = renderApi(w)

    try {
      let signedOut: boolean | undefined
      await act(async () => {
        signedOut = await result.current.logout({ serverRevocationConfirmed: true })
      })

      expect(signedOut).toBe(true)
      expect(mocks.apiPost).not.toHaveBeenCalled()
      expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(localSignOut)
      expect(useLogoutNoticeStore.getState()).toMatchObject({ notice: null, signedOut: true })
      expect(mocks.logWarning).not.toHaveBeenCalled()
    } finally {
      restoreGeneration(previousGeneration)
    }
  })

  it("ignores a retained denied logout after unmount", async () => {
    const previousGeneration = localStorage.getItem(generationStorageKey)
    localStorage.setItem(generationStorageKey, "not-json")
    const w = makeWires({ user: fullUser() })
    const { result, unmount } = renderApi(w)
    const actions = result.current
    unmount()

    try {
      await expect(actions.logout()).resolves.toBe(false)
      expect(w.handleUnauthorized).not.toHaveBeenCalled()
      expect(useLogoutNoticeStore.getState()).toMatchObject({ notice: null, signedOut: false })
    } finally {
      restoreGeneration(previousGeneration)
    }
  })

  it("uses the latest signed-in profile when logout follows an auth-state rerender", async () => {
    const w = makeWires({ user: null })
    const { result, rerender } = renderApi(w)
    w.user = fullUser({ id: "current-account" })
    rerender()

    await act(async () => {
      await result.current.logout()
    })

    expect(mocks.apiPost).toHaveBeenCalledTimes(1)
    expect(mocks.apiPost).toHaveBeenCalledWith("/auth/logout")
    expect(w.handleUnauthorized).toHaveBeenCalledTimes(1)
  })
  it("joins a repeated sign-out to the one whose response cleared site data", async () => {
    const w = makeWires({ user: fullUser() })
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    let respond!: () => void
    mocks.apiPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          respond = () => {
            // The browser applies the response's Clear-Site-Data before the request settles.
            localStorage.clear()
            resolve({ status: 200, data: {} })
          }
        })
    )
    const { result } = renderApi(w)
    let first!: Promise<boolean>
    let second!: Promise<boolean>

    act(() => {
      first = result.current.logout()
    })
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledOnce())
    act(() => {
      second = result.current.logout()
    })
    expect(second).toBe(first)

    let outcomes: boolean[] = []
    await act(async () => {
      respond()
      outcomes = await Promise.all([first, second])
    })

    // One transition owns the confirmed answer, so the tab really leaves.
    expect(outcomes).toEqual([true, true])
    expect(mocks.apiPost).toHaveBeenCalledExactlyOnceWith("/auth/logout")
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(explicitSignOut)
    expect(useLogoutNoticeStore.getState()).toMatchObject({ notice: null, signedOut: true })
    expect(mocks.logWarning).not.toHaveBeenCalled()
    expect(isCurrentBrowserSession()).toBe(true)

    // A later sign-out starts afresh.
    mocks.apiPost.mockClear()
    await act(async () => {
      await result.current.logout()
    })
    expect(mocks.apiPost).toHaveBeenCalledExactlyOnceWith("/auth/logout")
  })

  it("lets a caller that joins a running sign-out report the revocation it confirmed", async () => {
    const w = makeWires({ user: fullUser() })
    let fail!: () => void
    mocks.apiPost.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new Error("follow-up logout failed"))
        })
    )
    const { result } = renderApi(w)
    let first!: Promise<boolean>
    let joined!: Promise<boolean>

    act(() => {
      first = result.current.logout()
    })
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledOnce())
    act(() => {
      joined = result.current.logout({ serverRevocationConfirmed: true })
    })
    await act(async () => {
      fail()
      await first
    })

    await expect(joined).resolves.toBe(true)
    expect(mocks.apiPost).toHaveBeenCalledOnce()
    expect(useLogoutNoticeStore.getState().notice).toBeNull()
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(explicitSignOut)
    expect(mocks.logWarning).toHaveBeenCalledExactlyOnceWith(
      "Logout request failed after the current session was revoked"
    )
  })

  it("signs the same account out locally when another tab's sign-in arrives before the request", async () => {
    let resolveRelease!: () => void
    mocks.releasePushServerBinding.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveRelease = resolve
      })
    )
    const w = makeWires({ user: fullUser({ id: "account-a" }) })
    const { result } = renderApi(w)
    let pending!: Promise<boolean>

    act(() => {
      pending = result.current.logout()
    })
    await waitFor(() => expect(mocks.releasePushServerBinding).toHaveBeenCalledOnce())
    // Another tab signs in; this tab still shows account A.
    rotateBrowserSession()
    await act(async () => {
      resolveRelease()
      await pending
    })

    await expect(pending).resolves.toBe(true)
    // The successor's cookies never carry A's logout.
    expect(mocks.apiPost).not.toHaveBeenCalled()
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(localSignOut)
    expect(useLogoutNoticeStore.getState()).toMatchObject({
      notice: "server-unconfirmed",
      signedOut: true,
    })
    expect(mocks.logWarning.mock.calls).toEqual([
      ["Logout lost its browser session; this tab signs its account out locally"],
      ["Server logout could not be confirmed; local cleanup will continue"],
    ])
  })

  it("signs the same account out locally when its failed request lost the session", async () => {
    const failure = new AxiosError("unavailable", "ERR_BAD_RESPONSE")
    failure.response = {
      status: 503,
      headers: {},
      data: { detail: "private response detail" },
      statusText: "",
      config: {} as never,
    }
    mocks.apiPost.mockImplementationOnce(async () => {
      // Another tab signs in while this request is in flight.
      rotateBrowserSession()
      throw failure
    })
    const w = makeWires({ user: fullUser({ id: "account-a" }) })
    const { result } = renderApi(w)
    let signedOut: boolean | undefined

    await act(async () => {
      signedOut = await result.current.logout()
    })

    expect(signedOut).toBe(true)
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(localSignOut)
    expect(useLogoutNoticeStore.getState()).toMatchObject({
      notice: "server-unconfirmed",
      signedOut: true,
    })
    expect(mocks.logWarning.mock.calls).toEqual([
      ["Logout lost its browser session; this tab signs its account out locally"],
      ["Server logout could not be confirmed; local cleanup will continue"],
    ])
    expect(JSON.stringify(mocks.logWarning.mock.calls)).not.toContain("private response detail")
  })

  it("keeps logout uncertainty for a 403 whose body is a callable with a revoked type", async () => {
    const callableBody = Object.assign(() => undefined, {
      type: "https://api.university.edu/probs/session-revoked",
    })
    const failure = new AxiosError("logout failed", undefined, undefined, undefined, {
      status: 403,
      headers: {},
      data: callableBody,
      statusText: "Forbidden",
      config: { headers: new AxiosHeaders() },
    })
    const w = makeWires({ user: fullUser() })
    mocks.apiPost.mockRejectedValueOnce(failure)
    const { result } = renderApi(w)
    let signedOut: boolean | undefined

    await act(async () => {
      signedOut = await result.current.logout()
    })

    expect(signedOut).toBe(true)
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(unconfirmedSignOut)
    expect(useLogoutNoticeStore.getState()).toMatchObject({
      notice: "server-unconfirmed",
      signedOut: true,
    })
  })

  it("uses the latest unauthorized handler for a denied local sign-out after rerender", async () => {
    const previousGeneration = localStorage.getItem(generationStorageKey)
    localStorage.setItem(generationStorageKey, "not-json")
    const firstHandler = vi.fn()
    const secondHandler = vi.fn()
    const w = makeWires({ user: fullUser(), handleUnauthorized: firstHandler })
    const { result, rerender } = renderApi(w)
    w.handleUnauthorized = secondHandler
    rerender()

    try {
      await act(async () => {
        await result.current.logout({ serverRevocationConfirmed: true })
      })

      expect(secondHandler).toHaveBeenCalledExactlyOnceWith(localSignOut)
      expect(firstHandler).not.toHaveBeenCalled()
    } finally {
      restoreGeneration(previousGeneration)
    }
  })

  it("does not adopt a cleared browser session marker when server logout failed", async () => {
    const handleUnauthorized = vi.fn(() => {
      localStorage.removeItem(generationStorageKey)
    })
    const w = makeWires({ user: fullUser(), handleUnauthorized })
    mocks.apiPost.mockRejectedValueOnce(new Error("server unavailable"))
    const { result } = renderApi(w)
    let signedOut: boolean | undefined

    await act(async () => {
      signedOut = await result.current.logout()
    })

    expect(signedOut).toBe(true)
    expect(handleUnauthorized).toHaveBeenCalledExactlyOnceWith(unconfirmedSignOut)
    expect(isCurrentBrowserSession()).toBe(false)
    expect(useLogoutNoticeStore.getState().notice).toBe("server-unconfirmed")
  })

  it("reports supersession without local sign-out when an anonymous logout loses its session", async () => {
    const w = makeWires({ user: null })
    mocks.captureOfflineSession.mockReturnValue("session-anon")
    mocks.discardOfflineSession.mockImplementationOnce(async () => {
      rotateBrowserSession()
    })
    const { result } = renderApi(w)
    let signedOut: boolean | undefined

    await act(async () => {
      signedOut = await result.current.logout()
    })

    expect(signedOut).toBe(false)
    expect(w.handleUnauthorized).not.toHaveBeenCalled()
    expect(mocks.logWarning).toHaveBeenCalledExactlyOnceWith(
      "Logout was superseded by another session change"
    )
  })

  it("keeps logout uncertainty when a second unconfirmed caller joins a failing sign-out", async () => {
    const w = makeWires({ user: fullUser() })
    const logoutResponse = deferred<never>()
    mocks.apiPost.mockImplementationOnce(() => logoutResponse.promise)
    const { result } = renderApi(w)
    let first!: Promise<boolean>
    let joined!: Promise<boolean>

    act(() => {
      first = result.current.logout()
    })
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledOnce())
    act(() => {
      joined = result.current.logout()
    })
    expect(joined).toBe(first)

    await act(async () => {
      logoutResponse.reject(new Error("logout unavailable"))
      await first
    })

    await expect(joined).resolves.toBe(true)
    expect(useLogoutNoticeStore.getState().notice).toBe("server-unconfirmed")
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith(unconfirmedSignOut)
  })

  it("keeps joining account B's active sign-out after account A's superseded sign-out settles", async () => {
    const accountAResponse = deferred<{ status: number; data: object }>()
    const accountBResponse = deferred<{ status: number; data: object }>()
    mocks.apiPost
      .mockImplementationOnce(() => accountAResponse.promise)
      .mockImplementationOnce(() => accountBResponse.promise)
    const w = makeWires({ user: fullUser({ id: "account-a" }) })
    const { result, rerender } = renderApi(w)
    let flightA!: Promise<boolean>
    let flightB!: Promise<boolean>
    let joinedB!: Promise<boolean>

    act(() => {
      flightA = result.current.logout()
    })
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(1))

    rotateBrowserSession()
    w.user = fullUser({ id: "account-b" })
    rerender()
    act(() => {
      flightB = result.current.logout()
    })
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(2))

    await act(async () => {
      accountAResponse.resolve({ status: 200, data: {} })
      await flightA
    })
    await expect(flightA).resolves.toBe(false)

    act(() => {
      joinedB = result.current.logout()
    })
    expect(joinedB).toBe(flightB)
    expect(mocks.apiPost).toHaveBeenCalledTimes(2)

    await act(async () => {
      accountBResponse.resolve({ status: 200, data: {} })
      await Promise.all([flightB, joinedB])
    })
    await expect(joinedB).resolves.toBe(true)
    expect(mocks.apiPost).toHaveBeenCalledTimes(2)
  })
})

// ---------------------------------------------------------------------------
// submitMfaChallenge — lines 232-304
// ---------------------------------------------------------------------------

describe("submitMfaChallenge", () => {
  it("no-ops when authOperation is in-flight (line ~240)", async () => {
    const w = makeWires({ authOperation: true })
    const { result } = renderApi(w)
    let accepted: boolean | undefined
    await act(async () => {
      accepted = await result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
    })
    expect(accepted).toBe(false)
    expect(mocks.apiPost).not.toHaveBeenCalled()
  })

  it("does not submit when authOperation becomes in-flight after MFA callback creation", async () => {
    const storageKey = "ecosystem.session.generation.v1"
    const previousGeneration = localStorage.getItem(storageKey)
    const w = makeWires({
      pendingMfa: { status: "mfa_required", user_id: "u-1", methods: [], reason: "login" },
    })
    let unmount = () => {}

    try {
      acceptBrowserSessionGeneration()
      const stillOwnsCapturedSession = captureSessionEpoch()
      const { result, rerender, unmount: unmountHook } = renderApi(w)
      unmount = unmountHook
      w.authOperation = true
      rerender()

      await act(async () => {
        await result.current.submitMfaChallenge({
          code: "123456",
          challengeToken: "ct",
        })
      })

      expect(stillOwnsCapturedSession()).toBe(true)
      expect(localStorage.getItem(storageKey)).toBe(previousGeneration)
      expect(mocks.apiPost).not.toHaveBeenCalled()
      expect(w.setAuthOperation).not.toHaveBeenCalled()
      expect(w.setUser).not.toHaveBeenCalled()
      expect(w.updatePendingMfa).not.toHaveBeenCalled()
    } finally {
      unmount()
      if (previousGeneration === null) localStorage.removeItem(storageKey)
      else localStorage.setItem(storageKey, previousGeneration)
      acceptBrowserSessionGeneration()
    }
  })

  it("verifies a totp challenge and signs the session in (lines 243-279)", async () => {
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    const w = makeWires({ updateSessionSigningKey: vi.fn(() => invalidateSessionEpoch()) })
    mocks.apiPost.mockResolvedValue({
      status: 200,
      data: { user: fullUser(), session: { signing_key: "sk-2" } },
    })
    const { result } = renderApi(w)
    let accepted: boolean | undefined
    await act(async () => {
      accepted = await result.current.submitMfaChallenge({
        method: "totp",
        code: "654321",
        challengeToken: "ct-1",
      })
    })
    expect(accepted).toBe(true)
    expect(mocks.apiPost).toHaveBeenCalledWith(
      "/auth/mfa/verify",
      expect.objectContaining({
        method: "totp",
        code: "654321",
        challenge_token: "ct-1",
      }),
      expect.objectContaining({ skipRateLimitQueue: true })
    )
    expect(w.updateSessionSigningKey).toHaveBeenCalledWith("sk-2")
    expect(w.setAuthOperation).toHaveBeenCalledTimes(2)
    expect(w.setAuthOperation).toHaveBeenNthCalledWith(1, true)
    expect(w.setAuthOperation).toHaveBeenNthCalledWith(2, false)
    expect(mocks.incrementSessionEpoch).toHaveBeenCalled()
    expect(w.setUser).toHaveBeenCalled()
    expect(useLogoutNoticeStore.getState().notice).toBeNull()

    await waitFor(() => {
      expect(mocks.prefetchDashboardStories).toHaveBeenCalledWith(expect.anything())
      expect(mocks.prefetchDashboardNews).toHaveBeenCalledWith(expect.anything(), "en")
      expect(mocks.prefetchDashboardEvents).toHaveBeenCalledWith(expect.anything())
    })
    expect(mocks.prefetchEventsListQuery).not.toHaveBeenCalled()
  })

  it("starts an MFA sign-in without anything the previous sign-out left behind", async () => {
    useLogoutNoticeStore.setState({
      notice: "server-unconfirmed",
      signedOut: true,
      failed: true,
    })
    const w = makeWires({ pendingMfa: { reason: "login" } as PendingMfaState })
    mocks.apiPost.mockResolvedValueOnce({ status: 200, data: { user: fullUser() } })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
    })

    expect(w.setUser).toHaveBeenCalledOnce()
    expect(useLogoutNoticeStore.getState()).toMatchObject({
      notice: null,
      signedOut: false,
      failed: false,
    })
  })

  it("keeps unauthenticated MFA online while retaining the server key after a failed rotation", async () => {
    const key = "ecosystem.session.generation.v1"
    const previous = localStorage.getItem(key)
    const original = JSON.stringify({ nonce: "owned-generation", hash: "profile-owned" })
    localStorage.setItem(key, original)
    acceptBrowserSessionGeneration()
    const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    const w = makeWires({ pendingMfa: { reason: "login" } as PendingMfaState })
    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser({ id: "mfa-account" }), session: { signing_key: "mfa-key" } },
    })
    const { result } = renderApi(w)

    try {
      await act(async () => {
        await result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
      })

      expect(mocks.apiPost).toHaveBeenCalledWith(
        "/auth/mfa/verify",
        expect.objectContaining({ code: "123456", challenge_token: "ct" }),
        expect.anything()
      )
      expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "mfa-account" }))
      expect(w.updateSessionSigningKey).toHaveBeenCalledWith("mfa-key")
      expect(localStorage.getItem(key)).toBe(original)
    } finally {
      storageWrite.mockRestore()
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
      acceptBrowserSessionGeneration()
    }
  })

  it("blocks unauthenticated MFA from an invalid generation without sending the request", async () => {
    const key = "ecosystem.session.generation.v1"
    const previous = localStorage.getItem(key)
    localStorage.setItem(key, "not-json")
    acceptBrowserSessionGeneration()
    const w = makeWires({ pendingMfa: { reason: "login" } as PendingMfaState })
    const { result } = renderApi(w)

    try {
      await expect(
        act(async () => {
          await result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
        })
      ).rejects.toThrow("login.sessionChanged")
      expect(mocks.apiPost).not.toHaveBeenCalled()
      expect(w.setAuthOperation).not.toHaveBeenCalled()
      expect(w.updateSessionSigningKey).not.toHaveBeenCalled()
    } finally {
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
      acceptBrowserSessionGeneration()
    }
  })
  it("does not let a stale unauthenticated MFA challenge replace a successor session", async () => {
    const key = "ecosystem.session.generation.v1"
    const previous = localStorage.getItem(key)
    localStorage.setItem(key, JSON.stringify({ nonce: "tab-a", hash: "profile-a" }))
    acceptBrowserSessionGeneration()
    localStorage.setItem(key, JSON.stringify({ nonce: "tab-b", hash: "profile-b" }))
    const w = makeWires({ pendingMfa: { reason: "login" } as PendingMfaState })
    const { result } = renderApi(w)

    try {
      await expect(
        act(async () => {
          await result.current.submitMfaChallenge({ code: "123456", challengeToken: "old-ct" })
        })
      ).rejects.toThrow("login.sessionChanged")
      expect(mocks.apiPost).not.toHaveBeenCalled()
      expect(localStorage.getItem(key)).toContain("tab-b")
      expect(w.setAuthOperation).not.toHaveBeenCalled()
      expect(w.setUser).not.toHaveBeenCalled()
    } finally {
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
      acceptBrowserSessionGeneration()
    }
  })

  it("sends an empty challenge token when the optional token is absent", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: { user: fullUser() } })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.submitMfaChallenge({ code: "654321" })
    })

    expect(mocks.apiPost).toHaveBeenCalledWith(
      "/auth/mfa/verify",
      expect.objectContaining({ challenge_token: "" }),
      expect.anything()
    )
  })

  it("throws ChallengeLockedError on 423 (lines 282-289)", async () => {
    const w = makeWires()
    mocks.apiPost.mockRejectedValue(lockedError("90"))
    const { result } = renderApi(w)
    let caught: unknown
    await act(async () => {
      try {
        await result.current.submitMfaChallenge({ code: "1", challengeToken: "ct" })
      } catch (error) {
        caught = error
      }
    })
    expect(caught).toBeInstanceOf(ChallengeLockedError)
    expect((caught as ChallengeLockedError).refreshable).toBe(false)
    expect((caught as ChallengeLockedError).message).toBe(
      "login.locked login.lockedRetry:login.duration.minutes:2"
    )
    expect(mocks.apiPost).toHaveBeenCalledTimes(1)
  })

  it("throws ChallengeLockedError (plain message) on 423 with no retry-after", async () => {
    const w = makeWires()
    mocks.apiPost.mockRejectedValue(lockedError())
    const { result } = renderApi(w)
    let caught: unknown
    await act(async () => {
      try {
        await result.current.submitMfaChallenge({ code: "1", challengeToken: "ct" })
      } catch (e) {
        caught = e
      }
    })
    expect(caught).toBeInstanceOf(ChallengeLockedError)
    expect((caught as Error).message).toContain("login.locked")
  })

  it("rethrows an Axios MFA transport error without dereferencing response", async () => {
    const w = makeWires()
    const error = new AxiosError("MFA transport failure")
    mocks.apiPost.mockRejectedValue(error)
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.submitMfaChallenge({ code: "1", challengeToken: "ct" })
      })
    ).rejects.toBe(error)
  })

  it("re-throws non-423 errors unchanged (line 290)", async () => {
    const w = makeWires()
    mocks.apiPost.mockRejectedValue(new Error("server 500"))
    const { result } = renderApi(w)
    await expect(
      act(async () => {
        await result.current.submitMfaChallenge({ code: "1", challengeToken: "ct" })
      })
    ).rejects.toThrow("server 500")
  })

  it("leaves auth state untouched for a malformed successful payload", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: {} })
    const { result } = renderApi(w)
    let accepted: boolean | undefined

    await act(async () => {
      accepted = await result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
    })

    expect(accepted).toBe(false)
    expect(w.setUser).not.toHaveBeenCalled()
    expect(w.updatePendingMfa).not.toHaveBeenCalled()
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })
})

// ---------------------------------------------------------------------------
// The key of a new sign-in takes a moment to prepare
// ---------------------------------------------------------------------------

type ApiResult = ReturnType<typeof renderApi>["result"]

describe.each([
  ["a password sign-in", (api: ApiResult) => api.current.login("a@b.dev", "pw"), null],
  [
    "a second factor",
    (api: ApiResult) => api.current.submitMfaChallenge({ code: "1", challengeToken: "ct" }),
    false,
  ],
])("%s and the key install", (_label, signIn, refused) => {
  const answer = () =>
    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser(), session: { signing_key: "sk-1" } },
    })

  const run = async (w: Wires) => {
    const { result } = renderApi(w)
    let outcome: unknown = "unset"
    await act(async () => {
      outcome = await signIn(result)
    })
    return outcome
  }

  it("shows nobody when another tab signs in while the key is prepared", async () => {
    const w = makeWires({
      updateSessionSigningKey: vi.fn(async () => {
        await Promise.resolve()
        localStorage.setItem(
          "ecosystem.session.generation.v1",
          JSON.stringify({ nonce: "other-tab", hash: null })
        )
      }),
    })
    answer()

    expect(await run(w)).toBe(refused)

    expect(w.setUser).not.toHaveBeenCalled()
    expect(w.updatePendingMfa).not.toHaveBeenCalled()
    expect(mocks.incrementSessionEpoch).not.toHaveBeenCalled()
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("accepts the account although the install itself moves the browser session", async () => {
    const w = makeWires({
      updateSessionSigningKey: vi.fn(() => {
        rotateBrowserSession()
        return Promise.resolve()
      }),
    })
    answer()

    await run(w)

    expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "u-1" }))
  })
})

// ---------------------------------------------------------------------------
// requireMfa — lines 306-330
// ---------------------------------------------------------------------------

describe("requireMfa", () => {
  it("returns step-up pending state on 202 (lines 308-315)", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({
      status: 202,
      data: { status: "mfa_required", user_id: "u-1", methods: [] },
    })
    const { result } = renderApi(w)
    let out: { reason?: string } | null = null
    await act(async () => {
      out = await result.current.requireMfa()
    })
    expect(out).toMatchObject({ reason: "step-up" })
    expect(w.updatePendingMfa).toHaveBeenCalledWith(expect.objectContaining({ reason: "step-up" }))
  })

  it("returns null when status is not 202 (line 316)", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: {} })
    const { result } = renderApi(w)
    let out: unknown = "x"
    await act(async () => {
      out = await result.current.requireMfa()
    })
    expect(out).toBeNull()
  })

  it("ends the session through handleUnauthorized and returns null on 401", async () => {
    const w = makeWires()
    const err = new AxiosError("unauth")
    err.response = { status: 401, headers: {}, data: {}, statusText: "", config: {} as never }
    mocks.apiPost.mockRejectedValue(err)
    const { result } = renderApi(w)
    let out: unknown = "x"
    await act(async () => {
      out = await result.current.requireMfa()
    })
    expect(out).toBeNull()
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith()
  })

  it("returns null on 409 'already fresh' (lines 323-326)", async () => {
    const w = makeWires()
    const err = new AxiosError("conflict")
    err.response = { status: 409, headers: {}, data: {}, statusText: "", config: {} as never }
    mocks.apiPost.mockRejectedValue(err)
    const { result } = renderApi(w)
    let out: unknown = "x"
    await act(async () => {
      out = await result.current.requireMfa()
    })
    expect(out).toBeNull()
  })

  it("rethrows a non-Axios response-shaped 401 without ending the session", async () => {
    const w = makeWires()
    const error = Object.assign(new Error("application-level failure"), {
      response: { status: 401 },
    })
    mocks.apiPost.mockRejectedValueOnce(error)
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.requireMfa()
      })
    ).rejects.toBe(error)
    expect(w.handleUnauthorized).not.toHaveBeenCalled()
    expect(w.updatePendingMfa).not.toHaveBeenCalled()
    expect(w.setUser).not.toHaveBeenCalled()
  })

  it("rethrows an Axios error without a response from step-up", async () => {
    const w = makeWires()
    const error = new AxiosError("step-up transport failure")
    mocks.apiPost.mockRejectedValue(error)
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.requireMfa()
      })
    ).rejects.toBe(error)
  })

  it("re-throws other errors (lines 328-329)", async () => {
    const w = makeWires()
    mocks.apiPost.mockRejectedValue(new Error("nope"))
    const { result } = renderApi(w)
    await expect(
      act(async () => {
        await result.current.requireMfa()
      })
    ).rejects.toThrow("nope")
  })

  it("re-throws non-auth Axios failures", async () => {
    const w = makeWires()
    const err = new AxiosError("upstream unavailable")
    err.response = { status: 500, headers: {}, data: {}, statusText: "", config: {} as never }
    mocks.apiPost.mockRejectedValue(err)
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.requireMfa()
      })
    ).rejects.toBe(err)
  })

  it("uses the latest pending-MFA updater when requireMfa succeeds after rerender", async () => {
    const firstUpdater = vi.fn()
    const secondUpdater = vi.fn()
    const w = makeWires({ updatePendingMfa: firstUpdater })
    const { result, rerender } = renderApi(w)
    w.updatePendingMfa = secondUpdater
    rerender()

    mocks.apiPost.mockResolvedValueOnce({
      status: 202,
      data: { status: "mfa_required", user_id: "u-1", methods: [] },
    })

    await act(async () => {
      await result.current.requireMfa()
    })

    expect(secondUpdater).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: "step-up", user_id: "u-1" })
    )
    expect(firstUpdater).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// refresh — lines 332-354
// ---------------------------------------------------------------------------

describe("refresh", () => {
  it("does not restore a profile after logout overtakes refresh", async () => {
    let finish!: (value: User) => void
    mocks.fetchCurrentUser.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const w = makeWires({ user: fullUser() })
    const { result } = renderApi(w)
    let pending!: Promise<void>
    act(() => {
      pending = result.current.refresh()
    })
    await act(() => result.current.logout())
    await act(async () => {
      finish(fullUser())
      await pending
    })
    expect(w.setUser).not.toHaveBeenCalled()
    await vi.dynamicImportSettled()
    expect(mocks.syncPushForConfirmedIdentity).not.toHaveBeenCalled()
  })

  it("does not let a stale refresh 401 clear a newly signed-in profile", async () => {
    const storageKey = "ecosystem.session.generation.v1"
    const previousGeneration = localStorage.getItem(storageKey)
    let finishCurrentUser!: (value: User) => void
    let rejectCurrentUser!: (reason: unknown) => void
    let refreshSettled = false
    let refreshPending!: Promise<void>
    const rerenderHook: { current?: () => void } = {}
    const replacement = fullUser({ id: "new-account", email: "new@b.dev" })
    const handleUnauthorized = vi.fn(() => {
      w.user = null
      rerenderHook.current?.()
    })
    const w: Wires = makeWires({
      user: fullUser({ id: "old-account", email: "old@b.dev" }),
      handleUnauthorized,
    })
    mocks.fetchCurrentUser.mockImplementationOnce(
      () =>
        new Promise<User>((resolve, reject) => {
          finishCurrentUser = resolve
          rejectCurrentUser = reject
        })
    )
    const { result, rerender } = renderApi(w)
    rerenderHook.current = rerender

    try {
      act(() => {
        refreshPending = result.current.refresh()
      })
      await act(() => result.current.logout())
      expect(w.user).toBeNull()
      handleUnauthorized.mockClear()

      mocks.apiPost.mockResolvedValueOnce({
        status: 200,
        data: { user: replacement },
      } as never)
      await act(async () => {
        await result.current.login("new@b.dev", "password")
      })
      w.user = replacement
      rerender()

      const unauthorized = new AxiosError("stale unauthorized")
      unauthorized.response = {
        status: 401,
        headers: {},
        data: {},
        statusText: "Unauthorized",
        config: {} as never,
      }
      await act(async () => {
        rejectCurrentUser(unauthorized)
        refreshSettled = true
        await refreshPending
      })

      expect(w.setUser).toHaveBeenCalledWith(replacement)
      expect(handleUnauthorized).not.toHaveBeenCalled()
      expect(w.user).toBe(replacement)
    } finally {
      if (!refreshSettled && finishCurrentUser) {
        finishCurrentUser(fullUser({ id: "old-account", email: "old@b.dev" }))
        await act(async () => {
          await refreshPending
        })
      }
      if (previousGeneration === null) localStorage.removeItem(storageKey)
      else localStorage.setItem(storageKey, previousGeneration)
      acceptBrowserSessionGeneration()
    }
  })

  it("resets etag cache, fetches profile + sets user (lines 332-346)", async () => {
    const w = makeWires()
    mocks.fetchCurrentUser.mockResolvedValue(fullUser())
    mocks.hasPushConsent.mockReturnValue(true)
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.refresh()
    })
    expect(w.resetEtagCache).toHaveBeenCalled()
    expect(mocks.fetchCurrentUser).toHaveBeenCalled()
    expect(w.setUser).toHaveBeenCalled()
    await vi.dynamicImportSettled()
    expect(mocks.syncPushForConfirmedIdentity).toHaveBeenCalledWith({ expectedUserId: "u-1" })
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("finishes the refresh without waiting for the identity-gated push sync", async () => {
    const w = makeWires()
    mocks.fetchCurrentUser.mockResolvedValue(fullUser())
    // The gate only resolves after authOperation is cleared; awaiting it
    // inside the refresh would deadlock.
    mocks.syncPushForConfirmedIdentity.mockReturnValue(new Promise(() => {}))
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.refresh()
    })

    await vi.dynamicImportSettled()
    expect(mocks.syncPushForConfirmedIdentity).toHaveBeenCalledOnce()
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("calls handleUnauthorized on a 401 from fetchCurrentUser (lines 347-350)", async () => {
    const w = makeWires()
    const err = new AxiosError("unauth")
    err.response = { status: 401, headers: {}, data: {}, statusText: "", config: {} as never }
    mocks.fetchCurrentUser.mockRejectedValue(err)
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.refresh()
    })
    expect(w.handleUnauthorized).toHaveBeenCalled()
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("swallows non-401 fetch errors without unauthorizing", async () => {
    const w = makeWires()
    mocks.fetchCurrentUser.mockRejectedValue(new Error("flaky"))
    const { result } = renderApi(w)
    await act(async () => {
      await result.current.refresh()
    })
    expect(w.handleUnauthorized).not.toHaveBeenCalled()
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("swallows an Axios refresh error when the response is absent", async () => {
    const w = makeWires()
    const error = new AxiosError("refresh transport failure")
    mocks.fetchCurrentUser.mockRejectedValue(error)
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.refresh()
    })

    expect(w.handleUnauthorized).not.toHaveBeenCalled()
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("logs an asynchronous push-sync failure after refresh", async () => {
    const w = makeWires()
    const failure = new Error("push unavailable")
    mocks.fetchCurrentUser.mockResolvedValue(fullUser())
    mocks.syncPushForConfirmedIdentity.mockRejectedValue(failure)
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.refresh()
    })

    await waitFor(() =>
      expect(mocks.logWarning).toHaveBeenCalledWith(
        "Push sync after authentication failed",
        failure
      )
    )
    expect(w.handleUnauthorized).not.toHaveBeenCalled()
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("uses the latest unauthorized handler when refresh follows callback rerender", async () => {
    const previousHandler = vi.fn()
    const currentHandler = vi.fn()
    const w = makeWires({ handleUnauthorized: previousHandler })
    const { result, rerender } = renderApi(w)
    w.handleUnauthorized = currentHandler
    rerender()

    const unauthorized = new AxiosError("unauthorized")
    unauthorized.response = {
      status: 401,
      headers: {},
      data: {},
      statusText: "Unauthorized",
      config: {} as never,
    }
    mocks.fetchCurrentUser.mockRejectedValueOnce(unauthorized)

    await act(async () => {
      await result.current.refresh()
    })

    expect(currentHandler).toHaveBeenCalledTimes(1)
    expect(previousHandler).not.toHaveBeenCalled()
  })

  it("clears an unconfirmed logout notice after a successful profile refresh", async () => {
    useLogoutNoticeStore.setState({ notice: "server-unconfirmed" })
    const w = makeWires()
    mocks.fetchCurrentUser.mockResolvedValueOnce(fullUser())
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.refresh()
    })

    expect(useLogoutNoticeStore.getState().notice).toBeNull()
    expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "u-1" }))
  })

  it("dispatches refresh when invoked synchronously inside useLayoutEffect on mount", async () => {
    const w = makeWires()
    const profile = fullUser({ id: "layout-refreshed" })
    mocks.fetchCurrentUser.mockResolvedValueOnce(profile)
    let pending: Promise<void> | undefined

    renderHook(
      () => {
        const auth = useAuthApi(
          w.user,
          w.setUser,
          w.updatePendingMfa,
          w.handleUnauthorized,
          w.updateSessionSigningKey,
          w.authOperation,
          w.setAuthOperation,
          w.resetEtagCache,
          w.pendingMfa
        )
        const { refresh } = auth
        useLayoutEffect(() => {
          pending = refresh()
        }, [refresh])
        return auth
      },
      { wrapper }
    )

    await act(async () => {
      await pending
    })

    expect(mocks.fetchCurrentUser).toHaveBeenCalledOnce()
    expect(w.setUser).toHaveBeenCalledWith(profile)
  })
})

describe("useAuthApi — residual defensive branches", () => {
  it("returns no signing key for an absent response value", () => {
    expect(extractSigningKey(null)).toBeNull()
    expect(extractSigningKey(undefined)).toBeNull()
  })

  it("returns no key when a response has no usable session signing key", () => {
    expect(extractSigningKey({})).toBeNull()
    expect(extractSigningKey({ session: null })).toBeNull()
    expect(extractSigningKey({ session: { signing_key: "" } })).toBeNull()
    expect(extractSigningKey({ session: { signing_key: "valid-key" } })).toBe("valid-key")
  })

  it("rejects a null token response as invalid", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValue({ status: 200, data: null } as never)
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.login("a@b.dev", "pw")
      })
    ).rejects.toThrow("Invalid response from server")
  })

  it("formats lockouts measured in hours", async () => {
    const w = makeWires()
    const cause = lockedError("7200")
    mocks.apiPost.mockRejectedValue(cause)
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.login("a@b.dev", "pw")
      })
    ).rejects.toMatchObject({
      message: "login.locked login.lockedRetry:login.duration.hours:2",
      cause,
    })
  })

  it("logs a push-sync rejection after login without failing the login", async () => {
    const w = makeWires()
    const failure = new Error("push sync unavailable")
    mocks.apiPost.mockResolvedValue({ status: 200, data: { user: fullUser() } })
    mocks.syncPushForConfirmedIdentity.mockRejectedValue(failure)
    const { result } = renderApi(w)

    let out: unknown = "x"
    await act(async () => {
      out = await result.current.login("a@b.dev", "pw")
    })

    expect(out).toBe("signed-in")
    await waitFor(() =>
      expect(mocks.logWarning).toHaveBeenCalledWith(
        "Push sync after authentication failed",
        failure
      )
    )
  })

  it("hands push sync to the identity gate after an MFA verification", async () => {
    const w = makeWires()
    const failure = new Error("push sync unavailable")
    mocks.apiPost.mockResolvedValue({ status: 200, data: { user: fullUser({ id: "mfa-user" }) } })
    mocks.syncPushForConfirmedIdentity.mockRejectedValue(failure)
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
    })

    await vi.dynamicImportSettled()
    expect(mocks.syncPushForConfirmedIdentity).toHaveBeenCalledWith({
      expectedUserId: "mfa-user",
    })
    await waitFor(() =>
      expect(mocks.logWarning).toHaveBeenCalledWith(
        "Push sync after authentication failed",
        failure
      )
    )
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })
})

describe("late authentication responses", () => {
  it.each(["login", "mfa"])("ignores a late %s response after logout", async (operation) => {
    let finish!: (value: {
      status: number
      data: { user: User; session: { signing_key: string } }
    }) => void
    mocks.apiPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const w = makeWires()
    const { result } = renderApi(w)
    let pending!: Promise<unknown>
    act(() => {
      pending =
        operation === "login"
          ? result.current.login("a@b.dev", "pw")
          : result.current.submitMfaChallenge({
              method: "totp",
              code: "123456",
              challengeToken: "challenge",
            })
    })
    await act(() => result.current.logout())
    await act(async () => {
      finish({ status: 200, data: { user: fullUser(), session: { signing_key: "old-key" } } })
      await pending
    })
    expect(w.setUser).not.toHaveBeenCalled()
    expect(w.updateSessionSigningKey).not.toHaveBeenCalled()
  })
})

describe("same-tab sign-in after a failed session-key rotation", () => {
  const generationKey = "ecosystem.session.generation.v1"
  // This tab's rotation failed while it owned the marker; a sign-out's
  // Clear-Site-Data may then have removed it.
  const latchFailedRotation = ({ clearSiteData = true } = {}) => {
    localStorage.setItem(generationKey, JSON.stringify({ nonce: "owned", hash: "profile-owned" }))
    acceptBrowserSessionGeneration()
    const storageWrite = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    try {
      rotateBrowserSession()
    } finally {
      storageWrite.mockRestore()
    }
    if (clearSiteData) localStorage.removeItem(generationKey)
    expect(hasFailedBrowserSessionRotation()).toBe(true)
  }
  const signedIn = (id: string) => ({
    status: 200,
    data: { user: fullUser({ id }), session: { signing_key: `${id}-key` } },
  })
  // The latch must be gone before the new key is installed, and no earlier.
  const watchKeyInstall = (w: Wires) => {
    const latchedAtInstall: boolean[] = []
    w.updateSessionSigningKey = vi.fn(() => {
      latchedAtInstall.push(hasFailedBrowserSessionRotation())
    })
    return latchedAtInstall
  }

  it("signs in again with a password once the server confirms a new session", async () => {
    latchFailedRotation()
    const w = makeWires({ user: null })
    const latchedAtInstall = watchKeyInstall(w)
    let latchedDuringRequest: boolean | undefined
    mocks.apiPost.mockImplementationOnce(async () => {
      latchedDuringRequest = hasFailedBrowserSessionRotation()
      return signedIn("next-account")
    })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("next@example.com", "password")
    })

    expect(latchedDuringRequest).toBe(true)
    expect(latchedAtInstall).toEqual([false])
    expect(w.updateSessionSigningKey).toHaveBeenCalledWith("next-account-key")
    expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "next-account" }))
    expect(hasFailedBrowserSessionRotation()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
  })

  it("signs in again through MFA once the server confirms a new session", async () => {
    latchFailedRotation()
    const w = makeWires({ user: null })
    const latchedAtInstall = watchKeyInstall(w)
    mocks.apiPost.mockResolvedValueOnce({
      status: 202,
      data: { status: "mfa_required", user_id: "mfa-account", methods: [] },
    })
    const { result, rerender } = renderApi(w)
    let challenge: PendingMfaState | null = null
    await act(async () => {
      challenge = (await result.current.login("mfa@example.com", "password")) as PendingMfaState
    })
    expect(challenge).toMatchObject({ reason: "login" })
    expect(hasFailedBrowserSessionRotation()).toBe(true)

    w.pendingMfa = challenge
    rerender()
    mocks.apiPost.mockResolvedValueOnce(signedIn("mfa-account"))
    let accepted: boolean | undefined
    await act(async () => {
      accepted = await result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
    })

    expect(accepted).toBe(true)
    expect(latchedAtInstall).toEqual([false])
    expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "mfa-account" }))
    expect(hasFailedBrowserSessionRotation()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
  })

  it("keeps the latch after a refused password, and a retry still recovers", async () => {
    latchFailedRotation()
    const w = makeWires({ user: null })
    const refused = new AxiosError("unauthorized")
    refused.response = { status: 401, headers: {}, data: {}, statusText: "", config: {} as never }
    mocks.apiPost.mockRejectedValueOnce(refused)
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.login("next@example.com", "wrong-password")
      })
    ).rejects.toBe(refused)
    expect(w.setUser).not.toHaveBeenCalled()
    expect(hasFailedBrowserSessionRotation()).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)

    mocks.apiPost.mockResolvedValueOnce(signedIn("next-account"))
    await act(async () => {
      await result.current.login("next@example.com", "password")
    })
    expect(hasFailedBrowserSessionRotation()).toBe(false)
    expect(isCurrentBrowserSession()).toBe(true)
  })

  it("keeps the latch for a sign-in answer without a new session key", async () => {
    latchFailedRotation()
    const w = makeWires({ user: null })
    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser({ id: "keyless" }), session: null },
    })
    const { result } = renderApi(w)

    await act(async () => {
      await result.current.login("next@example.com", "password")
    })

    expect(w.updateSessionSigningKey).toHaveBeenCalledWith(null)
    expect(hasFailedBrowserSessionRotation()).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)
  })

  it("keeps the latch for an MFA sign-in answer without a new session key", async () => {
    latchFailedRotation()
    const w = makeWires({ user: null })
    mocks.apiPost.mockResolvedValueOnce({
      status: 202,
      data: { status: "mfa_required", user_id: "keyless-mfa", methods: [] },
    })
    const { result, rerender } = renderApi(w)
    let challenge: PendingMfaState | null = null
    await act(async () => {
      challenge = (await result.current.login("mfa@example.com", "password")) as PendingMfaState
    })
    w.pendingMfa = challenge
    rerender()

    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser({ id: "keyless-mfa" }), session: null },
    })
    let accepted: boolean | undefined
    await act(async () => {
      accepted = await result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
    })

    expect(accepted).toBe(true)
    expect(w.updateSessionSigningKey).toHaveBeenCalledWith(null)
    expect(hasFailedBrowserSessionRotation()).toBe(true)
    expect(isCurrentBrowserSession()).toBe(false)
  })

  it("keeps the latch when another tab signs in while the request is in flight", async () => {
    latchFailedRotation()
    const w = makeWires({ user: null })
    mocks.apiPost.mockImplementationOnce(async () => {
      localStorage.setItem(
        generationKey,
        JSON.stringify({ nonce: "sibling", hash: "profile-sibling" })
      )
      return signedIn("next-account")
    })
    const { result } = renderApi(w)
    let outcome: LoginOutcome | undefined

    await act(async () => {
      outcome = await result.current.login("next@example.com", "password")
    })

    expect(outcome).toBeNull()
    expect(w.setUser).not.toHaveBeenCalled()
    expect(w.updateSessionSigningKey).not.toHaveBeenCalled()
    expect(hasFailedBrowserSessionRotation()).toBe(true)
  })

  it("still refuses a latched login over a removed marker while this tab shows an account", async () => {
    latchFailedRotation()
    const w = makeWires({ user: fullUser({ id: "shown-account" }) })
    const { result } = renderApi(w)

    await expect(
      act(async () => {
        await result.current.login("next@example.com", "password")
      })
    ).rejects.toThrow("login.sessionChanged")
    expect(mocks.apiPost).not.toHaveBeenCalled()
    expect(hasFailedBrowserSessionRotation()).toBe(true)
  })

  it("keeps the latch through a confirmed sign-out, and the next sign-in recovers", async () => {
    latchFailedRotation({ clearSiteData: false })
    const w = makeWires({ user: fullUser({ id: "owned-account" }) })
    const storageWrite = vi.spyOn(Storage.prototype, "setItem")
    mocks.apiPost.mockImplementationOnce(async () => {
      // The response's Clear-Site-Data removes the marker as the request settles.
      localStorage.clear()
      return { status: 200, data: {} }
    })
    const signedOutView = renderApi(w)
    let signedOut: boolean | undefined

    try {
      await act(async () => {
        signedOut = await signedOutView.result.current.logout()
      })
      // A latched tab writes no successor marker on its way out.
      expect(storageWrite).not.toHaveBeenCalledWith(generationKey, expect.anything())
    } finally {
      storageWrite.mockRestore()
    }
    expect(signedOut).toBe(true)
    expect(mocks.apiPost).toHaveBeenCalledWith("/auth/logout")
    expect(w.handleUnauthorized).toHaveBeenCalledExactlyOnceWith({ signedOut: true })
    expect(hasFailedBrowserSessionRotation()).toBe(true)

    const next = makeWires({ user: null })
    mocks.apiPost.mockResolvedValueOnce(signedIn("next-account"))
    const { result } = renderApi(next)
    await act(async () => {
      await result.current.login("next@example.com", "password")
    })
    expect(next.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "next-account" }))
    expect(hasFailedBrowserSessionRotation()).toBe(false)
  })
})

describe("login MFA browser-session boundary", () => {
  it("rotates the browser session at the login MFA boundary", async () => {
    const w = makeWires()
    mocks.apiPost.mockResolvedValueOnce({
      status: 202,
      data: { status: "mfa_required", user_id: "u-1", methods: [] },
    })
    const { result, rerender } = renderApi(w)
    let challenge: PendingMfaState | null = null
    await act(async () => {
      challenge = (await result.current.login("a@b.dev", "pw")) as PendingMfaState
    })
    expect(challenge).toMatchObject({ reason: "login" })
    if (challenge === null) throw new Error("Expected a login MFA challenge")

    w.pendingMfa = challenge
    rerender()
    const challengeSessionWork = captureSessionEpoch()
    expect(challengeSessionWork()).toBe(true)

    let resolveVerification!: (value: {
      status: number
      data: { user: User; session: { signing_key: string } }
    }) => void
    mocks.apiPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveVerification = resolve
        })
    )
    let verification!: Promise<boolean>
    act(() => {
      verification = result.current.submitMfaChallenge({
        method: "totp",
        code: "123456",
        challengeToken: "ct-login",
      })
    })

    try {
      expect(challengeSessionWork()).toBe(false)
    } finally {
      await act(async () => {
        resolveVerification({
          status: 200,
          data: { user: fullUser(), session: { signing_key: "sk-login" } },
        })
        await verification
      })
    }

    expect(w.updateSessionSigningKey).toHaveBeenCalledWith("sk-login")
    expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "u-1" }))
  })

  it("completes login MFA verification cleanly when updating the session signing key rejects", async () => {
    const w = makeWires({
      updateSessionSigningKey: vi.fn().mockRejectedValueOnce(new Error("keystore unavailable")),
    })
    mocks.apiPost.mockResolvedValueOnce({
      status: 200,
      data: { user: fullUser(), session: { signing_key: "sk-mfa-reject" } },
    })
    const { result } = renderApi(w)

    let verified = false
    await act(async () => {
      verified = await result.current.submitMfaChallenge({
        method: "totp",
        code: "123456",
        challengeToken: "ct-login",
      })
    })

    expect(verified).toBe(true)
    expect(w.updateSessionSigningKey).toHaveBeenCalledWith("sk-mfa-reject")
    expect(mocks.incrementSessionEpoch).toHaveBeenCalled()
    expect(w.setUser).toHaveBeenCalledWith(expect.objectContaining({ id: "u-1" }))
    expect(w.updatePendingMfa).toHaveBeenCalledWith(null)
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })
})

describe("authenticated MFA step-up", () => {
  it("switches accounts after login MFA even when a prior user is still present", async () => {
    const priorUser = fullUser({ id: "prior-account" })
    const nextUser = fullUser({ id: "new-account" })
    const w = makeWires({ user: priorUser })
    const loginChallengeResponse = {
      status: "mfa_required",
      user_id: "new-account",
      methods: [
        {
          method: "totp",
          challenge_token: "new-account-challenge",
          challenge_expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    } satisfies PendingMfaResponse
    mocks.apiPost
      .mockResolvedValueOnce({
        status: 202,
        data: loginChallengeResponse,
      })
      .mockResolvedValueOnce({
        status: 200,
        data: { user: nextUser, session: { signing_key: "new-account-key" } },
      })
    const { result, rerender } = renderApi(w)
    const challengeHolder: { current: PendingMfaState | null } = { current: null }

    await act(async () => {
      challengeHolder.current = (await result.current.login(
        "new@example.com",
        "password"
      )) as PendingMfaState
    })

    const loginChallenge = challengeHolder.current
    expect(loginChallenge).toMatchObject({ reason: "login", user_id: "new-account" })
    expect(w.setUser).not.toHaveBeenCalled()
    expect(w.updatePendingMfa).toHaveBeenCalledWith(loginChallenge)

    if (loginChallenge === null) throw new Error("Expected a login MFA challenge")
    const loginTotpMethod = loginChallenge.methods.find(({ method }) => method === "totp")
    if (!loginTotpMethod) throw new Error("Expected the login challenge to include TOTP")
    w.pendingMfa = loginChallenge
    rerender()

    await act(async () => {
      await result.current.submitMfaChallenge({
        method: "totp",
        code: "123456",
        challengeToken: loginTotpMethod.challenge_token,
      })
    })

    expect(w.updateSessionSigningKey).toHaveBeenCalledWith("new-account-key")
    expect(w.setUser).toHaveBeenCalledWith(nextUser)
    expect(w.updatePendingMfa).toHaveBeenLastCalledWith(null)
  })

  it("preserves the same account's captured retry lifetime and signing key", async () => {
    const currentUser = fullUser()
    const w = makeWires({ user: currentUser, pendingMfa: { reason: "step-up" } as PendingMfaState })
    mocks.apiPost.mockResolvedValue({
      status: 200,
      data: { user: currentUser, session: { signing_key: "same-session-key" } },
    } as never)
    const { result } = renderApi(w)
    const retryOwnsSession = captureSessionEpoch()
    await act(() =>
      result.current.submitMfaChallenge({
        method: "totp",
        code: "123456",
        challengeToken: "step-up",
      })
    )
    expect(retryOwnsSession()).toBe(true)
    expect(w.setUser).toHaveBeenCalledWith(currentUser)
    expect(w.updateSessionSigningKey).not.toHaveBeenCalled()
    expect(mocks.incrementSessionEpoch).not.toHaveBeenCalled()
    await vi.dynamicImportSettled()
    expect(mocks.syncPushForConfirmedIdentity).not.toHaveBeenCalled()
  })

  it("rejects another account's profile returned to an authenticated step-up", async () => {
    const w = makeWires({ user: fullUser(), pendingMfa: { reason: "step-up" } as PendingMfaState })
    mocks.apiPost.mockResolvedValue({
      status: 200,
      data: { user: fullUser({ id: "other-account" }) },
    } as never)
    const { result } = renderApi(w)
    await expect(
      act(() =>
        result.current.submitMfaChallenge({
          method: "totp",
          code: "123456",
          challengeToken: "step-up",
        })
      )
    ).rejects.toThrow("MFA response does not match")
    expect(w.setUser).not.toHaveBeenCalled()
  })

  it("ignores an authenticated step-up verification when the session epoch changes mid-flight", async () => {
    const verifyResponse = deferred<{ status: number; data: { user: User } }>()
    mocks.apiPost.mockImplementationOnce(() => verifyResponse.promise)
    const currentUser = fullUser()
    const w = makeWires({
      user: currentUser,
      pendingMfa: { status: "mfa_required", user_id: "u-1", methods: [], reason: "step-up" },
    })
    const { result } = renderApi(w)
    let pending!: Promise<boolean>

    act(() => {
      pending = result.current.submitMfaChallenge({
        method: "totp",
        code: "123456",
        challengeToken: "step-up",
      })
    })
    invalidateSessionEpoch()

    let accepted: boolean | undefined
    await act(async () => {
      verifyResponse.resolve({ status: 200, data: { user: currentUser } })
      accepted = await pending
    })

    expect(accepted).toBe(false)
    expect(w.setUser).not.toHaveBeenCalled()
    expect(w.updatePendingMfa).not.toHaveBeenCalled()
  })
})

describe("authentication cancellation boundaries", () => {
  it.each(["login", "mfa", "refresh", "requireMfa"] as const)(
    "does not apply a late %s failure after unmount",
    async (operation) => {
      let reject!: (reason: Error) => void
      const response = new Promise<never>((_resolve, fail) => {
        reject = fail
      })
      if (operation === "refresh") mocks.fetchCurrentUser.mockReturnValueOnce(response)
      else mocks.apiPost.mockReturnValueOnce(response)
      const w = makeWires()
      const { result, unmount } = renderApi(w)
      let pending!: Promise<unknown>
      act(() => {
        pending =
          operation === "login"
            ? result.current.login("a@b.dev", crypto.randomUUID())
            : operation === "mfa"
              ? result.current.submitMfaChallenge({ code: "123456" })
              : result.current[operation]()
      })
      unmount()
      reject(lockedError())
      await expect(pending).resolves.toBe(
        operation === "login" || operation === "requireMfa"
          ? null
          : operation === "mfa"
            ? false
            : undefined
      )
      expect(w.setUser).not.toHaveBeenCalled()
      expect(w.handleUnauthorized).not.toHaveBeenCalled()
      expect(w.updatePendingMfa).not.toHaveBeenCalled()
      expect(w.setAuthOperation).not.toHaveBeenCalledWith(false)
    }
  )

  it.each(["refresh", "requireMfa", "submitMfaChallenge"] as const)(
    "does not dispatch retained %s actions after unmount",
    async (operation) => {
      const { result, unmount } = renderApi(makeWires({ user: fullUser() }))
      const actions = result.current
      unmount()
      if (operation === "submitMfaChallenge") await actions.submitMfaChallenge({ code: "123456" })
      else await actions[operation]()
      expect(mocks.apiPost).not.toHaveBeenCalled()
      expect(mocks.fetchCurrentUser).not.toHaveBeenCalled()
    }
  )

  it("drops a successful step-up challenge after its caller unmounts", async () => {
    let resolve!: (value: { status: number; data: object }) => void
    mocks.apiPost.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    const w = makeWires()
    const { result, unmount } = renderApi(w)
    const pending = result.current.requireMfa()
    unmount()
    resolve({ status: 202, data: { methods: [] } })
    await expect(pending).resolves.toBeNull()
    expect(w.updatePendingMfa).not.toHaveBeenCalled()
  })

  it("does not clear a newer session when logout settles after unmount", async () => {
    const logoutResponse = deferred<{ status: number; data: object }>()
    mocks.apiPost.mockImplementationOnce(() => logoutResponse.promise)
    const w = makeWires({ user: fullUser() })
    const { result, unmount } = renderApi(w)
    const pending = result.current.logout()
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledWith("/auth/logout"))
    unmount()
    logoutResponse.resolve({ status: 200, data: {} })
    await pending
    expect(w.handleUnauthorized).not.toHaveBeenCalled()
  })

  it.each(["login", "mfa", "refresh"] as const)(
    "clears authOperation when cross-tab session rotation disowns an in-flight %s",
    async (operation) => {
      let resolve!: (value: unknown) => void
      const response = new Promise<unknown>((done) => {
        resolve = done
      })
      if (operation === "refresh") mocks.fetchCurrentUser.mockReturnValueOnce(response as never)
      else mocks.apiPost.mockReturnValueOnce(response as never)

      const w = makeWires()
      const { result } = renderApi(w)
      let pending!: Promise<unknown>
      act(() => {
        pending =
          operation === "login"
            ? result.current.login("a@b.dev", "pw")
            : operation === "mfa"
              ? result.current.submitMfaChallenge({ code: "123456" })
              : result.current.refresh()
      })

      expect(w.setAuthOperation).toHaveBeenCalledWith(true)
      // Simulate another tab rotating the shared browser session while this tab stays mounted.
      rotateBrowserSession()
      if (operation === "refresh") {
        invalidateSessionEpoch()
      }

      resolve(operation === "refresh" ? fullUser() : { status: 200, data: { user: fullUser() } })
      await pending

      expect(w.setUser).not.toHaveBeenCalled()
      expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
    }
  )

  it("clears authOperation when cross-tab session rotation happens before a login failure", async () => {
    let reject!: (reason: Error) => void
    const response = new Promise<never>((_resolve, fail) => {
      reject = fail
    })
    mocks.apiPost.mockReturnValueOnce(response)

    const w = makeWires()
    const { result } = renderApi(w)
    let pending!: Promise<unknown>
    act(() => {
      pending = result.current.login("a@b.dev", "pw")
    })

    expect(w.setAuthOperation).toHaveBeenCalledWith(true)
    rotateBrowserSession()
    reject(new Error("401"))
    await expect(pending).resolves.toBeNull()
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("resolves false when logout finishes after unmount", async () => {
    const logoutResponse = deferred<{ status: number; data: object }>()
    mocks.apiPost.mockImplementationOnce(() => logoutResponse.promise)
    const w = makeWires({ user: fullUser() })
    const { result, unmount } = renderApi(w)
    const pending = result.current.logout()
    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledWith("/auth/logout"))
    unmount()
    logoutResponse.resolve({ status: 200, data: {} })

    await expect(pending).resolves.toBe(false)
    expect(w.handleUnauthorized).not.toHaveBeenCalled()
  })

  it("resolves false without sending a request for a retained MFA submit after unmount", async () => {
    const { result, unmount } = renderApi(makeWires({ user: fullUser() }))
    const actions = result.current
    unmount()

    await expect(actions.submitMfaChallenge({ code: "123456" })).resolves.toBe(false)
    expect(mocks.apiPost).not.toHaveBeenCalled()
  })
})

describe("overlapping auth operations", () => {
  it("keeps authOperation active when an earlier refresh settles while login is still in flight", async () => {
    const firstRefreshResponse = deferred<User>()
    const secondRefreshResponse = deferred<User>()
    const loginResponse = deferred<{ status: number; data: { user: User } }>()
    mocks.fetchCurrentUser
      .mockImplementationOnce(() => firstRefreshResponse.promise)
      .mockImplementationOnce(() => secondRefreshResponse.promise)
    mocks.apiPost.mockImplementationOnce(() => loginResponse.promise)

    const w = makeWires()
    const { result } = renderApi(w)
    let firstRefresh!: Promise<void>
    let secondRefresh!: Promise<void>
    let pendingLogin!: Promise<LoginOutcome>

    act(() => {
      firstRefresh = result.current.refresh()
      secondRefresh = result.current.refresh()
      pendingLogin = result.current.login("a@b.dev", "pw")
    })

    await act(async () => {
      firstRefreshResponse.resolve(fullUser({ id: "r1" }))
      await firstRefresh
    })
    expect(w.setAuthOperation).not.toHaveBeenCalledWith(false)

    await act(async () => {
      secondRefreshResponse.resolve(fullUser({ id: "r2" }))
      await secondRefresh
    })
    expect(w.setAuthOperation).not.toHaveBeenCalledWith(false)

    await act(async () => {
      loginResponse.resolve({ status: 200, data: { user: fullUser({ id: "logged-in" }) } })
      await pendingLogin
    })
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("keeps authOperation active when an earlier refresh settles while MFA verification is still in flight", async () => {
    const firstRefreshResponse = deferred<User>()
    const secondRefreshResponse = deferred<User>()
    const verifyResponse = deferred<{ status: number; data: { user: User } }>()
    mocks.fetchCurrentUser
      .mockImplementationOnce(() => firstRefreshResponse.promise)
      .mockImplementationOnce(() => secondRefreshResponse.promise)
    mocks.apiPost.mockImplementationOnce(() => verifyResponse.promise)

    const w = makeWires()
    const { result } = renderApi(w)
    let firstRefresh!: Promise<void>
    let secondRefresh!: Promise<void>
    let pendingMfa!: Promise<boolean>

    act(() => {
      firstRefresh = result.current.refresh()
      secondRefresh = result.current.refresh()
      pendingMfa = result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
    })

    await act(async () => {
      firstRefreshResponse.resolve(fullUser({ id: "r1" }))
      await firstRefresh
    })
    expect(w.setAuthOperation).not.toHaveBeenCalledWith(false)

    await act(async () => {
      secondRefreshResponse.resolve(fullUser({ id: "r2" }))
      await secondRefresh
    })
    expect(w.setAuthOperation).not.toHaveBeenCalledWith(false)

    await act(async () => {
      verifyResponse.resolve({ status: 200, data: { user: fullUser({ id: "mfa-done" }) } })
      await pendingMfa
    })
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("keeps authOperation active when an earlier login settles while a newer refresh is still in flight", async () => {
    const firstLoginResponse = deferred<{ status: number; data: { user: User } }>()
    const secondLoginResponse = deferred<{ status: number; data: { user: User } }>()
    const refreshResponse = deferred<User>()
    mocks.apiPost
      .mockImplementationOnce(() => firstLoginResponse.promise)
      .mockImplementationOnce(() => secondLoginResponse.promise)
    mocks.fetchCurrentUser.mockImplementationOnce(() => refreshResponse.promise)

    const w = makeWires()
    const { result } = renderApi(w)
    let firstLogin!: Promise<LoginOutcome>
    let secondLogin!: Promise<LoginOutcome>
    let pendingRefresh!: Promise<void>

    act(() => {
      firstLogin = result.current.login("first@b.dev", "pw")
      secondLogin = result.current.login("second@b.dev", "pw")
      pendingRefresh = result.current.refresh()
    })

    await act(async () => {
      firstLoginResponse.resolve({ status: 200, data: { user: fullUser({ id: "l1" }) } })
      await firstLogin
    })
    expect(w.setAuthOperation).not.toHaveBeenCalledWith(false)

    await act(async () => {
      secondLoginResponse.resolve({ status: 200, data: { user: fullUser({ id: "l2" }) } })
      await secondLogin
    })
    expect(w.setAuthOperation).not.toHaveBeenCalledWith(false)

    await act(async () => {
      refreshResponse.resolve(fullUser({ id: "refreshed" }))
      await pendingRefresh
    })
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })

  it("keeps authOperation active when an earlier MFA verification settles while a newer refresh is still in flight", async () => {
    const verifyResponse = deferred<{ status: number; data: { user: User } }>()
    const refreshResponse = deferred<User>()
    mocks.apiPost.mockImplementationOnce(() => verifyResponse.promise)
    mocks.fetchCurrentUser.mockImplementationOnce(() => refreshResponse.promise)

    const w = makeWires()
    const { result } = renderApi(w)
    let pendingVerify!: Promise<boolean>
    let pendingRefresh!: Promise<void>

    act(() => {
      pendingVerify = result.current.submitMfaChallenge({ code: "123456", challengeToken: "ct" })
      pendingRefresh = result.current.refresh()
    })

    await act(async () => {
      verifyResponse.resolve({ status: 200, data: { user: fullUser({ id: "mfa-1" }) } })
      await pendingVerify
    })
    expect(w.setAuthOperation).not.toHaveBeenCalledWith(false)

    await act(async () => {
      refreshResponse.resolve(fullUser({ id: "refreshed" }))
      await pendingRefresh
    })
    expect(w.setAuthOperation).toHaveBeenLastCalledWith(false)
  })
})

describe("useAuthApi - a session that ended while the code was typed", () => {
  const rejected = (status: number, data: unknown = {}) => {
    const error = new AxiosError("rejected")
    error.response = { status, headers: {}, data, statusText: "", config: {} as never }
    return error
  }
  const submit = async (w: Wires) => {
    const { result } = renderApi(w)
    let outcome: unknown
    await act(async () => {
      outcome = await result.current
        .submitMfaChallenge({ method: "totp", code: "654321", challengeToken: "ct-1" })
        .catch((error: unknown) => error)
    })
    return outcome
  }

  it.each([
    ["the server's 401", rejected(401)],
    [
      "the gateway's revoked-session 403",
      rejected(403, { type: "https://api.university.edu/probs/session-revoked" }),
    ],
  ])("signs the account out of a step-up after %s", async (_name, error) => {
    const w = makeWires({
      user: fullUser(),
      pendingMfa: { status: "mfa_required", user_id: "u-1", methods: [], reason: "step-up" },
    })
    mocks.apiPost.mockRejectedValue(error)

    await expect(submit(w)).resolves.toBe(false)

    expect(w.handleUnauthorized).toHaveBeenCalledOnce()
    expect(useLogoutNoticeStore.getState().notice).toBe("session-ended")
  })

  it.each([
    ["a wrong code during a step-up", fullUser(), "step-up", rejected(400)],
    ["a 401 during a sign-in", null, "login", rejected(401)],
  ] as const)("leaves %s to the form", async (_name, user, reason, error) => {
    const w = makeWires({
      user,
      pendingMfa: { status: "mfa_required", user_id: "u-1", methods: [], reason },
    })
    mocks.apiPost.mockRejectedValue(error)

    await expect(submit(w)).resolves.toBe(error)

    expect(w.handleUnauthorized).not.toHaveBeenCalled()
    expect(useLogoutNoticeStore.getState().notice).toBeNull()
  })
})
