/**
 * The campus data is a chunk of its own. A load that failed is asked for again
 * by the next search, and never over and over by the same one.
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import api, { fetchAnonymousGroupSchedule } from "@/api/client"
import { useLocalSearch } from "@/components/search/useLocalSearch"
import mapEn from "@/i18n/locales/en/map.json"
import messengerEn from "@/i18n/locales/en/messenger.json"
import navigationEn from "@/i18n/locales/en/navigation.json"
import scheduleEn from "@/i18n/locales/en/schedule.json"
import settingsEn from "@/i18n/locales/en/settings.json"
import { useAuthStore } from "@/stores/useAuthStore"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import type { UserState } from "@/types/Auth"

const chunk = vi.hoisted(() => ({ reachable: false }))
const logged = vi.hoisted(() => vi.fn())
const apiGet = vi.hoisted(() => vi.fn())

vi.mock("@/api/client", () => ({
  default: { get: apiGet },
  fetchAnonymousGroupSchedule: vi.fn(),
  fetchAnonymousScheduleGroups: vi.fn(),
}))
vi.mock("@/app/logger", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logError: logged,
}))
vi.mock("@/components/search/campusEntries", async (importOriginal) => {
  if (!chunk.reachable) throw new Error("chunk not found")
  return await importOriginal()
})

const settle = () => act(() => vi.dynamicImportSettled())

describe("useLocalSearch: a failed load of the campus data", () => {
  it("is tried again by the next search, once for each, until it arrives", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = renderHook(({ query }) => useLocalSearch(true, query), {
      initialProps: { query: "гук" },
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    })
    const failed = async (attempts: number) => {
      await waitFor(() => expect(view.result.current.isError).toBe(true))
      await settle()
      await settle()
      expect(logged).toHaveBeenCalledTimes(attempts)
      expect(view.result.current.isError).toBe(true)
      expect(view.result.current.isPending).toBe(false)
    }

    // The campus data is still on its way.
    expect(view.result.current.isPending).toBe(true)
    await failed(1)
    view.rerender({ query: "гук" })
    await failed(1)

    view.rerender({ query: "гук-" })
    await waitFor(() => expect(logged).toHaveBeenCalledTimes(2))
    await failed(2)

    act(() => view.result.current.retry())
    await waitFor(() => expect(logged).toHaveBeenCalledTimes(3))
    await failed(3)
    // Retrying the campus data does not ask again for a schedule that did not fail.
    expect(api.get).not.toHaveBeenCalled()
    expect(fetchAnonymousGroupSchedule).not.toHaveBeenCalled()

    chunk.reachable = true
    view.rerender({ query: "гук-101" })
    await waitFor(() =>
      expect(view.result.current.groups.map((group) => group.id)).toContain("campus")
    )
    expect(view.result.current.isError).toBe(false)
    expect(logged).toHaveBeenCalledTimes(3)
  })
})

const LESSON = {
  id: "lesson-1",
  weekday: "monday",
  parity: "odd",
  start_time: "09:00:00",
  end_time: "10:30:00",
  subject: "Linear algebra",
  teacher: "Prof. Euler",
  room: "A-301",
  lesson_type: "lecture",
}

describe("useLocalSearch: account confirmation, offline state, labels, and schedule retry", () => {
  let clients: QueryClient[] = []
  let initialAuth: { user: UserState; loading: boolean }

  function signIn(user: Partial<UserState>, loading = false) {
    act(() => {
      useAuthStore.setState({
        user: { id: "user-1", role: "student", group_id: "group-1", ...user } as UserState,
        loading,
      })
    })
  }

  function renderLocalSearch(
    open: boolean,
    query: string,
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  ) {
    clients.push(client)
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
    const hook = renderHook((props) => useLocalSearch(props.open, props.query), {
      initialProps: { open, query },
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nextProvider i18n={i18n}>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </I18nextProvider>
      ),
    })
    return { ...hook, client }
  }

  const scheduleRows = (current: ReturnType<typeof useLocalSearch>) =>
    current.groups.find((group) => group.id === "schedule")?.items

  const sectionTitles = (current: ReturnType<typeof useLocalSearch>) =>
    current.groups.find((group) => group.id === "sections")?.items.map((item) => item.title) ?? []

  beforeEach(() => {
    initialAuth = {
      user: useAuthStore.getState().user,
      loading: useAuthStore.getState().loading,
    }
    chunk.reachable = true
    logged.mockReset()
    apiGet.mockReset()
    vi.mocked(fetchAnonymousGroupSchedule).mockReset()
    onlineManager.setOnline(true)
  })

  afterEach(() => {
    cleanup()
    clients.forEach((client) => client.clear())
    clients = []
    onlineManager.setOnline(true)
    act(() => {
      useAuthStore.setState(initialAuth)
    })
    vi.useRealTimers()
    logged.mockReset()
    apiGet.mockReset()
    vi.mocked(fetchAnonymousGroupSchedule).mockReset()
  })

  it("hides role-restricted sections and delays teacher and student queries while loading", async () => {
    signIn({ id: "admin-1", role: "admin" }, true)
    const admin = renderLocalSearch(true, "feature flags")
    await waitFor(() => expect(admin.result.current.isPending).toBe(false))
    expect(sectionTitles(admin.result.current)).not.toContain("Feature flags")
    expect(apiGet).not.toHaveBeenCalled()

    act(() => useAuthStore.setState({ loading: false }))
    await waitFor(() => expect(sectionTitles(admin.result.current)).toContain("Feature flags"))
    admin.unmount()

    apiGet.mockResolvedValue({ data: [] })
    signIn({ id: "teacher-1", role: "teacher" }, true)
    const teacher = renderLocalSearch(true, "algebra")
    await waitFor(() => expect(teacher.result.current.isPending).toBe(false))
    expect(apiGet).not.toHaveBeenCalled()
    expect(teacher.result.current.isError).toBe(false)

    act(() => useAuthStore.setState({ loading: false }))
    await waitFor(() =>
      expect(apiGet).toHaveBeenCalledExactlyOnceWith("/schedule/mine", expect.anything())
    )
    teacher.unmount()
    apiGet.mockReset()

    onlineManager.setOnline(false)
    signIn({ id: "student-1", role: "student", group_id: "group-1" }, true)
    const student = renderLocalSearch(true, "algebra")
    await waitFor(() => expect(student.result.current.isPending).toBe(false))
    expect(student.result.current.isPaused).toBe(false)
    expect(apiGet).not.toHaveBeenCalled()

    act(() => useAuthStore.setState({ loading: false }))
    await waitFor(() => expect(student.result.current.isPaused).toBe(true))
  })

  it("does not request a schedule or report pending or paused for a student without group_id", async () => {
    onlineManager.setOnline(false)
    signIn({ id: "student-2", role: "student", group_id: undefined })
    const view = renderLocalSearch(true, "algebra")

    await waitFor(() => expect(view.result.current.isPending).toBe(false))
    expect(view.result.current.isPaused).toBe(false)
    expect(view.result.current.isError).toBe(false)
    expect(scheduleRows(view.result.current)).toBeUndefined()
    expect(apiGet).not.toHaveBeenCalled()
    expect(fetchAnonymousGroupSchedule).not.toHaveBeenCalled()
  })

  it("does not fetch /schedule/mine for a teacher while closed or below two characters", async () => {
    signIn({ id: "teacher-1", role: "teacher" })
    apiGet.mockResolvedValue({ data: [] })
    const view = renderLocalSearch(false, "algebra")
    await act(() => vi.dynamicImportSettled())

    expect(apiGet).not.toHaveBeenCalled()
    expect(view.result.current.groups).toEqual([])

    view.rerender({ open: true, query: "a" })
    await act(() => vi.dynamicImportSettled())

    expect(apiGet).not.toHaveBeenCalled()
    expect(view.result.current.groups).toEqual([])

    view.rerender({ open: true, query: "al" })
    await waitFor(() =>
      expect(apiGet).toHaveBeenCalledExactlyOnceWith("/schedule/mine", expect.anything())
    )
  })

  it("reports isPaused offline only while a student has no cached lessons", async () => {
    onlineManager.setOnline(false)
    signIn({ id: "student-1", role: "student", group_id: "group-1" })

    const uncached = renderLocalSearch(true, "algebra")
    await waitFor(() => expect(uncached.result.current.isPending).toBe(false))
    expect(uncached.result.current.isPaused).toBe(true)
    uncached.unmount()

    const cachedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    cachedClient.setQueryData(["schedule", "group", "group-1"], [LESSON], { updatedAt: 1 })
    const cached = renderLocalSearch(true, "algebra", cachedClient)
    await waitFor(() => expect(cached.result.current.isPending).toBe(false))
    await waitFor(() =>
      expect(scheduleRows(cached.result.current)?.[0]?.title).toBe("Linear algebra")
    )
    expect(cached.result.current.isPaused).toBe(false)
    expect(apiGet).not.toHaveBeenCalled()
  })

  it("reports isPaused offline only while a teacher has no cached lessons", async () => {
    onlineManager.setOnline(false)
    signIn({ id: "teacher-1", role: "teacher" })

    const uncached = renderLocalSearch(true, "algebra")
    await waitFor(() => expect(uncached.result.current.isPending).toBe(false))
    expect(uncached.result.current.isPaused).toBe(true)
    uncached.unmount()

    const cachedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    cachedClient.setQueryData(["schedule", "own-lessons", "teacher-1", "en"], [LESSON], {
      updatedAt: 1,
    })
    const cached = renderLocalSearch(true, "algebra", cachedClient)
    await waitFor(() => expect(cached.result.current.isPending).toBe(false))
    await waitFor(() =>
      expect(scheduleRows(cached.result.current)?.[0]?.title).toBe("Linear algebra")
    )
    expect(cached.result.current.isPaused).toBe(false)
    expect(apiGet).not.toHaveBeenCalled()
  })

  it("forwards lesson_type_display and parity translations to schedule entries", async () => {
    signIn({ id: "student-1", role: "student", group_id: "group-1" })
    apiGet.mockResolvedValue({
      data: [
        {
          id: "l1",
          weekday: "tuesday",
          parity: "even",
          start_time: "10:00:00",
          end_time: "11:30:00",
          subject: "Topology",
          teacher: "Prof. Poincare",
          room: "C-105",
          lesson_type: "colloquium",
          lesson_type_display: "Colloquium",
        },
        {
          id: "l2",
          weekday: "monday",
          parity: "odd",
          start_time: "09:00:00",
          end_time: "10:30:00",
          subject: "Topology seminar",
          teacher: "Prof. Emmy",
          room: "A-201",
          lesson_type: "lecture",
          lesson_type_display: "Custom lecture",
        },
      ],
    })
    const view = renderLocalSearch(true, "topology")

    await waitFor(() =>
      expect(scheduleRows(view.result.current)?.map((item) => item.summary)).toEqual([
        "Monday · 09:00–10:30 · A-201 · Prof. Emmy · Lecture · Odd week",
        "Tuesday · 10:00–11:30 · C-105 · Prof. Poincare · Colloquium · Even week",
      ])
    )
  })

  it("calls own.refetch() when retrying a failed student schedule load", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    signIn({ id: "student-1", role: "student", group_id: "group-1" })
    let broken = true
    apiGet.mockImplementation(() =>
      broken ? Promise.reject(new Error("down")) : Promise.resolve({ data: [LESSON] })
    )
    const view = renderLocalSearch(true, "algebra")
    await act(() => vi.advanceTimersByTimeAsync(5000))

    await waitFor(() => expect(view.result.current.isError).toBe(true))
    const callsBeforeRetry = apiGet.mock.calls.length
    expect(logged).not.toHaveBeenCalled()

    broken = false
    act(() => view.result.current.retry())

    await waitFor(() => expect(scheduleRows(view.result.current)).toHaveLength(1))
    expect(apiGet.mock.calls.length).toBe(callsBeforeRetry + 1)
    expect(view.result.current.isError).toBe(false)
    expect(scheduleRows(view.result.current)?.[0]?.title).toBe("Linear algebra")
  })

  it("stays pending while a student schedule loads and skips refetch on retry after success", async () => {
    signIn({ id: "student-1", role: "student", group_id: "group-1" })
    let resolveSchedule!: (value: { data: (typeof LESSON)[] }) => void
    apiGet.mockImplementationOnce(
      () =>
        new Promise<{ data: (typeof LESSON)[] }>((resolve) => {
          resolveSchedule = resolve
        })
    )
    const view = renderLocalSearch(true, "algebra")
    await settle()
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(1))
    expect(view.result.current.isPending).toBe(true)

    await act(async () => {
      resolveSchedule({ data: [LESSON] })
    })
    await waitFor(() => expect(view.result.current.isPending).toBe(false))
    await waitFor(() => expect(scheduleRows(view.result.current)).toHaveLength(1))

    act(() => view.result.current.retry())
    await settle()
    expect(apiGet).toHaveBeenCalledTimes(1)
  })
})
