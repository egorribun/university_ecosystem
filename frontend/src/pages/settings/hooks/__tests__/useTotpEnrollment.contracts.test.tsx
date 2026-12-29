import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import type { MfaTotpEnrollment, TotpEnrollmentStart } from "@/types/Mfa"
import { useTotpEnrollment } from "../useTotpEnrollment"

const mocks = vi.hoisted(() => ({
  loading: false,
  user: {
    id: "user-1",
    mfa_required: false,
    mfa_default_method: null as string | null,
    mfa_last_verified_at: null as string | null,
    totp_enrollments: [] as MfaTotpEnrollment[],
  },
  setUser: vi.fn(),
  endExpiredSession: vi.fn(),
  fetchQuery: vi.fn(async () => ({ id: "user-1" })),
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
vi.mock("@/hooks/auth/useProfileSync", () => ({
  currentUserQueryKey: ["users", "me"],
  fetchCurrentUser: mocks.fetchQuery,
}))
vi.mock("@/api/mfa", () => ({
  startTotpEnrollment: mocks.startTotpEnrollment,
  confirmTotpEnrollment: mocks.confirmTotpEnrollment,
  deleteTotpEnrollment: mocks.deleteTotpEnrollment,
  deletePendingTotpEnrollment: mocks.deletePendingTotpEnrollment,
}))
vi.mock("@/utils/error", () => ({
  extractApiError: (error: unknown) => ({
    status: error && typeof error === "object" && "status" in error ? error.status : undefined,
    message:
      error && typeof error === "object" && "message" in error
        ? String(error.message)
        : "api error",
  }),
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusDisplayTimezone: () => "Europe/Moscow",
}))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))

const draft: TotpEnrollmentStart = {
  enrollment: {
    id: "totp-1",
    user_id: "user-1",
    created_at: "2026-07-01T00:00:00Z",
    is_active: true,
  },
  secret: crypto.randomUUID(),
  otpauth_url: "otpauth://totp/test",
}

beforeEach(() => {
  vi.clearAllMocks()
  acceptBrowserSessionGeneration()
  mocks.startTotpEnrollment.mockResolvedValue(draft)
  mocks.confirmTotpEnrollment.mockResolvedValue(undefined)
})

describe("useTotpEnrollment contracts", () => {
  it("does not open step-up when confirmation fails with a non-428 error", async () => {
    const openStepUpFor = vi.fn()
    const setSnackbar = vi.fn()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    mocks.confirmTotpEnrollment.mockRejectedValueOnce({ status: 400, message: "Invalid code" })

    const { result } = renderHook(() => useTotpEnrollment({ setSnackbar, openStepUpFor }), {
      wrapper,
    })

    await act(async () => {
      await result.current.handleStartTotp()
    })
    await waitFor(() => expect(result.current.totpDraft).not.toBeNull())
    await act(async () => {
      await result.current.handleConfirmTotp("000000")
    })

    expect(openStepUpFor).not.toHaveBeenCalled()
    expect(result.current.totpError).toBe("Invalid code")
    expect(setSnackbar).not.toHaveBeenCalled()
  })
})
