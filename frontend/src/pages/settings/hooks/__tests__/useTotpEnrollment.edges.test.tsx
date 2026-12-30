import type { PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enSettings from "@/i18n/locales/en/settings.json"
import type { SetSnackbar } from "@/pages/settings/types"
import { acceptBrowserSessionGeneration, rotateBrowserSession } from "@/stores/sessionEpoch"
import { createSyncI18n } from "@/tests/helpers/lazyI18n"
import type { MfaTotpEnrollment, TotpEnrollmentStart } from "@/types/Mfa"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  loading: false,
  user: null as User | null,
  setUser: vi.fn(),
  endExpiredSession: vi.fn(),
  fetchCurrentUser: vi.fn(),
  startTotpEnrollment: vi.fn(),
  confirmTotpEnrollment: vi.fn(),
  deleteTotpEnrollment: vi.fn(),
  deletePendingTotpEnrollment: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: mocks.user,
    setUser: mocks.setUser,
    loading: mocks.loading,
    endExpiredSession: mocks.endExpiredSession,
  }),
}))

vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusDisplayTimezone: () => "Europe/Moscow",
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

function renderTotpHook(
  initialSnackbar: SetSnackbar,
  openStepUpFor: (action: () => Promise<void>) => void = vi.fn<
    (action: () => Promise<void>) => void
  >()
) {
  const i18n = createSyncI18n(
    { en: { settings: enSettings, common: enCommon } },
    { ns: ["settings", "common"], defaultNS: "common" }
  )
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const wrapper = ({ children }: PropsWithChildren) => (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </I18nextProvider>
  )
  const hook = renderHook(
    ({ setSnackbar }: { setSnackbar: SetSnackbar }) =>
      useTotpEnrollment({ setSnackbar, openStepUpFor }),
    { initialProps: { setSnackbar: initialSnackbar }, wrapper }
  )
  return { ...hook, queryClient }
}

describe("useTotpEnrollment edge guarantees", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    acceptBrowserSessionGeneration()
    mocks.loading = false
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

  it("uses the latest refreshUser and snackbar after an account switch", async () => {
    const firstSnackbar = vi.fn<SetSnackbar>()
    const secondSnackbar = vi.fn<SetSnackbar>()
    const { result, rerender, queryClient } = renderTotpHook(firstSnackbar)
    const user2 = makeUser({ id: "user-2" })

    try {
      act(() => {
        rotateBrowserSession()
      })
      mocks.user = user2
      rerender({ setSnackbar: secondSnackbar })
      mocks.startTotpEnrollment.mockResolvedValueOnce(makeDraft("totp-2", "user-2"))
      mocks.fetchCurrentUser.mockResolvedValueOnce(user2)

      await act(async () => {
        await result.current.handleStartTotp()
      })
      await waitFor(() => expect(result.current.totpDraft?.enrollment.id).toBe("totp-2"))

      await act(async () => {
        await result.current.handleConfirmTotp("123456")
      })

      expect(mocks.setUser).toHaveBeenCalledWith(user2)
      expect(firstSnackbar).not.toHaveBeenCalled()
      expect(secondSnackbar).toHaveBeenCalledWith({
        text: enSettings.security.snackbar.totpEnabled,
        severity: "success",
      })
    } finally {
      queryClient.clear()
    }
  })

  it("does not replay step-up confirmation after switching accounts away and back", async () => {
    let retry: (() => Promise<void>) | undefined
    const openStepUpFor = vi.fn<(action: () => Promise<void>) => void>((action) => {
      retry = action
    })
    const user1 = makeUser({
      id: "user-1",
      totp_enrollments: [
        makeEnrollment({ id: "totp-1", user_id: "user-1", confirmed_at: null, revoked_at: null }),
      ],
    })
    const user2 = makeUser({ id: "user-2" })
    mocks.user = user1
    mocks.confirmTotpEnrollment.mockRejectedValueOnce(
      new AxiosError("Step-up required", "ERR_BAD_REQUEST", undefined, undefined, {
        status: 428,
        statusText: "Precondition Required",
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: { detail: "Step-up required" },
      })
    )
    const setSnackbar = vi.fn<SetSnackbar>()
    const { result, rerender, queryClient } = renderTotpHook(setSnackbar, openStepUpFor)

    try {
      await act(async () => {
        await result.current.handleConfirmTotp("123456")
      })
      expect(openStepUpFor).toHaveBeenCalledOnce()

      mocks.user = user2
      rerender({ setSnackbar })
      mocks.user = user1
      rerender({ setSnackbar })

      await act(async () => {
        await retry?.()
      })

      expect(mocks.confirmTotpEnrollment).toHaveBeenCalledOnce()
    } finally {
      queryClient.clear()
    }
  })
})
