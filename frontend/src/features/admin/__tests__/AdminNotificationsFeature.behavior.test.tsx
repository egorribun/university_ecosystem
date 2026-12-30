type _MockedModuleType1 = typeof import("@/api/notifications")
import { act, cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { LanguageProvider } from "@/contexts/LanguageContext"
import i18n from "@/i18n/config"
import { CANONICAL_NOTIFICATION_TOPICS } from "@/notifications/contract"
import { fetchAdminUserTopics, updateAdminUserTopics } from "@/api/notifications"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { AdminNotificationsFeature } from "../AdminNotificationsFeature"

vi.mock("@/api/notifications", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    fetchAdminUserTopics: vi.fn(),
    updateAdminUserTopics: vi.fn(),
  }
})

type Topics = Awaited<ReturnType<typeof fetchAdminUserTopics>>

const topics: Topics = {
  user_id: "11111111-1111-4111-8111-111111111111",
  email: "student@example.com",
  allowed_topics: ["news.published", "events.published"],
  topics: ["news.published"],
}

const clients: QueryClient[] = []

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function renderFeature(
  language: "en" | "ru" = "en",
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
) {
  clients.push(queryClient)
  window.localStorage.setItem("ue:language", language)
  render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <AdminNotificationsFeature />
      </LanguageProvider>
    </QueryClientProvider>
  )
  return { queryClient, user: userEvent.setup() }
}

async function loadTopics(user: ReturnType<typeof userEvent.setup>) {
  const input = screen.getByRole("textbox", { name: "User ID" })
  await user.click(input)
  await user.paste(topics.user_id)
  await user.click(screen.getByRole("button", { name: "Load topics" }))
  expect(screen.getByRole("checkbox", { name: "Published news" })).toBeChecked()
  return input
}

beforeEach(() => {
  vi.mocked(fetchAdminUserTopics).mockReset().mockResolvedValue(topics)
  vi.mocked(updateAdminUserTopics).mockReset()
})

afterEach(() => {
  cleanup()
  for (const client of clients.splice(0)) client.clear()
})

describe("Admin notification topic changes", () => {
  it.each([
    {
      language: "en" as const,
      title: "Notifications",
      subtitle: "Manage user push notification topics and platform release announcements.",
      topicsTitle: "User topics",
      topicsDescription: "Load a user and adjust their push notification topics.",
      releaseTitle: "Release announcement",
    },
    {
      language: "ru" as const,
      title: "Уведомления",
      subtitle: "Управляйте темами push-уведомлений пользователей и объявлениями о релизах.",
      topicsTitle: "Темы уведомлений",
      topicsDescription: "Загрузите пользователя и настройте темы push-уведомлений.",
      releaseTitle: "Объявление о релизе",
    },
  ])(
    "presents localized headings for user topics and release announcements in $language",
    async (labels) => {
      await i18n.changeLanguage(labels.language)
      renderFeature(labels.language)

      expect(screen.getByRole("heading", { level: 1, name: labels.title })).toBeInTheDocument()
      expect(screen.getByText(labels.subtitle)).toBeInTheDocument()
      expect(screen.getByRole("heading", { name: labels.topicsTitle })).toBeInTheDocument()
      expect(screen.getByText(labels.topicsDescription)).toBeInTheDocument()
      expect(screen.getByRole("heading", { name: labels.releaseTitle })).toBeInTheDocument()
    }
  )

  it.each([
    {
      language: "en" as const,
      inputLabel: "User ID",
      loadLabel: "Load topics",
      saveLabel: "Save topics",
      labels: [
        "Published news",
        "Schedule changes",
        "Published events",
        "Chat messages",
        "System releases",
      ],
    },
    {
      language: "ru" as const,
      inputLabel: "ID пользователя",
      loadLabel: "Загрузить темы",
      saveLabel: "Сохранить",
      labels: [
        "Опубликованные новости",
        "Изменения расписания",
        "Опубликованные мероприятия",
        "Сообщения чата",
        "Системные релизы",
      ],
    },
  ])(
    "translates canonical topics in $language without changing their saved IDs",
    async ({ language, inputLabel, loadLabel, saveLabel, labels }) => {
      const response: Topics = { ...topics, allowed_topics: [...CANONICAL_NOTIFICATION_TOPICS] }
      vi.mocked(fetchAdminUserTopics).mockResolvedValue(response)
      vi.mocked(updateAdminUserTopics).mockResolvedValue({
        ...response,
        topics: ["events.published"],
      })
      await i18n.changeLanguage(language)
      const { user } = renderFeature(language)
      await user.click(screen.getByRole("textbox", { name: inputLabel }))
      await user.paste(topics.user_id)
      await user.click(screen.getByRole("button", { name: loadLabel }))

      for (const label of labels) {
        expect(screen.getByRole("checkbox", { name: label })).toBeInTheDocument()
      }
      await user.click(screen.getByRole("checkbox", { name: labels[0]! }))
      await user.click(screen.getByRole("checkbox", { name: labels[2]! }))
      await user.click(screen.getByRole("button", { name: saveLabel }))
      expect(updateAdminUserTopics).toHaveBeenCalledExactlyOnceWith(topics.user_id, [
        "events.published",
      ])
    }
  )

  it("trims the requested user ID and prevents another load while the request is pending", async () => {
    const pending = deferred<Topics>()
    vi.mocked(fetchAdminUserTopics).mockReturnValueOnce(pending.promise)
    const { user } = renderFeature()
    const input = screen.getByRole("textbox", { name: "User ID" })
    const load = screen.getByRole("button", { name: "Load topics" })
    // The field fills its column, as the button does when they stack.
    expect(input).toHaveClass("w-full")
    await user.click(input)
    await user.paste(`  ${topics.user_id}  `)
    await user.click(load)

    expect(fetchAdminUserTopics).toHaveBeenCalledExactlyOnceWith(topics.user_id)
    expect(input).toBeDisabled()
    expect(load).toBeDisabled()
    expect(load).toHaveTextContent("Loading")
    await user.click(load)
    expect(fetchAdminUserTopics).toHaveBeenCalledTimes(1)

    await act(async () => pending.resolve(topics))
    expect(input).toBeEnabled()
    expect(load).toBeEnabled()
    expect(screen.getByRole("checkbox", { name: "Published news" })).toBeChecked()
    expect(screen.getByRole("checkbox", { name: "Published events" })).not.toBeChecked()
    // A loaded confirmation is a polite status, never an alert.
    expect(screen.getByRole("status")).toHaveTextContent(
      `Topics loaded for ${topics.email} (ID ${topics.user_id}).`
    )
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("never offers a blank topic key, whatever the server lists as allowed or selected", async () => {
    vi.mocked(fetchAdminUserTopics).mockResolvedValue({
      ...topics,
      allowed_topics: ["news.published", "   ", ""],
      topics: ["", "  ", "news.published"],
    })
    vi.mocked(updateAdminUserTopics).mockResolvedValue(topics)
    const { user } = renderFeature()
    await loadTopics(user)

    await user.click(screen.getByRole("button", { name: "Save topics" }))

    expect(updateAdminUserTopics).toHaveBeenCalledExactlyOnceWith(topics.user_id, [
      "news.published",
    ])
  })

  it("saves only selected allowed topics for the loaded user and adopts the server response", async () => {
    const pending = deferred<Topics>()
    vi.mocked(updateAdminUserTopics).mockReturnValueOnce(pending.promise)
    const { user } = renderFeature()
    const input = await loadTopics(user)
    await user.clear(input)
    await user.paste("22222222-2222-4222-8222-222222222222")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await user.click(screen.getByRole("checkbox", { name: "Published news" }))
    await user.click(screen.getByRole("checkbox", { name: "Published events" }))
    const save = screen.getByRole("button", { name: "Save topics" })
    await user.click(save)

    expect(updateAdminUserTopics).toHaveBeenCalledExactlyOnceWith(topics.user_id, [
      "events.published",
    ])
    expect(input).toBeDisabled()
    expect(save).toBeDisabled()
    expect(screen.getByRole("button", { name: /Loading/ })).toBeDisabled()
    expect(screen.getByRole("checkbox", { name: "Published news" })).toBeDisabled()
    expect(screen.getByRole("checkbox", { name: "Published events" })).toBeDisabled()
    await user.click(save)
    expect(updateAdminUserTopics).toHaveBeenCalledTimes(1)

    await act(async () =>
      pending.resolve({
        ...topics,
        email: "updated@example.com",
        allowed_topics: ["news.published", "events.published", "schedule.changed"],
        topics: ["news.published", "schedule.changed"],
      })
    )
    expect(screen.getByRole("status")).toHaveTextContent("Topics updated successfully.")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByText(/Managing topics for updated@example.com/)).toBeInTheDocument()
    expect(screen.getByRole("checkbox", { name: "Published news" })).toBeChecked()
    expect(screen.getByRole("checkbox", { name: "Published events" })).not.toBeChecked()
    expect(screen.getByRole("checkbox", { name: "Schedule changes" })).toBeChecked()
    expect(save).toBeEnabled()
    expect(input).toBeEnabled()
  })

  it("clears loaded controls when a whitespace-only user ID is rejected without a request", async () => {
    const { user } = renderFeature()
    const input = await loadTopics(user)
    await user.clear(input)
    await user.paste("   ")
    await user.click(screen.getByRole("button", { name: "Load topics" }))

    expect(fetchAdminUserTopics).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("alert")).toHaveTextContent("Please enter a valid user ID.")
    expect(screen.queryByRole("checkbox", { name: "Published news" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Save topics" })).not.toBeInTheDocument()
    await user.click(input)
    await user.paste(topics.user_id)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("clears old topics after a failed reload and resets the error when loading again", async () => {
    const failed = deferred<Topics>()
    const recovered = deferred<Topics>()
    vi.mocked(fetchAdminUserTopics)
      .mockResolvedValueOnce(topics)
      .mockReturnValueOnce(failed.promise)
      .mockReturnValueOnce(recovered.promise)
    const { user } = renderFeature()
    await loadTopics(user)
    await user.click(screen.getByRole("button", { name: "Load topics" }))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await act(async () => failed.reject(new Error("Topic service is offline")))

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load topics for this user.")
    expect(screen.queryByRole("button", { name: "Save topics" })).not.toBeInTheDocument()
    expect(screen.queryByRole("checkbox", { name: "Published news" })).not.toBeInTheDocument()
    const load = screen.getByRole("button", { name: "Load topics" })
    expect(load).toBeEnabled()
    await user.click(load)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await act(async () => recovered.resolve({ ...topics, topics: [] }))
    expect(screen.getByRole("checkbox", { name: "Published news" })).not.toBeChecked()
    expect(screen.getByRole("checkbox", { name: "Published events" })).not.toBeChecked()
    expect(screen.getByRole("status")).toHaveTextContent("Topics loaded for")
  })

  it("preserves unsaved choices after a save failure and clears feedback before retrying", async () => {
    const failed = deferred<Topics>()
    const recovered = deferred<Topics>()
    vi.mocked(updateAdminUserTopics)
      .mockReturnValueOnce(failed.promise)
      .mockReturnValueOnce(recovered.promise)
    const { user } = renderFeature()
    await loadTopics(user)
    await user.click(screen.getByRole("checkbox", { name: "Published news" }))
    const save = screen.getByRole("button", { name: "Save topics" })
    await user.click(save)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    await act(async () => failed.reject(new Error("Topic update failed")))

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to save topics.")
    expect(screen.getByRole("checkbox", { name: "Published news" })).not.toBeChecked()
    expect(screen.getByRole("checkbox", { name: "Published news" })).toBeEnabled()
    expect(save).toBeEnabled()
    await user.click(save)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(updateAdminUserTopics).toHaveBeenNthCalledWith(2, topics.user_id, [])
    await act(async () => recovered.resolve({ ...topics, topics: [] }))
    expect(screen.getByRole("status")).toHaveTextContent("Topics updated successfully.")
    expect(save).toBeEnabled()
  })

  it("resets loaded topics and user ID input when the session generation becomes invalid", async () => {
    const generationKey = "ecosystem.session.generation.v1"
    const previousGeneration = window.localStorage.getItem(generationKey)
    const invalidGeneration = "not-json"
    window.localStorage.removeItem(generationKey)
    acceptBrowserSessionGeneration()
    try {
      const { user } = renderFeature()
      await loadTopics(user)
      expect(screen.getByRole("textbox", { name: "User ID" })).toHaveValue(topics.user_id)
      expect(screen.getByRole("status")).toHaveTextContent("Topics loaded for")

      await act(async () => {
        window.localStorage.setItem(generationKey, invalidGeneration)
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: generationKey,
            oldValue: null,
            newValue: invalidGeneration,
          })
        )
        await Promise.resolve()
      })

      expect(screen.getByRole("textbox", { name: "User ID" })).toHaveValue("")
      expect(screen.queryByRole("checkbox", { name: "Published news" })).not.toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Save topics" })).not.toBeInTheDocument()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
    } finally {
      cleanup()
      if (previousGeneration === null) {
        window.localStorage.removeItem(generationKey)
      } else {
        window.localStorage.setItem(generationKey, previousGeneration)
      }
      await act(async () => {
        acceptBrowserSessionGeneration()
        await Promise.resolve()
      })
    }
  })
})
