import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { NotificationEntry, NotificationsListResult } from "@/api/notifications"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { deferred } from "@/tests/helpers/testHarness"
import type { User } from "@/types/User"

const api = vi.hoisted(() => ({
  checkSchedule: vi.fn(),
  clearNotifications: vi.fn(),
  fetchNotificationsList: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  markNotificationRead: vi.fn(),
}))

vi.mock("@/api/notifications", () => api)
vi.mock("@/app/logger", () => ({ logWarning: vi.fn() }))

import { useNotifications } from "../useNotifications"

const activeClients: QueryClient[] = []

function makeUser(id: string): User {
  return {
    id,
    email: `${id}@campus.example.invalid`,
    is_active: true,
    role: "student",
  }
}

function makeEntry(id: string, title: string): NotificationEntry {
  return {
    id,
    title,
    body: null,
    title_en: null,
    body_en: null,
    type: null,
    url: `/notifications/${id}`,
    created_at: "2026-12-01T10:00:00Z",
    read: false,
    read_at: null,
  }
}

function page(title: string): NotificationsListResult {
  return {
    items: [makeEntry("n1", title)],
    unread_count: 1,
    has_more: false,
    next_cursor: null,
  }
}

function createQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { gcTime: Infinity, retry: false, refetchOnWindowFocus: false },
    },
  })
  activeClients.push(client)
  return client
}

function createWrapper(client: QueryClient, i18n: ReturnType<typeof createLazyI18n>) {
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
  }
}

beforeEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
  vi.clearAllMocks()
  useAuthStore.setState({ user: makeUser("notifications-test-user"), loading: false })
  api.checkSchedule.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
  useAuthStore.setState({ user: null, loading: false })
})

describe("useNotifications — language reload edges", () => {
  it("cancels and invalidates only the notifications list query on language change", async () => {
    const i18n = createLazyI18n({ en: { common: {} }, ru: { common: {} } }, { language: "ru" })
    api.fetchNotificationsList.mockImplementation(async () => page(i18n.language))
    const settledSiblingFetch = vi.fn<() => Promise<string>>().mockResolvedValue("settled-ok")
    const pendingGate = deferred<string>()
    let pendingAborted = false
    const client = createQueryClient()
    const wrapper = createWrapper(client, i18n)

    const { result } = renderHook(
      () => ({
        notifications: useNotifications(),
        settled: useQuery({
          queryKey: ["notifications", "other-settled"],
          queryFn: settledSiblingFetch,
        }),
        pending: useQuery({
          queryKey: ["notifications", "other-pending"],
          queryFn: ({ signal }) => {
            signal.addEventListener("abort", () => {
              pendingAborted = true
            })
            return pendingGate.promise
          },
        }),
      }),
      { wrapper }
    )

    await waitFor(() => expect(result.current.notifications.data[0]?.title).toBe("ru"))
    await waitFor(() => expect(result.current.settled.isSuccess).toBe(true))
    await waitFor(() =>
      expect(client.isFetching({ queryKey: ["notifications", "other-pending"] })).toBe(1)
    )

    await act(async () => {
      await i18n.changeLanguage("en")
    })

    await waitFor(() => expect(result.current.notifications.data[0]?.title).toBe("en"))
    expect(pendingAborted).toBe(false)
    expect(settledSiblingFetch).toHaveBeenCalledTimes(1)
    expect(client.getQueryState(["notifications", "other-settled"])?.isInvalidated).toBe(false)

    await act(async () => {
      pendingGate.resolve("pending-ok")
      await pendingGate.promise
    })
    await waitFor(() => expect(result.current.pending.data).toBe("pending-ok"))
  })
})
