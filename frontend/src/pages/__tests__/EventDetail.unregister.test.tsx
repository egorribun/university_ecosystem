import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enEvents from "@/i18n/locales/en/events.json"
import ruEvents from "@/i18n/locales/ru/events.json"
import EventDetail from "../EventDetail"

const ENDS_AT_ISO = "2026-08-01T12:00:00.000Z"
const ENDS_AT_MS = new Date(ENDS_AT_ISO).getTime()

const baseEvent = {
  id: "event-1",
  title: "Open lecture",
  description: "A practical event description.",
  image_url: "https://example.test/event.jpg",
  event_type: "lecture",
  participant_count: 8,
  is_registered: true,
  is_active: true,
  starts_at: "2026-08-01T10:00:00.000Z",
  ends_at: ENDS_AT_ISO,
  created_by: "admin-1",
}

const mocks = vi.hoisted(() => ({
  detail: {} as Record<string, unknown>,
  id: "event-1",
  user: { id: "student-1", role: "student" } as { id: string; role: string } | null,
  language: "en",
  navigation: {
    prevId: null as string | null,
    nextId: null as string | null,
    prevTitle: null as string | null,
    nextTitle: null as string | null,
  },
  navigate: vi.fn(),
  historyCanGoBack: vi.fn(() => false),
  historyBack: vi.fn(),
  apiDelete: vi.fn(),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}))

function translateEventsKey(
  language: string,
  key: string,
  options?: Record<string, unknown>
): string {
  if (!key.startsWith("events:")) return key
  const segments = key.slice("events:".length).split(".")
  let current: unknown = language.startsWith("ru") ? ruEvents : enEvents
  for (const segment of segments) {
    if (typeof current !== "object" || current === null || !(segment in current)) {
      return key
    }
    current = (current as Record<string, unknown>)[segment]
  }
  if (typeof current !== "string") return key
  if (!options) return current
  return current.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = options[name]
    return value === undefined || value === null ? match : String(value)
  })
}

const translate = (key: string, options?: Record<string, unknown>) =>
  translateEventsKey(mocks.language, key, options)

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ id: mocks.id }),
  useNavigate: () => mocks.navigate,
  useRouter: () => ({
    history: {
      canGoBack: mocks.historyCanGoBack,
      back: mocks.historyBack,
    },
  }),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: translate,
    i18n: { language: mocks.language },
  }),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user }),
}))

vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "UTC",
}))

vi.mock("@/api/hooks/events", () => ({
  useEventDetailQuery: () => mocks.detail,
  useEventNavigation: () => mocks.navigation,
}))

vi.mock("@/api/client", () => ({
  default: {
    delete: mocks.apiDelete,
    get: mocks.apiGet,
    post: mocks.apiPost,
  },
}))

vi.mock("@/components/ui/SEO", () => ({
  SEO: () => null,
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}))

vi.mock("@/components/events/EventDetailSkeleton", () => ({
  EventDetailSkeleton: () => <div data-testid="event-detail-skeleton" />,
}))

vi.mock("@/components/events/EventDetailHero", () => ({
  EventDetailHero: () => null,
}))

vi.mock("@/components/events/EventDetailBody", () => ({
  EventDetailBody: () => <div data-testid="event-detail-body" />,
}))

vi.mock("@/components/events/EventDetailNavigation", () => ({
  EventDetailNavigation: () => null,
}))

vi.mock("@/components/events/RelatedEvents", () => ({
  RelatedEvents: () => null,
}))

vi.mock("@/components/events/EventDetailEditDialog", () => ({
  EventDetailEditDialog: () => null,
}))

vi.mock("@/components/events/EventTicketDialog", () => ({
  EventTicketDialog: () => null,
}))

function createConflictError(detail: string) {
  return new AxiosError(
    "Request failed with status code 409",
    "ERR_BAD_REQUEST",
    undefined,
    undefined,
    {
      status: 409,
      statusText: "Conflict",
      headers: new AxiosHeaders(),
      config: { headers: new AxiosHeaders() },
      data: { detail },
    }
  )
}

async function flushMicrotasks(turns = 8) {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve()
  }
}

function renderEventDetail() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <EventDetail />
    </QueryClientProvider>
  )
}

function expectSnackbarMessage(message: string) {
  const matches = screen.queryAllByText(message)
  const visibleToast = matches.find((element) => !element.classList.contains("sr-only"))
  expect(visibleToast).toBeInTheDocument()
}

describe("EventDetail unregister window and refusal handling", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    vi.setSystemTime(ENDS_AT_MS - 10_000)
    localStorage.clear()
    mocks.id = "event-1"
    mocks.user = { id: "student-1", role: "student" }
    mocks.language = "en"
    mocks.detail = { data: { ...baseEvent }, isLoading: false, isPending: false, error: null }
    mocks.navigation = { prevId: null, nextId: null, prevTitle: null, nextTitle: null }
    mocks.navigate.mockReset()
    mocks.historyCanGoBack.mockReset().mockReturnValue(false)
    mocks.historyBack.mockReset()
    mocks.apiDelete.mockReset()
    mocks.apiGet.mockReset()
    mocks.apiPost.mockReset()
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each([
    ["en", enEvents.card.actions.unregister],
    ["ru", ruEvents.card.actions.unregister],
  ])("shows the unregister button 1 ms before ends_at (%s)", (language, label) => {
    mocks.language = language
    vi.setSystemTime(ENDS_AT_MS - 1)

    renderEventDetail()

    expect(screen.getByRole("button", { name: label })).toBeInTheDocument()
  })

  it("hides the unregister button at the exact ends_at instant", () => {
    vi.setSystemTime(ENDS_AT_MS)

    renderEventDetail()

    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.unregister })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.register })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: enEvents.ticket.open })).not.toBeInTheDocument()
  })

  it("hides the unregister button immediately when the clock reaches ends_at while open", () => {
    vi.setSystemTime(ENDS_AT_MS - 1)

    renderEventDetail()
    expect(
      screen.getByRole("button", { name: enEvents.card.actions.unregister })
    ).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(1)
    })

    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.unregister })
    ).not.toBeInTheDocument()
  })

  it("lets a registered student unregister from an inactive event before ends_at", async () => {
    mocks.detail = {
      data: { ...baseEvent, is_active: false, is_registered: true, participant_count: 8 },
      isLoading: false,
      isPending: false,
      error: null,
    }
    mocks.apiDelete.mockResolvedValueOnce({ data: {} })

    renderEventDetail()

    const unregisterButton = screen.getByRole("button", { name: enEvents.card.actions.unregister })
    expect(unregisterButton).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.register })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: enEvents.ticket.open })).not.toBeInTheDocument()

    await act(async () => {
      fireEvent.click(unregisterButton)
      await flushMicrotasks()
    })

    expect(mocks.apiDelete).toHaveBeenCalledTimes(1)
    expect(mocks.apiDelete).toHaveBeenCalledWith("/events/attendance", {
      data: { event_id: "event-1" },
    })
    expect(mocks.apiGet).not.toHaveBeenCalled()
    expectSnackbarMessage(enEvents.card.messages.unregisterSuccess)
    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.unregister })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.register })
    ).not.toBeInTheDocument()
    expect(
      screen.getByText(translateEventsKey("en", "events:card.participants", { count: 7 }))
    ).toBeInTheDocument()
  })

  it("hides the register button from an unregistered student on an inactive event before ends_at", () => {
    mocks.detail = {
      data: { ...baseEvent, is_active: false, is_registered: false },
      isLoading: false,
      isPending: false,
      error: null,
    }

    renderEventDetail()

    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.register })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.unregister })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: enEvents.ticket.open })).not.toBeInTheDocument()
  })

  it("hides the unregister button on an inactive event at or after ends_at", () => {
    vi.setSystemTime(ENDS_AT_MS)
    mocks.detail = {
      data: { ...baseEvent, is_active: false, is_registered: true },
      isLoading: false,
      isPending: false,
      error: null,
    }

    renderEventDetail()

    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.unregister })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enEvents.card.actions.register })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: enEvents.ticket.open })).not.toBeInTheDocument()
  })

  it.each([
    [
      "en",
      enEvents.card.actions.unregister,
      enEvents.card.statuses.registered,
      "Cannot cancel registration after the event has ended",
      translateEventsKey("en", "events:card.participants", { count: 8 }),
    ],
    [
      "ru",
      ruEvents.card.actions.unregister,
      ruEvents.card.statuses.registered,
      "Отменить регистрацию на завершившееся событие нельзя",
      translateEventsKey("ru", "events:card.participants", { count: 8 }),
    ],
  ])(
    "shows the server 409 detail, reverts state, avoids retries, and hides the button at ends_at (%s)",
    async (language, buttonLabel, registeredStatus, detail, participantsLabel) => {
      mocks.language = language
      vi.setSystemTime(ENDS_AT_MS - 5_000)
      mocks.apiDelete.mockRejectedValueOnce(createConflictError(detail))

      renderEventDetail()

      const unregisterButton = screen.getByRole("button", { name: buttonLabel })
      expect(unregisterButton).toBeInTheDocument()

      await act(async () => {
        fireEvent.click(unregisterButton)
        await flushMicrotasks()
      })

      expectSnackbarMessage(detail)
      expect(screen.getByText(participantsLabel)).toBeInTheDocument()
      expect(screen.getByText(registeredStatus)).toBeInTheDocument()
      expect(screen.getByRole("button", { name: buttonLabel })).toBeInTheDocument()
      expect(mocks.apiDelete).toHaveBeenCalledTimes(1)
      expect(mocks.apiDelete).toHaveBeenCalledWith("/events/attendance", {
        data: { event_id: "event-1" },
      })
      expect(mocks.apiGet).not.toHaveBeenCalled()

      act(() => {
        vi.advanceTimersByTime(5_000)
      })

      expect(screen.queryByRole("button", { name: buttonLabel })).not.toBeInTheDocument()
    }
  )

  it("falls back to the localized unregister failure message when server 409 detail is blank", async () => {
    mocks.apiDelete.mockRejectedValueOnce(createConflictError("   "))

    renderEventDetail()

    const unregisterButton = screen.getByRole("button", { name: enEvents.card.actions.unregister })

    await act(async () => {
      fireEvent.click(unregisterButton)
      await flushMicrotasks()
    })

    expectSnackbarMessage(enEvents.card.messages.unregisterFailure)
    expect(
      screen.getByText(translateEventsKey("en", "events:card.participants", { count: 8 }))
    ).toBeInTheDocument()
    expect(screen.getByText(enEvents.card.statuses.registered)).toBeInTheDocument()
    expect(mocks.apiDelete).toHaveBeenCalledTimes(1)
    expect(mocks.apiGet).not.toHaveBeenCalled()
  })

  it.each([
    ["en", "teacher", enEvents],
    ["en", "admin", enEvents],
    ["ru", "teacher", ruEvents],
    ["ru", "admin", ruEvents],
  ] as const)(
    "lets registered staff (%s, %s) see ticket and unregister, then hides all three actions after unregistering",
    async (language, role, messages) => {
      mocks.language = language
      mocks.user = { id: `${role}-1`, role }
      mocks.apiDelete.mockResolvedValueOnce({ data: {} })

      renderEventDetail()

      expect(screen.getByRole("button", { name: messages.ticket.open })).toBeInTheDocument()
      const unregisterButton = screen.getByRole("button", {
        name: messages.card.actions.unregister,
      })
      expect(unregisterButton).toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: messages.card.actions.register })
      ).not.toBeInTheDocument()

      await act(async () => {
        fireEvent.click(unregisterButton)
        await flushMicrotasks()
      })

      expect(mocks.apiDelete).toHaveBeenCalledTimes(1)
      expect(mocks.apiDelete).toHaveBeenCalledWith("/events/attendance", {
        data: { event_id: "event-1" },
      })
      expect(mocks.apiGet).not.toHaveBeenCalled()
      expectSnackbarMessage(messages.card.messages.unregisterSuccess)
      expect(screen.queryByRole("button", { name: messages.ticket.open })).not.toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: messages.card.actions.unregister })
      ).not.toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: messages.card.actions.register })
      ).not.toBeInTheDocument()
      expect(
        screen.getByText(translateEventsKey(language, "events:card.participants", { count: 7 }))
      ).toBeInTheDocument()
    }
  )
})
