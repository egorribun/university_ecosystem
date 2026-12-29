import { act, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import { HttpResponse, http } from "msw"
import { QueryClient } from "@tanstack/react-query"

import AdminNotifications from "@/pages/AdminNotifications"
import * as notificationsApi from "@/api/notifications"
import { AuthContext } from "@/contexts/AuthContext"
import type { User } from "@/types/User"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { server } from "@/tests/mocks/server"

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

type RenderResult = { queryClient: QueryClient }

let loadTopicsSpy: MockInstance<typeof notificationsApi.fetchAdminUserTopics>
let saveTopicsSpy: MockInstance<typeof notificationsApi.updateAdminUserTopics>

async function settleTopicRequest(request: Promise<unknown>) {
  await act(async () => {
    try {
      await request
    } catch {
      // The caller checks the feature's error state after the real request rejects.
    }
  })
}

const renderPage = async (): Promise<RenderResult> => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  })

  const WrappedPage = () => (
    <AuthContext.Provider value={authValue}>
      <AdminNotifications />
    </AuthContext.Provider>
  )

  await renderWithRouter({
    ui: WrappedPage,
    queryClient,
    authProvider: false,
  })

  await screen.findByRole("heading", { level: 1, name: "Notifications" })
  return { queryClient }
}

describe("AdminNotifications page", () => {
  beforeEach(() => {
    loadTopicsSpy = vi.spyOn(notificationsApi, "fetchAdminUserTopics")
    saveTopicsSpy = vi.spyOn(notificationsApi, "updateAdminUserTopics")
  })

  afterEach(() => {
    loadTopicsSpy.mockRestore()
    saveTopicsSpy.mockRestore()
  })

  it("renders the notifications heading, user topics section, and release announcement card", async () => {
    const { queryClient } = await renderPage()

    expect(screen.getByRole("heading", { level: 1, name: "Notifications" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "User topics" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Release announcement" })).toBeInTheDocument()

    queryClient.clear()
  })

  it("rejects an empty user id in the topics loader", async () => {
    const { queryClient } = await renderPage()

    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    expect(loadTopicsSpy).not.toHaveBeenCalled()
    expect(screen.getByText(/Please enter a valid user ID/i)).toBeInTheDocument()

    queryClient.clear()
  })

  it("loads, toggles and saves user topics", async () => {
    const topicsResponse = {
      user_id: "11111111-1111-4111-8111-111111111111",
      email: "student@example.com",
      allowed_topics: ["news", "events"],
      topics: ["news"],
    }
    let savedTopics: string[] | null = null
    server.use(
      http.get("*/push/admin/topics/:userId", () => HttpResponse.json(topicsResponse)),
      http.put("*/push/admin/topics/:userId", async ({ request }) => {
        const body = (await request.json()) as { topics: string[] }
        savedTopics = body.topics
        return HttpResponse.json({ ...topicsResponse, topics: body.topics })
      })
    )

    const { queryClient } = await renderPage()

    // The user-topics ID field is the first textbox; the release form follows it.
    await userEvent.type(screen.getAllByRole("textbox")[0]!, topicsResponse.user_id)
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    expect(loadTopicsSpy).toHaveBeenCalledTimes(1)
    await settleTopicRequest(loadTopicsSpy.mock.results[0]!.value)

    expect(screen.getByRole("status")).toHaveTextContent(/Topics loaded for student@example.com/i)

    const newsTopic = screen.getByRole("checkbox", { name: /news/i })
    const eventsTopic = screen.getByRole("checkbox", { name: /events/i })
    expect(newsTopic).toBeChecked()
    expect(eventsTopic).not.toBeChecked()

    await userEvent.click(eventsTopic)
    await userEvent.click(screen.getByRole("button", { name: /Save topics/i }))
    expect(saveTopicsSpy).toHaveBeenCalledTimes(1)
    await settleTopicRequest(saveTopicsSpy.mock.results[0]!.value)

    expect(screen.getByRole("status")).toHaveTextContent(/Topics updated successfully/i)
    expect(savedTopics).toEqual(["news", "events"])

    queryClient.clear()
  })

  it("shows the empty state when the user has no allowed topics", async () => {
    server.use(
      http.get("*/push/admin/topics/:userId", () =>
        HttpResponse.json({
          user_id: "33333333-3333-4333-8333-333333333333",
          email: "empty@example.com",
          allowed_topics: [],
          topics: [],
        })
      )
    )
    const { queryClient } = await renderPage()

    await userEvent.type(screen.getAllByRole("textbox")[0]!, "empty-user-id")
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    expect(loadTopicsSpy).toHaveBeenCalledTimes(1)
    await settleTopicRequest(loadTopicsSpy.mock.results[0]!.value)

    expect(screen.getByText("No topics are currently available.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Save topics/i })).toBeDisabled()

    queryClient.clear()
  })

  it("keeps an unknown topic readable when no translation exists", async () => {
    server.use(
      http.get("*/push/admin/topics/:userId", () =>
        HttpResponse.json({
          user_id: "44444444-4444-4444-8444-444444444444",
          email: "unknown-topic@example.com",
          allowed_topics: ["experimental"],
          topics: [],
        })
      )
    )
    const { queryClient } = await renderPage()

    await userEvent.type(screen.getAllByRole("textbox")[0]!, "unknown-topic-user-id")
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    expect(loadTopicsSpy).toHaveBeenCalledTimes(1)
    await settleTopicRequest(loadTopicsSpy.mock.results[0]!.value)

    expect(screen.getByText(/experimental/)).toBeInTheDocument()

    queryClient.clear()
  })

  it("surfaces topics load and save errors", async () => {
    const topicsResponse = {
      user_id: "22222222-2222-4222-8222-222222222222",
      email: "broken@example.com",
      allowed_topics: ["news"],
      topics: [],
    }
    // NOTE: topics API calls flow through the generated client +
    // ensureValidResponse — a 500 surfaces as ApiResponseValidationError
    // (NOT the axios detail), so assert the error alert rather than the
    // backend detail text.
    server.use(
      http.get("*/push/admin/topics/:userId", () =>
        HttpResponse.json({ detail: "load boom" }, { status: 500 })
      )
    )

    const { queryClient } = await renderPage()

    await userEvent.type(screen.getAllByRole("textbox")[0]!, "some-user-id")
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    expect(loadTopicsSpy).toHaveBeenCalledTimes(1)
    await settleTopicRequest(loadTopicsSpy.mock.results[0]!.value)
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0)
    expect(screen.queryByText(/Topics loaded for/i)).not.toBeInTheDocument()

    // Now make load succeed but save fail.
    server.use(
      http.get("*/push/admin/topics/:userId", () => HttpResponse.json(topicsResponse)),
      http.put("*/push/admin/topics/:userId", () =>
        HttpResponse.json({ detail: "save boom" }, { status: 500 })
      )
    )
    await userEvent.click(screen.getByRole("button", { name: /Load topics/i }))
    expect(loadTopicsSpy).toHaveBeenCalledTimes(2)
    await settleTopicRequest(loadTopicsSpy.mock.results[1]!.value)
    expect(screen.getByText(/Managing topics for broken@example.com/i)).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: /Save topics/i }))
    expect(saveTopicsSpy).toHaveBeenCalledTimes(1)
    await settleTopicRequest(saveTopicsSpy.mock.results[0]!.value)
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0)
    expect(screen.queryByText(/Topics updated successfully/i)).not.toBeInTheDocument()

    queryClient.clear()
  })
})
