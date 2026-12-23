/**
 * What the browser answers on its own, outside the dialog: which translations
 * and data it asks for, and when.
 */
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useLocalSearch } from "@/components/search/useLocalSearch"
import mapEn from "@/i18n/locales/en/map.json"
import messengerEn from "@/i18n/locales/en/messenger.json"
import navigationEn from "@/i18n/locales/en/navigation.json"
import scheduleEn from "@/i18n/locales/en/schedule.json"
import settingsEn from "@/i18n/locales/en/settings.json"
import { useAuthStore } from "@/stores/useAuthStore"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import type { UserState } from "@/types/Auth"

const campusLoaded = vi.fn()

const apiGet = vi.hoisted(() => vi.fn())
vi.mock("@/api/client", () => ({
  default: { get: apiGet },
  fetchAnonymousGroupSchedule: vi.fn(),
  fetchAnonymousScheduleGroups: vi.fn(),
}))

const LESSON = {
  id: "lesson-1",
  weekday: "Monday",
  parity: "odd",
  start_time: "09:00:00",
  end_time: "10:30:00",
  subject: "Linear algebra",
  teacher: "Prof. Euler",
  room: "A-301",
  lesson_type: "lecture",
}

/** The hook with no namespace preloaded: each one arrives only if it is asked for. */
function renderSearch(open: boolean, query: string) {
  const i18n = createLazyI18n(
    {
      map: mapEn,
      messenger: messengerEn,
      navigation: navigationEn,
      schedule: scheduleEn,
      settings: settingsEn,
    },
    { loading: "microtask" }
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderHook((props) => useLocalSearch(props.open, props.query), {
    initialProps: { open, query },
    wrapper: ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    ),
  })
}

const rowsOf = ({ groups }: ReturnType<typeof useLocalSearch>) =>
  Object.fromEntries(groups.map((group) => [group.id, group.items.map((item) => item.title)]))

beforeEach(() => {
  // Each test meets the campus chunk as a browser that has not fetched it yet,
  // in whatever order the tests run.
  vi.resetModules()
  vi.doMock("@/components/search/campusEntries", async (importOriginal) => {
    campusLoaded()
    return await importOriginal()
  })
  apiGet.mockReset()
  apiGet.mockResolvedValue({ data: [LESSON] })
  useAuthStore.setState({
    user: { id: "user-1", role: "student", group_id: "group-1" } as UserState,
    loading: false,
  })
})

describe("useLocalSearch", () => {
  it("asks for the campus data only for an open search of two characters", async () => {
    const view = renderSearch(false, "гук")
    view.rerender({ open: true, query: "г" })
    await act(() => vi.dynamicImportSettled())

    expect(view.result.current.groups).toEqual([])
    expect(campusLoaded).not.toHaveBeenCalled()
    expect(apiGet).not.toHaveBeenCalled()

    view.rerender({ open: true, query: "гук" })

    // The first import of a test is the slow one: wait for it, not for a time.
    await act(() => vi.dynamicImportSettled())
    await waitFor(() => expect(rowsOf(view.result.current).campus).toContain("Main Building (GUK)"))
    expect(campusLoaded).toHaveBeenCalledOnce()
  })

  it("names every row with the translations it loads itself", async () => {
    const view = renderSearch(true, "messages")
    await waitFor(() => expect(rowsOf(view.result.current).sections).toEqual(["Messages"]))

    view.rerender({ open: true, query: "password" })
    await waitFor(() => expect(rowsOf(view.result.current).sections).toContain("Password"))

    view.rerender({ open: true, query: "news" })
    await waitFor(() => expect(rowsOf(view.result.current).sections).toContain("News"))

    view.rerender({ open: true, query: "vykhino" })
    await act(() => vi.dynamicImportSettled())
    await waitFor(() => expect(rowsOf(view.result.current).campus?.[0]).toMatch(/^Vykhino/u))
  })

  it("answers nothing again when the query shrinks or the search closes", async () => {
    const view = renderSearch(true, "al")
    await waitFor(() => expect(rowsOf(view.result.current).schedule).toEqual(["Linear algebra"]))
    // The campus data was asked for too: let it arrive before the query shrinks.
    await waitFor(() => expect(view.result.current.isPending).toBe(false))

    view.rerender({ open: true, query: "a" })
    expect(view.result.current.groups).toEqual([])

    view.rerender({ open: false, query: "al" })
    expect(view.result.current.groups).toEqual([])
  })
})
