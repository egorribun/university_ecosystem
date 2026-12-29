import { act, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { HttpResponse, http } from "msw"
import { QueryClient } from "@tanstack/react-query"
import { AxiosError, AxiosHeaders } from "axios"
import { beforeEach, describe, expect, it, vi } from "vitest"

const translationOverrides = vi.hoisted(() => ({
  values: new Map<string, string | undefined>(),
  topicLabel: false,
}))

vi.mock("react-i18next", async () => {
  const actual = await vi.importActual<typeof import("react-i18next")>("react-i18next")
  return {
    ...actual,
    useTranslation: (...args: Parameters<typeof actual.useTranslation>) => {
      const result = actual.useTranslation(...args)
      return {
        ...result,
        t: (key: string, values?: string | Record<string, unknown>) => {
          if (translationOverrides.topicLabel && key.endsWith("topics.experimental")) {
            return "Experimental topic"
          }
          if (translationOverrides.values.has(key)) {
            return translationOverrides.values.get(key)
          }
          if (values === undefined) return result.t(key)
          if (typeof values === "string") return result.t(key, values)
          return result.t(key, values)
        },
      }
    },
  }
})

import { AuthContext } from "@/contexts/AuthContext"
import type { User } from "@/types/User"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { server } from "@/tests/mocks/server"

vi.mock("@/api/notifications", async () => {
  const actual = await vi.importActual<typeof import("@/api/notifications")>("@/api/notifications")
  return {
    ...actual,
    fetchAdminUserTopics: vi.fn(actual.fetchAdminUserTopics),
  }
})

import AdminNotifications from "@/pages/AdminNotifications"
import { fetchAdminUserTopics } from "@/api/notifications"

const adminUser: User = {
  id: "uuid-1",
  email: "admin@example.com",
  full_name: "Admin User",
  role: "admin",
  group_id: null,
  avatar_url: null,
  avatar_url_optimized: null,
  profile_detail: undefined,
  education_path: undefined,
  preferences: undefined,
  is_active: true,
  mfa_required: false,
  mfa_default_method: null,
  mfa_last_verified_at: null,
  recovery_codes_left: 0,
  totp_enrollments: [],
}

const authValue = {
  isAuth: true,
  login: vi.fn(),
  logout: vi.fn(),
  user: adminUser,
  loading: false,
  setUser: vi.fn(),
  refresh: vi.fn(),
  pendingMfa: null,
  submitMfaChallenge: vi.fn().mockResolvedValue(undefined),
  requireMfa: vi.fn().mockResolvedValue(null),
  endExpiredSession: vi.fn(),
  resetEtagCache: vi.fn(),
  authOperation: false,
}

async function settleTopicRequest(expectedCallCount: number) {
  expect(fetchAdminUserTopics).toHaveBeenCalledTimes(expectedCallCount)
  await act(async () => {
    try {
      await vi.mocked(fetchAdminUserTopics).mock.results[expectedCallCount - 1]!.value
    } catch {
      // Callers assert the rendered fallback alert after rejection.
    }
  })
}

async function renderNotificationsPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  await renderWithRouter({
    ui: () => (
      <AuthContext.Provider value={authValue}>
        <AdminNotifications />
      </AuthContext.Provider>
    ),
    queryClient,
    authProvider: false,
  })
  return queryClient
}

describe("AdminNotificationsFeature defensive error handling", () => {
  beforeEach(() => {
    translationOverrides.values.clear()
    translationOverrides.topicLabel = false
    vi.mocked(fetchAdminUserTopics).mockClear()
  })

  it("uses the translated fallback for a non-Error topic load rejection", async () => {
    vi.mocked(fetchAdminUserTopics).mockRejectedValueOnce({ reason: "non-error rejection" })
    const queryClient = await renderNotificationsPage()

    const userIdInput = screen.getAllByRole("textbox")[0]!
    await userEvent.type(userIdInput, "44444444-4444-4444-8444-444444444444")
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    await settleTopicRequest(1)

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load topics for this user.")
    queryClient.clear()
  })

  it("surfaces the backend detail for an Axios topic load rejection", async () => {
    const response = {
      data: { detail: "topics detail from backend" },
      status: 502,
      statusText: "Bad Gateway",
      headers: {},
      config: { headers: new AxiosHeaders() },
    }
    vi.mocked(fetchAdminUserTopics).mockRejectedValueOnce(
      new AxiosError("request failed", "ERR_BAD_RESPONSE", undefined, undefined, response)
    )
    const queryClient = await renderNotificationsPage()

    const userIdInput = screen.getAllByRole("textbox")[0]!
    await userEvent.type(userIdInput, "44444444-4444-4444-8444-444444444444")
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    await settleTopicRequest(1)

    expect(screen.getByRole("alert")).toHaveTextContent("topics detail from backend")
    queryClient.clear()
  })

  it("falls back when an Axios response detail is not a string", async () => {
    const response = {
      data: { detail: 502 },
      status: 502,
      statusText: "Bad Gateway",
      headers: {},
      config: { headers: new AxiosHeaders() },
    }
    vi.mocked(fetchAdminUserTopics).mockRejectedValueOnce(
      new AxiosError("request failed", "ERR_BAD_RESPONSE", undefined, undefined, response)
    )
    const queryClient = await renderNotificationsPage()

    const userIdInput = screen.getAllByRole("textbox")[0]!
    await userEvent.type(userIdInput, "44444444-4444-4444-8444-444444444444")
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    await settleTopicRequest(1)

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load topics for this user.")
    expect(screen.getByRole("alert")).not.toHaveTextContent("request failed")
    queryClient.clear()
  })

  it("uses component fallbacks when selected topic translations are unavailable", async () => {
    translationOverrides.values.set(
      "notifications:topics.raw-topic",
      "notifications:topics.raw-topic"
    )
    translationOverrides.topicLabel = true
    server.use(
      http.get("*/push/admin/topics/:userId", ({ params }) => {
        const isUnknownTopic = params.userId === "55555555-5555-4555-8555-555555555555"
        return HttpResponse.json({
          user_id: params.userId,
          email: isUnknownTopic ? "unknown-topic@example.com" : "experimental@example.com",
          allowed_topics: [isUnknownTopic ? "raw-topic" : "experimental"],
          topics: [],
        })
      })
    )

    const queryClient = await renderNotificationsPage()

    // The user-topics ID field is the first textbox; the release form follows it.
    const userIdInput = screen.getAllByRole("textbox")[0]!
    await userEvent.type(userIdInput, "44444444-4444-4444-8444-444444444444")
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    await settleTopicRequest(1)
    expect(screen.getByText("Experimental topic")).toBeInTheDocument()

    await userEvent.clear(userIdInput)
    await userEvent.type(userIdInput, "55555555-5555-4555-8555-555555555555")
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    await settleTopicRequest(2)
    expect(screen.getByRole("status")).toHaveTextContent(
      "Topics loaded for unknown-topic@example.com (ID 55555555-5555-4555-8555-555555555555)."
    )
    expect(screen.getByText("raw-topic")).toBeInTheDocument()
    expect(vi.mocked(fetchAdminUserTopics)).toHaveBeenLastCalledWith(
      "55555555-5555-4555-8555-555555555555"
    )
    queryClient.clear()
  })
})
