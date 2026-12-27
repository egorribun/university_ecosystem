import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AxiosHeaders } from "axios"
import { IsRestoringProvider, QueryClient, QueryClientProvider } from "@tanstack/react-query"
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
    fetchDeadLetterQueue: vi.fn(),
    purgeDeadLetterJobs: vi.fn(),
    retryDeadLetterJobs: vi.fn(),
    updateAdminUserTopics: vi.fn(),
  }
})

import {
  ADMIN_DEAD_LETTER_PAGE_SIZE,
  adminDeadLetterQueueQueryKey,
} from "@/api/hooks/adminNotifications"
import {
  fetchAdminUserTopics,
  fetchDeadLetterQueue,
  purgeDeadLetterJobs,
  retryDeadLetterJobs,
  updateAdminUserTopics,
} from "@/api/notifications"
import { LanguageProvider } from "@/contexts/LanguageContext"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { AdminNotificationsFeature } from "../AdminNotificationsFeature"
import { deferred } from "@/tests/helpers/testHarness"

type Topics = Awaited<ReturnType<typeof fetchAdminUserTopics>>
type Queue = Awaited<ReturnType<typeof fetchDeadLetterQueue>>
type QueueJob = Queue["items"][number]
type ActionResponse = Awaited<ReturnType<typeof retryDeadLetterJobs>>

function makeJob(index: number, overrides: Partial<QueueJob> = {}): QueueJob {
  return {
    id: `dlq-job-${index}`,
    record_id: `dlq-record-${index}`,
    kind: index % 2 === 0 ? "event" : "news",
    locale: "en",
    enqueued_at: "2026-10-02T12:00:00Z",
    attempts: 2,
    last_error: "Delivery failed",
    ...overrides,
  }
}

const sampleTopics: Topics = {
  user_id: "11111111-1111-4111-8111-111111111111",
  email: "student@example.edu",
  allowed_topics: ["news.published", "events.published"],
  topics: ["news.published"],
}

const singleJobQueue: Queue = {
  items: [makeJob(1)],
  total: 1,
}

const activeClients: QueryClient[] = []

function renderFeature(
  queryClient = createTestQueryClient(),
  preloadedNamespaces: string[] = [],
  restoring = false
) {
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
          <IsRestoringProvider value={restoring}>
            <AdminNotificationsFeature />
          </IsRestoringProvider>
        </QueryClientProvider>
      </I18nextProvider>
    </LanguageProvider>
  )
  return { ...view, queryClient, i18n, user: userEvent.setup() }
}

beforeEach(() => {
  vi.mocked(fetchAdminUserTopics).mockReset().mockResolvedValue(sampleTopics)
  vi.mocked(fetchDeadLetterQueue).mockReset().mockResolvedValue(singleJobQueue)
  vi.mocked(updateAdminUserTopics).mockReset().mockResolvedValue(sampleTopics)
  vi.mocked(retryDeadLetterJobs).mockReset()
  vi.mocked(purgeDeadLetterJobs).mockReset()
})

afterEach(() => {
  cleanup()
  window.localStorage.removeItem("ue:language")
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("AdminNotificationsFeature behavioral contracts", () => {
  it("does not call the queue empty before it has been asked for", async () => {
    // A query that waits for the persisted cache is pending without fetching.
    renderFeature(createTestQueryClient(), ["admin", "common"], true)

    expect(await screen.findByText(enAdmin.notifications.title)).toBeInTheDocument()
    expect(screen.queryByText(enAdmin.notifications.empty)).not.toBeInTheDocument()
    expect(fetchDeadLetterQueue).not.toHaveBeenCalled()
  })

  it("loads the common namespace lazily for pagination controls alongside admin queue headings", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity } },
    })
    queryClient.setQueryData(adminDeadLetterQueueQueryKey, {
      items: Array.from({ length: ADMIN_DEAD_LETTER_PAGE_SIZE }, (_, index) => makeJob(index)),
      total: ADMIN_DEAD_LETTER_PAGE_SIZE + 1,
    })

    renderFeature(queryClient)

    expect(
      screen.getByRole("heading", { level: 1, name: "Notification queue" })
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Go to previous page" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Go to next page" })).toBeInTheDocument()
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument()
  })

  it("exposes explicit accessible labels for dead-letter table headers, checkboxes, and row actions", async () => {
    renderFeature()
    const table = await screen.findByRole("table", { name: "Dead-letter queue" })

    expect(within(table).getByRole("columnheader", { name: "Select all jobs" })).toBeInTheDocument()
    expect(within(table).getByRole("columnheader", { name: "Type" })).toBeInTheDocument()
    expect(
      within(table).getByRole("checkbox", { name: "Select job dlq-job-1" })
    ).toBeInTheDocument()

    const retryButton = within(table).getByRole("button", { name: "Retry" })
    const purgeButton = within(table).getByRole("button", { name: "Delete" })
    expect(retryButton).toHaveAttribute("aria-label", "Retry")
    expect(purgeButton).toHaveAttribute("aria-label", "Delete")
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
    await screen.findByRole("table", { name: "Dead-letter queue" })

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
    await screen.findByRole("table", { name: "Dead-letter queue" })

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
    await screen.findByRole("table", { name: "Dead-letter queue" })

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

  it("shows the localized fetch fallback alert when loading the queue rejects without a message", async () => {
    vi.useFakeTimers()
    vi.mocked(fetchDeadLetterQueue).mockRejectedValue({ status: 502 })

    renderFeature()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load the dead-letter queue.")
  })

  it("disables row retry during purge confirmation, titles the dialog, and closes it on cancel", async () => {
    const { user } = renderFeature()
    const table = await screen.findByRole("table", { name: "Dead-letter queue" })
    const rowRetryButton = within(table).getByRole("button", { name: "Retry" })
    const rowPurgeButton = within(table).getByRole("button", { name: "Delete" })

    expect(rowRetryButton).toBeEnabled()
    await user.click(rowPurgeButton)

    const dialog = screen.getByRole("alertdialog", { name: "Delete dead-letter jobs?" })
    expect(dialog).toBeInTheDocument()
    expect(rowRetryButton).toBeDisabled()

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(purgeDeadLetterJobs).not.toHaveBeenCalled()
    expect(rowRetryButton).toBeEnabled()
  })

  it("ignores purge confirmation when a retry request is already pending from the same render frame", async () => {
    const pendingRetry = deferred<ActionResponse>()
    vi.mocked(retryDeadLetterJobs).mockReturnValueOnce(pendingRetry.promise)

    const { user } = renderFeature()
    const table = await screen.findByRole("table", { name: "Dead-letter queue" })
    const rowRetryButton = within(table).getByRole("button", { name: "Retry" })
    const rowPurgeButton = within(table).getByRole("button", { name: "Delete" })

    await act(async () => {
      fireEvent.click(rowRetryButton)
      fireEvent.click(rowPurgeButton)
    })

    expect(retryDeadLetterJobs).toHaveBeenCalledExactlyOnceWith(["dlq-job-1"])
    const dialog = screen.getByRole("alertdialog", { name: "Delete dead-letter jobs?" })
    await user.click(within(dialog).getByRole("button", { name: "Delete" }))

    expect(purgeDeadLetterJobs).not.toHaveBeenCalled()

    const okResponse: ActionResponse = {
      data: { success: true, affected_count: 1, job_ids: ["dlq-job-1"] },
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      config: { headers: new AxiosHeaders() },
    }
    await act(async () => {
      pendingRetry.resolve(okResponse)
    })
  })

  it("hides pagination controls when total jobs equal the page size", async () => {
    vi.mocked(fetchDeadLetterQueue).mockResolvedValueOnce({
      items: Array.from({ length: ADMIN_DEAD_LETTER_PAGE_SIZE }, (_, index) => makeJob(index)),
      total: ADMIN_DEAD_LETTER_PAGE_SIZE,
    })

    renderFeature()
    await screen.findByRole("table", { name: "Dead-letter queue" })

    expect(screen.queryByRole("button", { name: "Go to previous page" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Go to next page" })).not.toBeInTheDocument()
    expect(screen.queryByText(/Page \d+ of \d+/)).not.toBeInTheDocument()
  })

  it("disables previous on page one, steps back from page three to page two, and clears selection on navigation", async () => {
    const pageOne: Queue = {
      items: Array.from({ length: ADMIN_DEAD_LETTER_PAGE_SIZE }, (_, index) => makeJob(index)),
      total: 45,
    }
    // Offset shift: dlq-job-19 also appears on page two after a new job arrived ahead of it.
    const pageTwo: Queue = {
      items: [
        makeJob(19),
        ...Array.from({ length: ADMIN_DEAD_LETTER_PAGE_SIZE - 1 }, (_, index) =>
          makeJob(20 + index)
        ),
      ],
      total: 45,
    }
    const pageThree: Queue = {
      items: Array.from({ length: 5 }, (_, index) => makeJob(40 + index)),
      total: 45,
    }

    vi.mocked(fetchDeadLetterQueue).mockImplementation(async (params) => {
      if (params?.offset === 40) return pageThree
      if (params?.offset === 20) return pageTwo
      return pageOne
    })

    const { user } = renderFeature()
    await screen.findByText("dlq-record-0")

    const prevButton = screen.getByRole("button", { name: "Go to previous page" })
    const nextButton = screen.getByRole("button", { name: "Go to next page" })
    expect(screen.getByText("Page 1 of 3")).toBeInTheDocument()
    expect(prevButton).toBeDisabled()
    expect(nextButton).toBeEnabled()

    const pageOneOverlap = screen.getByRole("checkbox", { name: "Select job dlq-job-19" })
    await user.click(pageOneOverlap)
    expect(pageOneOverlap).toBeChecked()

    await user.click(nextButton)
    await waitFor(() => expect(screen.getByText("dlq-record-20")).toBeInTheDocument())
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument()
    expect(screen.getByRole("checkbox", { name: "Select job dlq-job-19" })).not.toBeChecked()

    await user.click(nextButton)
    await waitFor(() => expect(screen.getByText("dlq-record-40")).toBeInTheDocument())
    expect(screen.getByText("Page 3 of 3")).toBeInTheDocument()
    expect(nextButton).toBeDisabled()

    await user.click(prevButton)
    await waitFor(() => expect(screen.getByText("dlq-record-20")).toBeInTheDocument())
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument()

    const pageTwoOverlap = screen.getByRole("checkbox", { name: "Select job dlq-job-19" })
    await user.click(pageTwoOverlap)
    expect(pageTwoOverlap).toBeChecked()

    await user.click(prevButton)
    await waitFor(() => expect(screen.getByText("dlq-record-0")).toBeInTheDocument())
    expect(screen.getByText("Page 1 of 3")).toBeInTheDocument()
    expect(prevButton).toBeDisabled()
    expect(screen.getByRole("checkbox", { name: "Select job dlq-job-19" })).not.toBeChecked()
  })

  it("purges only still-existing selected jobs after a partial queue refresh, disables row purge and Next while fetching, and resets topic feedback on user ID edits", async () => {
    const twoJobQueue: Queue = {
      items: [makeJob(1), makeJob(2)],
      total: ADMIN_DEAD_LETTER_PAGE_SIZE + 2,
    }
    const reducedQueue: Queue = {
      items: [makeJob(2)],
      total: 1,
    }
    const refetchWhileIdle = deferred<Queue>()
    const pendingRefetch = deferred<Queue>()
    vi.mocked(fetchDeadLetterQueue)
      .mockResolvedValueOnce(twoJobQueue)
      .mockReturnValueOnce(refetchWhileIdle.promise)
      .mockReturnValueOnce(pendingRefetch.promise)
      .mockResolvedValue(reducedQueue)
    vi.mocked(purgeDeadLetterJobs).mockResolvedValue({
      data: { success: true, affected_count: 1, job_ids: ["dlq-job-2"] },
      status: 200,
      statusText: "OK",
      headers: new AxiosHeaders(),
      config: { headers: new AxiosHeaders() },
    })

    const { user, queryClient } = renderFeature()
    const table = await screen.findByRole("table", { name: "Dead-letter queue" })

    // Trigger a background refetch before opening any dialog: row Purge and Next must disable while fetching.
    act(() => {
      void queryClient.refetchQueries({ queryKey: adminDeadLetterQueueQueryKey })
    })
    await waitFor(() => {
      expect(within(table).getAllByRole("button", { name: "Delete" })[0]).toBeDisabled()
      expect(screen.getByRole("button", { name: "Go to next page" })).toBeDisabled()
    })
    await act(async () => {
      refetchWhileIdle.resolve(twoJobQueue)
    })
    await waitFor(() => {
      expect(within(table).getAllByRole("button", { name: "Delete" })[0]).toBeEnabled()
      expect(screen.getByRole("button", { name: "Go to next page" })).toBeEnabled()
    })

    // Select both jobs and open the bulk purge confirmation dialog.
    await user.click(within(table).getByRole("checkbox", { name: "Select job dlq-job-1" }))
    await user.click(within(table).getByRole("checkbox", { name: "Select job dlq-job-2" }))
    await user.click(
      screen.getByRole("button", { name: enAdmin.notifications.actions.purgeSelected })
    )
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()

    // While confirmation is open, a background queue refresh removes job 1 and keeps job 2.
    act(() => {
      void queryClient.refetchQueries({ queryKey: adminDeadLetterQueueQueryKey })
    })
    await act(async () => {
      pendingRefetch.resolve(reducedQueue)
    })
    await waitFor(() => expect(screen.queryByText("dlq-record-1")).not.toBeInTheDocument())

    // Confirming purge must submit only the still-present job id, not disappeared dlq-job-1.
    const confirmDialog = screen.getByRole("alertdialog")
    await user.click(within(confirmDialog).getByRole("button", { name: "Delete" }))
    await waitFor(() => expect(purgeDeadLetterJobs).toHaveBeenCalledWith(["dlq-job-2"]))

    // Editing the user ID input must clear any prior topic feedback banner (success or error).
    const userIdInput = screen.getByLabelText(enAdmin.notifications.topics.userIdLabel)
    await user.clear(userIdInput)
    await user.click(userIdInput)
    await user.paste(sampleTopics.user_id)
    await user.click(screen.getByRole("button", { name: enAdmin.notifications.topics.load }))
    expect(await screen.findByRole("status")).toHaveTextContent(sampleTopics.email)

    await user.type(userIdInput, "2")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })
})
