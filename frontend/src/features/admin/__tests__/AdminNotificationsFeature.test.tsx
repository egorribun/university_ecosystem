import { act, cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AxiosError, AxiosHeaders } from "axios"
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enAdmin from "@/i18n/locales/en/admin.json"
import enCommon from "@/i18n/locales/en/common.json"
import enNotifications from "@/i18n/locales/en/notifications.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

type NotificationsModule = typeof import("@/api/notifications")

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/api/notifications", async (importOriginal) => {
  const actual = await importOriginal<NotificationsModule>()
  return {
    ...actual,
    fetchAdminUserTopics: vi.fn(),
    updateAdminUserTopics: vi.fn(),
  }
})

import { fetchAdminUserTopics, updateAdminUserTopics } from "@/api/notifications"
import { LanguageProvider } from "@/contexts/LanguageContext"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { AdminNotificationsFeature } from "../AdminNotificationsFeature"
import { deferred } from "@/tests/helpers/testHarness"

type Topics = Awaited<ReturnType<typeof fetchAdminUserTopics>>

const sampleTopics: Topics = {
  user_id: "11111111-1111-4111-8111-111111111111",
  email: "student@example.edu",
  allowed_topics: ["news.published", "events.published"],
  topics: ["news.published"],
}

const activeClients: QueryClient[] = []

function makeStructuredAxiosError(status: number, errorCode: string, message: string): AxiosError {
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    data: { detail: { error: errorCode, message } },
    status,
    statusText: message,
    headers: new AxiosHeaders(),
    config: { headers: new AxiosHeaders() },
  })
}

function renderFeature(queryClient = createTestQueryClient(), preloadedNamespaces: string[] = []) {
  activeClients.push(queryClient)
  window.localStorage.setItem("ue:language", "en")
  const i18n = createLazyI18n(
    { admin: enAdmin, common: enCommon, notifications: enNotifications },
    { ns: preloadedNamespaces }
  )
  const view = render(
    <LanguageProvider>
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <AdminNotificationsFeature />
        </QueryClientProvider>
      </I18nextProvider>
    </LanguageProvider>
  )
  return { ...view, queryClient, i18n, user: userEvent.setup() }
}

beforeEach(() => {
  vi.mocked(fetchAdminUserTopics).mockReset().mockResolvedValue(sampleTopics)
  vi.mocked(updateAdminUserTopics).mockReset().mockResolvedValue(sampleTopics)
})

afterEach(() => {
  cleanup()
  window.localStorage.removeItem("ue:language")
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
  vi.restoreAllMocks()
})

describe("AdminNotificationsFeature behavioral contracts", () => {
  it("renders the notifications heading, user topics card, and release announcement card", () => {
    renderFeature()

    expect(screen.getByRole("heading", { level: 1, name: "Notifications" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "User topics" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Release announcement" })).toBeInTheDocument()
  })

  it("trims whitespace around topic keys when matching loaded topics and saving changes", async () => {
    vi.mocked(fetchAdminUserTopics).mockResolvedValueOnce({
      user_id: sampleTopics.user_id,
      email: sampleTopics.email,
      allowed_topics: ["  news.published  ", "events.published"],
      topics: ["news.published", "  EVENTS.PUBLISHED  "],
    })
    vi.mocked(updateAdminUserTopics).mockResolvedValueOnce({
      user_id: sampleTopics.user_id,
      email: sampleTopics.email,
      allowed_topics: ["  news.published  ", "events.published"],
      topics: ["events.published"],
    })

    const { user } = renderFeature(createTestQueryClient(), ["notifications"])

    const input = screen.getByRole("textbox", { name: "User ID" })
    await user.click(input)
    await user.paste(sampleTopics.user_id)
    await user.click(screen.getByRole("button", { name: "Load topics" }))

    const newsCheckbox = screen.getByRole("checkbox", { name: "Published news" })
    const eventsCheckbox = screen.getByRole("checkbox", { name: "Published events" })
    expect(newsCheckbox).toBeChecked()
    expect(eventsCheckbox).toBeChecked()

    await user.click(newsCheckbox)
    expect(newsCheckbox).not.toBeChecked()

    await user.click(screen.getByRole("button", { name: "Save topics" }))
    expect(updateAdminUserTopics).toHaveBeenCalledExactlyOnceWith(sampleTopics.user_id, [
      "events.published",
    ])
  })

  it("shows localized fallback alerts when topic load or save rejects without an Error message", async () => {
    vi.mocked(fetchAdminUserTopics)
      .mockRejectedValueOnce({ status: 503 })
      .mockResolvedValueOnce(sampleTopics)
    vi.mocked(updateAdminUserTopics).mockRejectedValueOnce({ status: 503 })

    const { user } = renderFeature()

    const input = screen.getByRole("textbox", { name: "User ID" })
    await user.click(input)
    await user.paste(sampleTopics.user_id)
    await user.click(screen.getByRole("button", { name: "Load topics" }))

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Failed to load topics for this user."
    )

    await user.click(screen.getByRole("button", { name: "Load topics" }))
    const saveButton = await screen.findByRole("button", { name: "Save topics" })
    await user.click(saveButton)

    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to save topics.")
  })

  it("keeps the save topics button accessibly named and marks aria-busy only while saving", async () => {
    const pendingSave = deferred<Topics>()
    vi.mocked(updateAdminUserTopics).mockReturnValueOnce(pendingSave.promise)

    const { user } = renderFeature()

    const input = screen.getByRole("textbox", { name: "User ID" })
    await user.click(input)
    await user.paste(sampleTopics.user_id)
    await user.click(screen.getByRole("button", { name: "Load topics" }))

    const saveButton = screen.getByRole("button", { name: "Save topics" })
    expect(saveButton).not.toHaveAttribute("aria-busy")

    await user.click(saveButton)

    const busySaveButton = screen.getByRole("button", { name: "Save topics" })
    expect(busySaveButton).toBeDisabled()
    expect(busySaveButton).toHaveAttribute("aria-busy", "true")

    await act(async () => {
      pendingSave.resolve(sampleTopics)
    })

    const settledSaveButton = screen.getByRole("button", { name: "Save topics" })
    expect(settledSaveButton).toBeEnabled()
    expect(settledSaveButton).not.toHaveAttribute("aria-busy")
  })

  it("resets topic feedback when the user ID input changes", async () => {
    const { user } = renderFeature()

    const userIdInput = screen.getByLabelText(enAdmin.notifications.topics.userIdLabel)
    await user.click(userIdInput)
    await user.paste(sampleTopics.user_id)
    await user.click(screen.getByRole("button", { name: enAdmin.notifications.topics.load }))
    expect(await screen.findByRole("status")).toHaveTextContent(sampleTopics.email)

    await user.type(userIdInput, "2")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("shows structured Axios error detail messages when loading or saving topics fails", async () => {
    vi.mocked(fetchAdminUserTopics)
      .mockRejectedValueOnce(makeStructuredAxiosError(404, "user_not_found", "User not found"))
      .mockResolvedValueOnce(sampleTopics)
    vi.mocked(updateAdminUserTopics).mockRejectedValueOnce(
      makeStructuredAxiosError(422, "invalid_topic", "Topic is not allowed")
    )

    const { user } = renderFeature()

    const input = screen.getByRole("textbox", { name: "User ID" })
    await user.click(input)
    await user.paste(sampleTopics.user_id)
    await user.click(screen.getByRole("button", { name: "Load topics" }))

    expect(await screen.findByRole("alert")).toHaveTextContent("User not found")

    await user.click(screen.getByRole("button", { name: "Load topics" }))
    const saveButton = await screen.findByRole("button", { name: "Save topics" })
    await user.click(saveButton)

    expect(await screen.findByRole("alert")).toHaveTextContent("Topic is not allowed")
  })

  it("shows localized fallback alerts instead of raw non-Axios Error messages", async () => {
    vi.mocked(fetchAdminUserTopics)
      .mockRejectedValueOnce(new Error("Invalid API response..."))
      .mockResolvedValueOnce(sampleTopics)
    vi.mocked(updateAdminUserTopics).mockRejectedValueOnce(new Error("Invalid API response..."))

    const { user } = renderFeature()

    const input = screen.getByRole("textbox", { name: "User ID" })
    await user.click(input)
    await user.paste(sampleTopics.user_id)
    await user.click(screen.getByRole("button", { name: "Load topics" }))

    const loadAlert = await screen.findByRole("alert")
    expect(loadAlert).toHaveTextContent(enAdmin.notifications.topics.loadError)
    expect(loadAlert).not.toHaveTextContent("Invalid API response...")

    await user.click(screen.getByRole("button", { name: "Load topics" }))
    const saveButton = await screen.findByRole("button", { name: "Save topics" })
    await user.click(saveButton)

    const saveAlert = await screen.findByRole("alert")
    expect(saveAlert).toHaveTextContent(enAdmin.notifications.topics.saveError)
    expect(saveAlert).not.toHaveTextContent("Invalid API response...")
  })
})
