import { Suspense, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { sessionsQueryKey } from "@/api/hooks/sessions"
import enSettings from "@/i18n/locales/en/settings.json"
import type { SetSnackbar } from "@/pages/settings/types"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { ActiveSession } from "@/types/Session"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  user: null as User | null,
  logout: vi.fn(async (_options?: { serverRevocationConfirmed?: boolean }) => undefined),
  apiGet: vi.fn(),
  apiDelete: vi.fn(),
  apiPost: vi.fn(),
  displayZone: "Europe/Moscow" as string | null,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user, logout: mocks.logout, loading: false }),
}))

vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusDisplayTimezone: () => mocks.displayZone,
}))

vi.mock("@/api/client", () => ({
  default: {
    get: mocks.apiGet,
    delete: mocks.apiDelete,
    post: mocks.apiPost,
  },
}))

import { useSessionManagement } from "../useSessionManagement"

const makeUser = (overrides: Partial<User> = {}): User => ({
  id: "user-1",
  email: "student@example.test",
  is_active: true,
  ...overrides,
})

const makeSession = (overrides: Partial<ActiveSession> = {}): ActiveSession => ({
  id: "session-1",
  user_id: "user-1",
  jti: "jti-1",
  created_at: "2026-07-01T00:00:00Z",
  expires_at: "2026-08-01T00:00:00Z",
  ...overrides,
})

function createStepUpError(): AxiosError {
  return new AxiosError("step-up required", "ERR_BAD_RESPONSE", undefined, undefined, {
    status: 428,
    statusText: "Precondition Required",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { detail: "Step-up required" },
  })
}

type SnackbarEntry = Parameters<SetSnackbar>[0]

type HookProps = {
  setSnackbar: SetSnackbar
  openStepUpFor?: (action: () => Promise<void>) => void
}

async function renderSessionHook(
  initialProps: HookProps,
  queryClient = new QueryClient(),
  bundles: Record<string, Record<string, unknown>> = { settings: enSettings }
) {
  const failedNamespaces: string[] = []
  const instance = createLazyI18n(bundles, { ...SUSPENDING_LAZY_I18N, failedNamespaces })
  const wrapper = ({ children }: PropsWithChildren) => (
    <I18nextProvider i18n={instance}>
      <Suspense fallback={null}>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </Suspense>
    </I18nextProvider>
  )
  const hook = renderHook((props: HookProps) => useSessionManagement(props), {
    initialProps,
    wrapper,
  })
  await waitFor(() => expect(hook.result.current).not.toBeNull())
  return { ...hook, queryClient, failedNamespaces }
}

describe("useSessionManagement edge cases", () => {
  beforeEach(() => {
    rotateBrowserSession()
    vi.clearAllMocks()
    mocks.user = makeUser()
    mocks.displayZone = "Europe/Moscow"
    mocks.apiGet.mockResolvedValue({ data: [] })
    mocks.apiDelete.mockReset()
    mocks.apiPost.mockReset()
    mocks.logout.mockResolvedValue(undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it("loads the settings namespace lazily and reads cached sessions from the fallback me key when signed out", async () => {
    const queryClient = new QueryClient()
    const cachedSession = makeSession({ id: "fallback-session" })
    queryClient.setQueryData(sessionsQueryKey("me"), [cachedSession])
    mocks.user = null

    const { result, failedNamespaces } = await renderSessionHook(
      { setSnackbar: vi.fn() },
      queryClient
    )

    expect(result.current.sessions).toEqual([cachedSession])
    expect(result.current.formatSessionTimestamp(null)).toBe(enSettings.sessions.lastSeen.never)
    expect(mocks.apiGet).not.toHaveBeenCalled()
    expect(failedNamespaces).toEqual([])
    queryClient.clear()
  })

  it("updates the signed-in user's cached sessions list rather than the fallback me key when revoking a non-current session", async () => {
    const queryClient = new QueryClient()
    const currentSession = makeSession({
      id: "session-current",
      user_id: "user-42",
      is_current: true,
      revoked_at: null,
    })
    const otherSession = makeSession({
      id: "session-other",
      user_id: "user-42",
      is_current: false,
      revoked_at: null,
    })
    const revokedSession = makeSession({
      id: "session-other",
      user_id: "user-42",
      is_current: false,
      revoked_at: "2026-07-30T12:00:00Z",
    })
    const fallbackSession = makeSession({
      id: "session-other",
      user_id: "fallback",
      is_current: false,
      revoked_at: null,
    })

    mocks.user = makeUser({ id: "user-42" })
    queryClient.setQueryData(sessionsQueryKey("user-42"), [currentSession, otherSession])
    queryClient.setQueryData(sessionsQueryKey("me"), [fallbackSession])
    let cachedAtRefetch: ActiveSession[] | undefined
    mocks.apiDelete.mockResolvedValueOnce({ data: revokedSession })
    mocks.apiGet.mockImplementationOnce(async () => {
      cachedAtRefetch = queryClient.getQueryData<ActiveSession[]>(sessionsQueryKey("user-42"))
      return { data: [currentSession, revokedSession] }
    })

    const { result, failedNamespaces } = await renderSessionHook(
      { setSnackbar: vi.fn() },
      queryClient
    )

    await act(async () => {
      await result.current.handleRevokeSession("session-other")
    })

    expect(mocks.apiGet).toHaveBeenCalledTimes(1)
    expect(cachedAtRefetch).toEqual([currentSession, revokedSession])
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<ActiveSession[]>(["auth", "sessions", "user-42"])).toEqual([
      currentSession,
      revokedSession,
    ])
    await waitFor(() => expect(result.current.sessions).toEqual([currentSession, revokedSession]))
    expect(queryClient.getQueryData<ActiveSession[]>(["auth", "sessions", "me"])).toEqual([
      fallbackSession,
    ])
    expect(failedNamespaces).toEqual([])
    queryClient.clear()
  })

  it("handles empty response bodies without error when revoking one or all other sessions", async () => {
    const snackbars: SnackbarEntry[] = []
    const setSnackbar: SetSnackbar = (next) => {
      snackbars.push(next)
    }
    mocks.apiDelete.mockResolvedValueOnce({ data: undefined })
    mocks.apiPost.mockResolvedValueOnce({ data: undefined })

    const { result, queryClient, failedNamespaces } = await renderSessionHook({ setSnackbar })

    await act(async () => {
      await result.current.handleRevokeSession("session-1")
    })
    await act(async () => {
      await result.current.handleRevokeAllSessions()
    })

    expect(snackbars).toEqual([
      { text: enSettings.sessions.snackbar.revoked, severity: "success" },
      { text: "Signed out 0 other sessions", severity: "success" },
    ])
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(failedNamespaces).toEqual([])
    queryClient.clear()
  })

  it("targets updated callbacks after rerender for both step-up resumed and direct single-session revocations", async () => {
    let resumeAction: (() => Promise<void>) | undefined
    const firstSnackbars: SnackbarEntry[] = []
    const secondSnackbars: SnackbarEntry[] = []
    const thirdSnackbars: SnackbarEntry[] = []

    const firstSnackbar: SetSnackbar = (next) => {
      firstSnackbars.push(next)
    }
    const secondSnackbar: SetSnackbar = (next) => {
      secondSnackbars.push(next)
    }
    const thirdSnackbar: SetSnackbar = (next) => {
      thirdSnackbars.push(next)
    }
    const openStepUpFor = (action: () => Promise<void>) => {
      resumeAction = action
    }

    mocks.apiDelete
      .mockRejectedValueOnce(createStepUpError())
      .mockResolvedValueOnce({
        data: makeSession({ id: "session-1", revoked_at: "2026-07-30T00:00:00Z" }),
      })
      .mockResolvedValueOnce({
        data: makeSession({ id: "session-2", revoked_at: "2026-07-30T00:05:00Z" }),
      })

    const { result, rerender, queryClient } = await renderSessionHook({
      setSnackbar: firstSnackbar,
      openStepUpFor,
    })

    await act(async () => {
      await result.current.handleRevokeSession("session-1")
    })
    expect(resumeAction).toBeDefined()
    expect(firstSnackbars).toEqual([])

    rerender({
      setSnackbar: secondSnackbar,
      openStepUpFor,
    })

    await act(async () => {
      await resumeAction?.()
    })
    expect(firstSnackbars).toEqual([])
    expect(secondSnackbars).toEqual([
      { text: enSettings.sessions.snackbar.revoked, severity: "success" },
    ])

    rerender({
      setSnackbar: thirdSnackbar,
      openStepUpFor,
    })

    await act(async () => {
      await result.current.handleRevokeSession("session-2")
    })
    expect(secondSnackbars).toHaveLength(1)
    expect(thirdSnackbars).toEqual([
      { text: enSettings.sessions.snackbar.revoked, severity: "success" },
    ])
    queryClient.clear()
  })

  it("targets updated callbacks after rerender for both step-up resumed and direct revoke-all actions", async () => {
    let resumeAction: (() => Promise<void>) | undefined
    const firstSnackbars: SnackbarEntry[] = []
    const secondSnackbars: SnackbarEntry[] = []
    const thirdSnackbars: SnackbarEntry[] = []

    const firstSnackbar: SetSnackbar = (next) => {
      firstSnackbars.push(next)
    }
    const secondSnackbar: SetSnackbar = (next) => {
      secondSnackbars.push(next)
    }
    const thirdSnackbar: SetSnackbar = (next) => {
      thirdSnackbars.push(next)
    }
    const openStepUpFor = (action: () => Promise<void>) => {
      resumeAction = action
    }

    mocks.apiPost
      .mockRejectedValueOnce(createStepUpError())
      .mockResolvedValueOnce({ data: { revoked: 2 } })
      .mockResolvedValueOnce({ data: { revoked: 1 } })

    const { result, rerender, queryClient } = await renderSessionHook({
      setSnackbar: firstSnackbar,
      openStepUpFor,
    })

    await act(async () => {
      await result.current.handleRevokeAllSessions()
    })
    expect(resumeAction).toBeDefined()
    expect(firstSnackbars).toEqual([])

    rerender({
      setSnackbar: secondSnackbar,
      openStepUpFor,
    })

    await act(async () => {
      await resumeAction?.()
    })
    expect(firstSnackbars).toEqual([])
    expect(secondSnackbars).toEqual([{ text: "Signed out 2 other sessions", severity: "success" }])

    rerender({
      setSnackbar: thirdSnackbar,
      openStepUpFor,
    })

    await act(async () => {
      await result.current.handleRevokeAllSessions()
    })
    expect(secondSnackbars).toHaveLength(1)
    expect(thirdSnackbars).toEqual([{ text: "Signed out 1 other session", severity: "success" }])
    queryClient.clear()
  })

  it("recomputes formatSessionTimestamp when the campus display timezone becomes available and changes", async () => {
    mocks.displayZone = null
    const setSnackbar = vi.fn()
    const { result, rerender, queryClient } = await renderSessionHook({ setSnackbar })

    expect(result.current.formatSessionTimestamp("2026-12-01T23:46:00Z")).toBe("")

    mocks.displayZone = "Europe/Moscow"
    rerender({ setSnackbar })
    expect(result.current.formatSessionTimestamp("2026-12-01T23:46:00Z")).toContain("02:46")

    mocks.displayZone = "UTC"
    rerender({ setSnackbar })
    expect(result.current.formatSessionTimestamp("2026-12-01T23:46:00Z")).toContain("23:46")
    queryClient.clear()
  })
})
