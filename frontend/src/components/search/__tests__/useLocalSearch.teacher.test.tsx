/** A teacher's own lessons: the ones linked to their account, across groups. */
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

const apiGet = vi.hoisted(() => vi.fn())
vi.mock("@/api/client", () => ({
  default: { get: apiGet },
  fetchAnonymousGroupSchedule: vi.fn(),
  fetchAnonymousScheduleGroups: vi.fn(),
  resetEtagCache: vi.fn(),
}))

const TAUGHT = {
  id: "lesson 1",
  group_id: "group 2",
  group_name: "CS-101",
  weekday: "monday",
  parity: "both",
  start_time: "09:00:00",
  end_time: "10:30:00",
  subject: "Linear algebra",
  teacher: "Prof. Euler",
  room: "A-301",
  lesson_type: "lecture",
}

function renderSearch(query = "algebra") {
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
  return renderHook(() => useLocalSearch(true, query), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    ),
  })
}

const scheduleRows = ({ groups }: ReturnType<typeof useLocalSearch>) =>
  groups.find((group) => group.id === "schedule")?.items

beforeEach(() => {
  apiGet.mockReset()
  apiGet.mockResolvedValue({ data: [TAUGHT] })
  useAuthStore.setState({
    user: { id: "teacher-1", role: "teacher" } as UserState,
    loading: false,
  })
})

describe("useLocalSearch for a teacher", () => {
  it("finds the linked lessons and links them through their group", async () => {
    const view = renderSearch()

    await waitFor(() => expect(scheduleRows(view.result.current)).toHaveLength(1))
    const [row] = scheduleRows(view.result.current)!
    expect(row?.url).toBe("/schedule?group=group%202&lesson=lesson%201")
    expect(row?.summary).toContain("CS-101")
    expect(apiGet).toHaveBeenCalledExactlyOnceWith("/schedule/mine", expect.anything())
  })

  it("has no schedule group while no lesson is linked", async () => {
    apiGet.mockResolvedValue({ data: [] })
    const view = renderSearch()

    await waitFor(() => expect(view.result.current.isPending).toBe(false))
    expect(scheduleRows(view.result.current)).toBeUndefined()
    expect(view.result.current.isError).toBe(false)
  })

  it("says that the lessons failed to load and asks again", async () => {
    apiGet.mockRejectedValueOnce(new Error("down"))
    const view = renderSearch()

    await waitFor(() => expect(view.result.current.isError).toBe(true))
    act(() => view.result.current.retry())

    await waitFor(() => expect(scheduleRows(view.result.current)).toHaveLength(1))
    expect(view.result.current.isError).toBe(false)
  })

  it("asks an administrator for no own lessons", async () => {
    useAuthStore.setState({ user: { id: "admin-1", role: "admin" } as UserState })
    const view = renderSearch()

    await waitFor(() => expect(view.result.current.isPending).toBe(false))
    expect(apiGet).not.toHaveBeenCalled()
  })
})
