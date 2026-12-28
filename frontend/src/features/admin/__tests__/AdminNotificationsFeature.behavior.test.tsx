type _MockedModuleType1 = typeof import("@/api/notifications")
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  notifyManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query"
import { AxiosError, AxiosHeaders } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import i18n from "@/i18n/config"
import { CANONICAL_NOTIFICATION_TOPICS } from "@/notifications/contract"
import {
  ADMIN_DEAD_LETTER_MAX_OFFSET,
  ADMIN_DEAD_LETTER_PAGE_SIZE,
  adminDeadLetterQueueQueryKey,
  getAdminDeadLetterPageCount,
  hasNextAdminDeadLetterPage,
} from "@/api/hooks/adminNotifications"
import { currentUserQueryKey, currentUserQueryOptions } from "@/api/hooks/users"
import { createQueryClient } from "@/app/queryClient"
import { testUser } from "@/tests/mocks/handlers"
import {
  fetchAdminUserTopics,
  fetchDeadLetterQueue,
  purgeDeadLetterJobs,
  retryDeadLetterJobs,
  updateAdminUserTopics,
} from "@/api/notifications"
import { AdminNotificationsFeature } from "../AdminNotificationsFeature"

vi.mock("@/api/notifications", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    fetchAdminUserTopics: vi.fn(),
    fetchDeadLetterQueue: vi.fn(),
    purgeDeadLetterJobs: vi.fn(),
    retryDeadLetterJobs: vi.fn(),
    updateAdminUserTopics: vi.fn(),
  }
})

type Topics = Awaited<ReturnType<typeof fetchAdminUserTopics>>
type Queue = Awaited<ReturnType<typeof fetchDeadLetterQueue>>

const topics: Topics = {
  user_id: "11111111-1111-4111-8111-111111111111",
  email: "student@example.com",
  allowed_topics: ["news.published", "events.published"],
  topics: ["news.published"],
}

const queue: Queue = {
  items: [
    {
      id: "11111111-1111-4111-8111-111111111111",
      record_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      kind: "event",
      locale: "en",
      enqueued_at: "2026-10-02T12:00:00Z",
      attempts: 2,
      last_error: "Delivery failed",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      record_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      kind: "news",
      locale: "ru",
      enqueued_at: "2026-10-01T12:00:00Z",
      attempts: 3,
      last_error: "Delivery failed",
    },
  ],
  total: 2,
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
  }),
  campusTimeZone?: string
) {
  clients.push(queryClient)
  window.localStorage.setItem("ue:language", language)
  const feature = (
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <AdminNotificationsFeature />
      </LanguageProvider>
    </QueryClientProvider>
  )
  render(
    campusTimeZone ? (
      <CampusTimezoneProvider timeZone={campusTimeZone}>{feature}</CampusTimezoneProvider>
    ) : (
      feature
    )
  )
  return { queryClient, user: userEvent.setup() }
}

async function settleQueue(queryClient: QueryClient) {
  await waitFor(() => {
    expect(queryClient.isMutating()).toBe(0)
    expect(queryClient.isFetching({ queryKey: adminDeadLetterQueueQueryKey })).toBe(0)
  })
  await act(async () => {
    await new Promise<void>((resolve) => notifyManager.schedule(resolve))
  })
}

async function clickQueueAction(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(screen.getByRole("button", { name: label }))
  if (label === "Delete selected") {
    const confirmation = within(screen.getByRole("alertdialog"))
    await user.click(confirmation.getByRole("button", { name: /delete|удалить/i }))
  }
}

async function loadTopics(user: ReturnType<typeof userEvent.setup>) {
  const input = screen.getByRole("textbox", { name: "User ID" })
  await user.click(input)
  await user.paste(topics.user_id)
  await user.click(screen.getByRole("button", { name: "Load topics" }))
  expect(screen.getByRole("checkbox", { name: "Published news" })).toBeChecked()
  return input
}

function queueActionResult(ids: string[]): Awaited<ReturnType<typeof retryDeadLetterJobs>> {
  return {
    data: { success: true, affected_count: ids.length, job_ids: ids },
    status: 200,
    statusText: "OK",
    headers: new AxiosHeaders(),
    config: { headers: new AxiosHeaders() },
  }
}

beforeEach(() => {
  vi.mocked(fetchAdminUserTopics).mockReset().mockResolvedValue(topics)
  vi.mocked(fetchDeadLetterQueue).mockReset().mockResolvedValue(queue)
  vi.mocked(updateAdminUserTopics).mockReset()
  vi.mocked(retryDeadLetterJobs).mockReset()
  vi.mocked(purgeDeadLetterJobs).mockReset()
})

afterEach(() => {
  cleanup()
  for (const client of clients.splice(0)) client.clear()
})

describe("Admin notification topic changes", () => {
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

    expect(screen.getByRole("alert")).toHaveTextContent("Topic service is offline")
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

    expect(screen.getByRole("alert")).toHaveTextContent("Topic update failed")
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
})

describe("Admin dead-letter queue actions", () => {
  it.each(["bulk", "row"] as const)(
    "requires an accessible confirmation before the %s purge action",
    async (mode) => {
      const { user, queryClient } = renderFeature()
      await settleQueue(queryClient)
      const jobId = queue.items[0]!.id
      const table = within(screen.getByRole("table", { name: "Dead-letter queue" }))
      const row = table.getByRole("row", {
        name: (name) => name.includes(queue.items[0]!.record_id),
      })
      const openPurge = async () => {
        if (mode === "bulk") {
          const selection = screen.getByRole("checkbox", {
            name: `Select job ${jobId}`,
          }) as HTMLInputElement
          if (!selection.checked) {
            await user.click(selection)
          }
          await user.click(screen.getByRole("button", { name: "Delete selected" }))
        } else {
          await user.click(within(row).getByRole("button", { name: "Delete" }))
        }
      }

      await openPurge()
      expect(purgeDeadLetterJobs).not.toHaveBeenCalled()
      let confirmation = screen.getByRole("alertdialog")
      await user.click(within(confirmation).getByRole("button", { name: /cancel/i }))
      expect(purgeDeadLetterJobs).not.toHaveBeenCalled()
      if (mode === "bulk") {
        expect(screen.getByRole("checkbox", { name: `Select job ${jobId}` })).toBeChecked()
      }

      await openPurge()
      confirmation = screen.getByRole("alertdialog")
      await user.click(within(confirmation).getByRole("button", { name: /delete|purge/i }))
      await waitFor(() => expect(purgeDeadLetterJobs).toHaveBeenCalledExactlyOnceWith([jobId]))
    }
  )
  it("selects the refreshed rows when equally many previously selected jobs disappeared", async () => {
    const { user, queryClient } = renderFeature()
    await settleQueue(queryClient)
    await user.click(screen.getByRole("checkbox", { name: "Select all jobs" }))
    const refreshed: Queue = {
      items: [
        {
          ...queue.items[0]!,
          id: "33333333-3333-4333-8333-333333333333",
          record_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          enqueued_at: "2026-10-03T13:00:00Z",
        },
        {
          ...queue.items[1]!,
          id: "44444444-4444-4444-8444-444444444444",
          record_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          enqueued_at: "2026-10-03T12:00:00Z",
        },
      ],
      total: 2,
    }
    vi.mocked(fetchDeadLetterQueue).mockResolvedValueOnce(refreshed)
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: adminDeadLetterQueueQueryKey })
    })
    await settleQueue(queryClient)
    expect(fetchDeadLetterQueue).toHaveBeenCalledTimes(2)

    const all = screen.getByRole("checkbox", { name: "Select all jobs" })
    for (const job of refreshed.items) {
      expect(screen.getByRole("checkbox", { name: `Select job ${job.id}` })).not.toBeChecked()
    }
    expect(all).not.toBeChecked()
    expect(screen.getByRole("button", { name: "Retry selected" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Delete selected" })).toBeDisabled()

    await user.click(all)
    expect(all).toBeChecked()
    for (const job of refreshed.items) {
      expect(screen.getByRole("checkbox", { name: `Select job ${job.id}` })).toBeChecked()
    }
    expect(screen.getByRole("button", { name: "Retry selected" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Delete selected" })).toBeEnabled()
  })

  it.each([
    { label: "Retry selected", action: retryDeadLetterJobs },
    { label: "Delete selected", action: purgeDeadLetterJobs },
  ])(
    "sends only selected jobs still present after a refetch for $label",
    async ({ label, action }) => {
      const pending = deferred<Awaited<ReturnType<typeof retryDeadLetterJobs>>>()
      vi.mocked(action).mockReturnValueOnce(pending.promise)
      const { user, queryClient } = renderFeature()
      await settleQueue(queryClient)
      await user.click(screen.getByRole("checkbox", { name: "Select all jobs" }))
      const newlyArrived = {
        ...queue.items[0]!,
        id: "33333333-3333-4333-8333-333333333333",
        record_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        enqueued_at: "2026-10-03T12:00:00Z",
      }
      vi.mocked(fetchDeadLetterQueue).mockResolvedValueOnce({
        items: [newlyArrived, queue.items[0]!],
        total: 2,
      })
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: adminDeadLetterQueueQueryKey })
      })
      await settleQueue(queryClient)
      expect(fetchDeadLetterQueue).toHaveBeenCalledTimes(2)
      expect(
        screen.getByRole("checkbox", { name: `Select job ${queue.items[0]!.id}` })
      ).toBeChecked()
      expect(
        screen.getByRole("checkbox", { name: `Select job ${newlyArrived.id}` })
      ).not.toBeChecked()

      await clickQueueAction(user, label)
      try {
        expect(action).toHaveBeenCalledExactlyOnceWith([queue.items[0]!.id])
      } finally {
        vi.mocked(fetchDeadLetterQueue).mockResolvedValue({ items: [newlyArrived], total: 1 })
        await act(async () => pending.resolve(queueActionResult([queue.items[0]!.id])))
        await settleQueue(queryClient)
      }
      expect(screen.getByText("Total jobs: 1")).toBeInTheDocument()
      expect(screen.getByRole("button", { name: label })).toBeDisabled()
    }
  )

  it.each([
    { label: "Retry selected", action: retryDeadLetterJobs },
    { label: "Delete selected", action: purgeDeadLetterJobs },
  ])("refreshes only the queue after $label succeeds", async ({ label, action }) => {
    vi.mocked(action).mockResolvedValueOnce(queueActionResult([queue.items[0]!.id]))
    const { user, queryClient } = renderFeature()
    await settleQueue(queryClient)

    const cachedUser = {
      ...testUser,
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      role: "admin" as const,
    }
    queryClient.setQueryData(currentUserQueryKey, cachedUser)
    const fetchUser = vi.fn().mockResolvedValue(cachedUser)
    const observer = new QueryObserver(queryClient, {
      ...currentUserQueryOptions(),
      queryFn: fetchUser,
    })
    const unsubscribe = observer.subscribe(() => {})
    try {
      expect(fetchUser).not.toHaveBeenCalled()
      await user.click(screen.getByRole("checkbox", { name: `Select job ${queue.items[0]!.id}` }))
      vi.mocked(fetchDeadLetterQueue).mockResolvedValue({ items: [queue.items[1]!], total: 1 })
      await clickQueueAction(user, label)
      await settleQueue(queryClient)

      expect(action).toHaveBeenCalledExactlyOnceWith([queue.items[0]!.id])
      expect(fetchDeadLetterQueue).toHaveBeenCalledTimes(2)
      expect(screen.getByText("Total jobs: 1")).toBeInTheDocument()
      expect(fetchUser).not.toHaveBeenCalled()
      expect(queryClient.getQueryData(currentUserQueryKey)).toEqual(cachedUser)
    } finally {
      unsubscribe()
    }
  })

  it("keeps bulk actions disabled without selection and tracks partial versus complete selection", async () => {
    const { user, queryClient } = renderFeature()
    await settleQueue(queryClient)
    const all = screen.getByRole("checkbox", { name: "Select all jobs" })
    const first = screen.getByRole("checkbox", { name: `Select job ${queue.items[0]!.id}` })
    const second = screen.getByRole("checkbox", { name: `Select job ${queue.items[1]!.id}` })
    const retry = screen.getByRole("button", { name: "Retry selected" })
    const purge = screen.getByRole("button", { name: "Delete selected" })
    // Each icon sits in the button's inline icon slot, on the label's line.
    for (const button of [retry, purge]) {
      expect(button.querySelector("svg")?.parentElement).toHaveClass("inline-flex")
    }
    expect(retry).toBeDisabled()
    expect(purge).toBeDisabled()
    expect(all).not.toBeChecked()
    await user.click(first)
    expect(all).not.toBeChecked()
    expect(retry).toBeEnabled()
    expect(purge).toBeEnabled()
    await user.click(second)
    expect(all).toBeChecked()
    await user.click(first)
    expect(all).not.toBeChecked()
    await user.click(all)
    expect(first).toBeChecked()
    expect(second).toBeChecked()
    expect(all).toBeChecked()
    await user.click(all)
    expect(first).not.toBeChecked()
    expect(second).not.toBeChecked()
    expect(all).not.toBeChecked()
    expect(retry).toBeDisabled()
    expect(purge).toBeDisabled()
  })

  it("highlights exactly the selected job and clears the highlight on deselection", async () => {
    const { user, queryClient } = renderFeature()
    await settleQueue(queryClient)
    const table = within(screen.getByRole("table", { name: "Dead-letter queue" }))
    const firstRow = table.getByRole("row", {
      name: (name) => name.includes(queue.items[0]!.record_id),
    })
    const secondRow = table.getByRole("row", {
      name: (name) => name.includes(queue.items[1]!.record_id),
    })
    const first = within(firstRow).getByRole("checkbox", {
      name: `Select job ${queue.items[0]!.id}`,
    })
    const selectedBackground = "bg-brand/[calc(var(--opacity-subtle)*100%)]"
    expect(firstRow).not.toHaveClass(selectedBackground)
    expect(secondRow).not.toHaveClass(selectedBackground)

    await user.click(first)
    expect(first).toBeChecked()
    expect(firstRow).toHaveClass(selectedBackground)
    expect(secondRow).not.toHaveClass(selectedBackground)

    await user.click(first)
    expect(first).not.toBeChecked()
    expect(firstRow).not.toHaveClass(selectedBackground)
    expect(secondRow).not.toHaveClass(selectedBackground)
  })

  it.each([
    { label: "Retry selected", action: retryDeadLetterJobs },
    { label: "Delete selected", action: purgeDeadLetterJobs },
  ])(
    "locks all queue actions while $label is pending, then clears selection and refreshes jobs",
    async ({ label, action }) => {
      const pending = deferred<Awaited<ReturnType<typeof retryDeadLetterJobs>>>()
      vi.mocked(action).mockReturnValueOnce(pending.promise)
      const { user, queryClient } = renderFeature()
      await settleQueue(queryClient)
      await user.click(screen.getByRole("checkbox", { name: "Select all jobs" }))
      await clickQueueAction(user, label)
      const ids = queue.items.map((job) => job.id)
      expect(action).toHaveBeenCalledExactlyOnceWith(ids)
      for (const button of screen.getAllByRole("button", {
        name: /^(Retry|Delete)( selected)?$/,
      })) {
        expect(button).toBeDisabled()
        await user.click(button)
      }
      expect(action).toHaveBeenCalledTimes(1)

      const refreshed = deferred<Queue>()
      const refreshedQueue: Queue = {
        items: [
          {
            ...queue.items[0]!,
            id: "33333333-3333-4333-8333-333333333333",
            record_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            enqueued_at: "2026-10-03T12:00:00Z",
            last_error: "Delivery failed",
          },
        ],
        total: 1,
      }
      vi.mocked(fetchDeadLetterQueue).mockReturnValueOnce(refreshed.promise)
      await act(async () => pending.resolve(queueActionResult(ids)))
      await waitFor(() => expect(queryClient.isMutating()).toBe(0))
      await act(async () => {
        await new Promise<void>((resolve) => notifyManager.schedule(resolve))
      })
      try {
        expect(fetchDeadLetterQueue).toHaveBeenCalledTimes(2)
        expect(queryClient.isFetching({ queryKey: adminDeadLetterQueueQueryKey })).toBe(1)
        for (const job of queue.items) {
          expect(screen.getByRole("checkbox", { name: `Select job ${job.id}` })).not.toBeChecked()
        }
        expect(screen.getByRole("checkbox", { name: "Select all jobs" })).not.toBeChecked()
        expect(screen.getByRole("button", { name: "Retry selected" })).toBeDisabled()
        expect(screen.getByRole("button", { name: "Delete selected" })).toBeDisabled()
      } finally {
        await act(async () => refreshed.resolve(refreshedQueue))
        await settleQueue(queryClient)
      }
      expect(screen.getByText("Total jobs: 1")).toBeInTheDocument()
      expect(
        screen.getByRole("checkbox", { name: "Select job 33333333-3333-4333-8333-333333333333" })
      ).not.toBeChecked()
      expect(screen.getByRole("checkbox", { name: "Select all jobs" })).not.toBeChecked()
      for (const job of queue.items) {
        expect(
          screen.queryByRole("checkbox", { name: `Select job ${job.id}` })
        ).not.toBeInTheDocument()
      }
      expect(screen.getByRole("button", { name: "Retry selected" })).toBeDisabled()
      expect(screen.getByRole("button", { name: "Delete selected" })).toBeDisabled()
      for (const button of screen.getAllByRole("button", { name: /^(Retry|Delete)$/ })) {
        expect(button).toBeEnabled()
      }
    }
  )

  it.each([
    { label: "Retry selected", action: retryDeadLetterJobs },
    { label: "Delete selected", action: purgeDeadLetterJobs },
  ])(
    "retains selection after $label fails and removes the old error when the action restarts",
    async ({ label, action }) => {
      const failed = deferred<Awaited<ReturnType<typeof retryDeadLetterJobs>>>()
      const recovered = deferred<Awaited<ReturnType<typeof retryDeadLetterJobs>>>()
      vi.mocked(action).mockReturnValueOnce(failed.promise).mockReturnValueOnce(recovered.promise)
      const { user, queryClient } = renderFeature()
      await settleQueue(queryClient)
      const row = screen.getByRole("checkbox", { name: `Select job ${queue.items[1]!.id}` })
      await user.click(row)
      const button = screen.getByRole("button", { name: label })
      await clickQueueAction(user, label)
      await act(async () => failed.reject(new Error("Queue action failed")))
      await settleQueue(queryClient)
      expect(screen.getByRole("alert")).toHaveTextContent("Queue action failed")
      expect(row).toBeChecked()
      expect(button).toBeEnabled()
      expect(fetchDeadLetterQueue).toHaveBeenCalledTimes(1)
      await clickQueueAction(user, label)
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(action).toHaveBeenNthCalledWith(2, [queue.items[1]!.id])
      vi.mocked(fetchDeadLetterQueue).mockResolvedValue({ items: [queue.items[0]!], total: 1 })
      await act(async () => recovered.resolve(queueActionResult([queue.items[1]!.id])))
      await settleQueue(queryClient)
      expect(
        screen.queryByRole("checkbox", { name: `Select job ${queue.items[1]!.id}` })
      ).not.toBeInTheDocument()
      expect(button).toBeDisabled()
    }
  )

  it("dismisses an action error when the administrator changes the selected job", async () => {
    vi.mocked(retryDeadLetterJobs).mockRejectedValueOnce(new Error("Retry failed"))
    const { user, queryClient } = renderFeature()
    await settleQueue(queryClient)
    const first = screen.getByRole("checkbox", { name: `Select job ${queue.items[0]!.id}` })
    await user.click(first)
    await user.click(screen.getByRole("button", { name: "Retry selected" }))
    await settleQueue(queryClient)
    expect(screen.getByRole("alert")).toHaveTextContent("Retry failed")
    await user.click(first)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(first).not.toBeChecked()
  })
})

describe("Admin dead-letter queue inspection", () => {
  it.each([
    {
      language: "en" as const,
      locale: "en-US",
      tableName: "Dead-letter queue",
      kinds: ["Event", "News"],
      columns: ["Type", "Record ID", "Locale", "Enqueued at", "Attempts", "Last error", "Actions"],
      retryLabel: "Retry",
      deleteLabel: "Delete",
      noError: "No error recorded",
      deliveryFailed: "Delivery failed",
      subtitle: "Retry or purge notifications that landed in the dead-letter queue.",
      topicsTitle: "User topics",
      topicsDescription: "Load a user and adjust their push notification topics.",
    },
    {
      language: "ru" as const,
      locale: "ru-RU",
      tableName: "Отложенные уведомления",
      kinds: ["Событие", "Новость"],
      columns: [
        "Тип",
        "ID записи",
        "Язык",
        "Поставлено",
        "Попытки",
        "Последняя ошибка",
        "Действия",
      ],
      retryLabel: "Повторить",
      deleteLabel: "Удалить",
      noError: "Ошибок нет",
      deliveryFailed: "Ошибка доставки",
      subtitle: "Повторите или удалите уведомления, попавшие в отложенную очередь.",
      topicsTitle: "Темы уведомлений",
      topicsDescription: "Загрузите пользователя и настройте темы push-уведомлений.",
    },
  ])("explains the queue and exposes localized job details in $language", async (labels) => {
    const displayedQueue: Queue = {
      items: [
        { ...queue.items[0]!, enqueued_at: "2026-10-02T13:30:00Z" },
        { ...queue.items[1]!, enqueued_at: "2026-10-02T12:00:00Z", last_error: null },
      ],
      total: 2,
    }
    vi.mocked(fetchDeadLetterQueue).mockResolvedValue(displayedQueue)
    await i18n.changeLanguage(labels.language)
    const { queryClient } = renderFeature(labels.language)
    await settleQueue(queryClient)

    expect(screen.getByText(labels.subtitle)).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: labels.topicsTitle })).toBeInTheDocument()
    expect(screen.getByText(labels.topicsDescription)).toBeInTheDocument()
    const table = within(screen.getByRole("table", { name: labels.tableName }))
    for (const column of labels.columns) {
      expect(table.getByRole("columnheader", { name: column })).toBeInTheDocument()
    }

    const expectedDates = displayedQueue.items.map((job) =>
      new Intl.DateTimeFormat(labels.locale, {
        dateStyle: "medium",
        timeStyle: "short",
        hourCycle: "h23",
      }).format(new Date(job.enqueued_at))
    )
    expect(expectedDates[0]).not.toBe(expectedDates[1])
    for (const [index, job] of displayedQueue.items.entries()) {
      const row = within(table.getByRole("row", { name: (name) => name.includes(job.record_id) }))
      expect(row.getByRole("cell", { name: labels.kinds[index]! })).toBeInTheDocument()
      expect(row.getByRole("cell", { name: expectedDates[index]! })).toBeInTheDocument()
      // The server's one English phrase is shown in the reader's language.
      const error = row.getByText(job.last_error ? labels.deliveryFailed : labels.noError)
      expect(error).toHaveAttribute("title", job.last_error ? labels.deliveryFailed : "")
      expect(row.getByRole("button", { name: labels.retryLabel })).toHaveAttribute(
        "title",
        labels.retryLabel
      )
      expect(row.getByRole("button", { name: labels.deleteLabel })).toHaveAttribute(
        "title",
        labels.deleteLabel
      )
    }
  })

  // The English version reads the 24-hour clock too (owner decision 174).
  it.each([
    { campusZone: "UTC", enqueued: /^Dec 1, 2026, 23:46$/u },
    { campusZone: "Europe/Moscow", enqueued: /^Dec 2, 2026, 02:46$/u },
  ])("shows enqueue times in the $campusZone campus zone", async ({ campusZone, enqueued }) => {
    vi.mocked(fetchDeadLetterQueue).mockResolvedValue({
      items: [{ ...queue.items[0]!, enqueued_at: "2026-12-01T23:46:00Z" }],
      total: 1,
    })
    await i18n.changeLanguage("en")
    const { queryClient } = renderFeature("en", undefined, campusZone)
    await settleQueue(queryClient)

    const table = within(screen.getByRole("table", { name: "Dead-letter queue" }))
    const row = within(
      table.getByRole("row", { name: (name) => name.includes(queue.items[0]!.record_id) })
    )
    expect(row.getByRole("cell", { name: enqueued })).toBeInTheDocument()
  })

  it("caps DLQ pages at the API offset ceiling even when the server total is larger", () => {
    const total = 10_021

    expect(getAdminDeadLetterPageCount(total)).toBe(501)
    expect(hasNextAdminDeadLetterPage(9_980, 20, total)).toBe(true)
    expect(hasNextAdminDeadLetterPage(10_000, 20, total)).toBe(false)
  })

  const maxBrowsableJobs = ADMIN_DEAD_LETTER_MAX_OFFSET + ADMIN_DEAD_LETTER_PAGE_SIZE
  const totalAboveBrowsingCap = maxBrowsableJobs + 1
  const englishCapNotice = [
    `The API offset limit means only the first ${maxBrowsableJobs}`,
    `of ${totalAboveBrowsingCap} queue jobs can be browsed here.`,
  ].join(" ")
  const russianCapNotice = [
    `Лимит смещения API позволяет просматривать здесь только первые ${maxBrowsableJobs}`,
    `из ${totalAboveBrowsingCap} записей очереди.`,
  ].join(" ")

  it.each([
    { language: "en" as const, total: maxBrowsableJobs, expectedNotice: null },
    { language: "en" as const, total: totalAboveBrowsingCap, expectedNotice: englishCapNotice },
    { language: "ru" as const, total: totalAboveBrowsingCap, expectedNotice: russianCapNotice },
  ])(
    "explains the DLQ offset cap ($language, total $total)",
    async ({ language, total, expectedNotice }) => {
      await i18n.changeLanguage(language)
      vi.mocked(fetchDeadLetterQueue).mockResolvedValue({
        items: Array.from({ length: ADMIN_DEAD_LETTER_PAGE_SIZE }, (_, index) => ({
          ...queue.items[0]!,
          id: `dlq-cap-job-${index}`,
          record_id: `dlq-cap-record-${index}`,
        })),
        total,
      })

      const { queryClient } = renderFeature(language)
      await settleQueue(queryClient)

      expect(
        screen.getByText(language === "en" ? `Total jobs: ${total}` : `Всего задач: ${total}`)
      ).toBeInTheDocument()
      expect(
        screen.getByText(language === "en" ? "Page 1 of 501" : "Страница 1 из 501")
      ).toBeInTheDocument()
      // The offset cap is a polite notice, never an alert.
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      if (expectedNotice) {
        expect(screen.getByRole("status")).toHaveTextContent(expectedNotice)
      } else {
        expect(screen.queryByRole("status")).not.toBeInTheDocument()
      }
    }
  )

  it("loads later dead-letter pages and keeps navigation tied to the server total", async () => {
    await i18n.changeLanguage("en")
    const pageOne: Queue = {
      items: Array.from({ length: 20 }, (_, index) => ({
        ...queue.items[0]!,
        id: "dlq-job-" + index,
        record_id: "dlq-record-" + index,
      })),
      total: 21,
    }
    const pageTwo: Queue = {
      items: [{ ...queue.items[0]!, id: "dlq-job-20", record_id: "dlq-record-20" }],
      total: 21,
    }
    const requests: Array<{ limit?: number; offset?: number }> = []
    vi.mocked(fetchDeadLetterQueue).mockImplementation(async (params) => {
      requests.push(params ?? {})
      return params?.offset === 20 ? pageTwo : pageOne
    })

    const { queryClient, user } = renderFeature("en")
    await settleQueue(queryClient)
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument()
    expect(screen.getByText("dlq-record-0")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Go to next page" }))
    await waitFor(() => expect(screen.getByText("dlq-record-20")).toBeInTheDocument())

    expect(screen.queryByText("dlq-record-0")).not.toBeInTheDocument()
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Go to previous page" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Go to next page" })).toBeDisabled()
    await user.click(screen.getByRole("button", { name: "Go to previous page" }))
    await waitFor(() => expect(screen.getByText("dlq-record-0")).toBeInTheDocument())
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument()
    expect(requests).toEqual([
      { limit: 20, offset: 0 },
      { limit: 20, offset: 20 },
    ])
  })

  it("clamps the active page when the server total shrinks below its offset", async () => {
    await i18n.changeLanguage("en")
    const firstPage: Queue = {
      items: Array.from({ length: 20 }, (_, index) => ({
        ...queue.items[0]!,
        id: "dlq-job-" + index,
        record_id: "dlq-record-" + index,
      })),
      total: 21,
    }
    const secondPage: Queue = {
      items: [{ ...queue.items[0]!, id: "dlq-job-20", record_id: "dlq-record-20" }],
      total: 21,
    }
    const shrunkenPage: Queue = {
      items: [{ ...queue.items[0]!, id: "dlq-shrunk-job", record_id: "dlq-shrunk-record" }],
      total: 5,
    }
    const requests: Array<{ limit?: number; offset?: number }> = []
    let hasShrunk = false
    vi.mocked(fetchDeadLetterQueue).mockImplementation(async (params) => {
      requests.push(params ?? {})
      if (params?.offset === 20) {
        return hasShrunk ? { items: [], total: 5 } : secondPage
      }
      return hasShrunk ? shrunkenPage : firstPage
    })

    const { queryClient, user } = renderFeature("en")
    await settleQueue(queryClient)
    await user.click(screen.getByRole("button", { name: "Go to next page" }))
    await waitFor(() => expect(screen.getByText("dlq-record-20")).toBeInTheDocument())

    hasShrunk = true
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: adminDeadLetterQueueQueryKey })
    })
    await waitFor(() => expect(screen.getByText("dlq-shrunk-record")).toBeInTheDocument())
    await settleQueue(queryClient)

    expect(screen.queryByText("Page 2 of 2")).not.toBeInTheDocument()
    expect(requests).toEqual([
      { limit: 20, offset: 0 },
      { limit: 20, offset: 20 },
      { limit: 20, offset: 20 },
      { limit: 20, offset: 0 },
    ])
  })

  it("does not announce an empty queue before the first request completes", async () => {
    const pending = deferred<Queue>()
    vi.mocked(fetchDeadLetterQueue).mockReturnValueOnce(pending.promise)
    const { queryClient } = renderFeature()

    expect(fetchDeadLetterQueue).toHaveBeenCalledTimes(1)
    expect(queryClient.isFetching({ queryKey: adminDeadLetterQueueQueryKey })).toBe(1)
    expect(screen.queryByRole("table")).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("No dead-lettered jobs at the moment.")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Retry selected" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Delete selected" })).toBeDisabled()

    await act(async () => pending.resolve(queue))
    await settleQueue(queryClient)
    expect(screen.getByRole("table", { name: "Dead-letter queue" })).toBeInTheDocument()
    expect(screen.getByText("Total jobs: 2")).toBeInTheDocument()
  })

  it("keeps the form usable while an offline queue retry pauses and recovers on reconnect", async () => {
    const reconnected = deferred<Queue>()
    vi.mocked(fetchDeadLetterQueue)
      .mockRejectedValueOnce(new AxiosError("Network Error", "ERR_NETWORK"))
      .mockReturnValueOnce(reconnected.promise)
    const wasOnline = onlineManager.isOnline()
    onlineManager.setOnline(false)
    const queryClient = createQueryClient()
    const paused = deferred<void>()
    const stopObserving = queryClient.getQueryCache().subscribe(() => {
      if (queryClient.getQueryState(adminDeadLetterQueueQueryKey)?.fetchStatus === "paused") {
        paused.resolve(undefined)
      }
    })
    try {
      renderFeature("en", queryClient)
      expect(fetchDeadLetterQueue).toHaveBeenCalledTimes(1)
      await act(async () => {
        await paused.promise
        await new Promise<void>((resolve) => notifyManager.schedule(resolve))
      })

      expect(fetchDeadLetterQueue).toHaveBeenCalledTimes(1)
      expect(screen.getByRole("textbox", { name: "User ID" })).toBeEnabled()
      expect(screen.getByRole("button", { name: "Load topics" })).toBeEnabled()
      expect(screen.getByRole("button", { name: "Retry selected" })).toBeDisabled()
      expect(screen.getByRole("button", { name: "Delete selected" })).toBeDisabled()
      expect(screen.queryByRole("table")).not.toBeInTheDocument()

      await act(async () => onlineManager.setOnline(true))
      expect(fetchDeadLetterQueue).toHaveBeenCalledTimes(2)
      await act(async () => reconnected.resolve(queue))
      await settleQueue(queryClient)
      expect(screen.getByRole("table", { name: "Dead-letter queue" })).toBeInTheDocument()
      expect(screen.getByText("Total jobs: 2")).toBeInTheDocument()
      expect(screen.queryByText("No dead-lettered jobs at the moment.")).not.toBeInTheDocument()
    } finally {
      stopObserving()
      queryClient.clear()
      onlineManager.setOnline(wasOnline)
    }
  })
})
