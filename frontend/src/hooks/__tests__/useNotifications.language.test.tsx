import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  checkSchedule: vi.fn(),
  clearNotifications: vi.fn(),
  fetchNotificationsList: vi.fn(),
  markAllNotificationsRead: vi.fn(),
  markNotificationRead: vi.fn(),
}))

vi.mock("@/api/notifications", () => api)
vi.mock("@/app/logger", () => ({ logWarning: vi.fn() }))

import { useAuthStore } from "@/stores/useAuthStore"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import type { UserState } from "@/types/Auth"
import { useNotifications } from "../useNotifications"

// The server words the list in the language of the request, as `lang` says here.
const page = (title: string) => ({
  items: [{ id: "n1", title, created_at: "2026-12-01T10:00:00Z", read: false }],
  unread_count: 1,
  has_more: false,
  next_cursor: null,
})

beforeEach(() => {
  vi.clearAllMocks()
  useAuthStore.setState({ user: { id: "notifications-test-user" } as UserState, loading: false })
  api.checkSchedule.mockResolvedValue(undefined)
})

describe("useNotifications and the language", () => {
  it("reloads the list once, for every bell, when the language is switched", async () => {
    const i18n = createLazyI18n({ en: { common: {} }, ru: { common: {} } }, { language: "ru" })
    api.fetchNotificationsList.mockImplementation(async () =>
      page(i18n.language === "ru" ? "Новое занятие" : "New class")
    )
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
    const bells = renderHook(() => [useNotifications(), useNotifications()], { wrapper })
    await waitFor(() => expect(bells.result.current[0]!.data[0]?.title).toBe("Новое занятие"))
    expect(api.fetchNotificationsList).toHaveBeenCalledOnce()

    await act(async () => {
      await i18n.changeLanguage("en")
    })

    await waitFor(() => expect(bells.result.current[1]!.data[0]?.title).toBe("New class"))
    expect(api.fetchNotificationsList).toHaveBeenCalledTimes(2)
    bells.unmount()
    client.clear()
  })

  it("drops a first load that is still on its way in the old language", async () => {
    const i18n = createLazyI18n({ en: { common: {} }, ru: { common: {} } }, { language: "ru" })
    let answerRussian = () => {}
    api.fetchNotificationsList.mockImplementationOnce(
      () => new Promise((resolve) => (answerRussian = () => resolve(page("Новое занятие"))))
    )
    api.fetchNotificationsList.mockResolvedValue(page("New class"))
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
    const bell = renderHook(() => useNotifications(), { wrapper })
    await waitFor(() => expect(api.fetchNotificationsList).toHaveBeenCalledOnce())

    await act(async () => {
      await i18n.changeLanguage("en")
    })
    await act(async () => answerRussian())

    await waitFor(() => expect(bell.result.current.data[0]?.title).toBe("New class"))
    bell.unmount()
    client.clear()
  })

  it("reloads a list cached in another language by a bell that is gone", async () => {
    const i18n = createLazyI18n({ en: { common: {} }, ru: { common: {} } }, { language: "ru" })
    api.fetchNotificationsList.mockImplementation(async () => page(i18n.language))
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
    const first = renderHook(() => useNotifications(), { wrapper })
    await waitFor(() => expect(first.result.current.data[0]?.title).toBe("ru"))
    first.unmount()

    await act(async () => {
      await i18n.changeLanguage("en")
    })
    const second = renderHook(() => useNotifications(), { wrapper })

    await waitFor(() => expect(second.result.current.data[0]?.title).toBe("en"))
    second.unmount()
    client.clear()
  })
})
