import { Suspense, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { createInstance, type i18n as I18nInstance } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/helpers/lazyI18n"

import EventDetail from "../EventDetail"
import { createI18nInstance } from "@/i18n/config"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import enNavigation from "@/i18n/locales/en/navigation.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import ruEvents from "@/i18n/locales/ru/events.json"
import ruNavigation from "@/i18n/locales/ru/navigation.json"
import type { Event } from "@/types/Event"
import { eventRegistrationKey } from "@/utils/accountLocalData"

const baseEvent: Event = {
  id: "event-1",
  title: "Open lecture",
  description: "A practical event description.",
  image_url: "https://example.test/event.jpg",
  event_type: "lecture",
  event_type_en: undefined,
  participant_count: 8,
  is_registered: false,
  is_active: true,
  starts_at: "2026-08-01T10:00:00.000Z",
  ends_at: "2026-08-01T12:30:00.000Z",
  created_by: "admin-1",
  created_at: "2026-07-01T10:00:00.000Z",
}

const mocks = vi.hoisted(() => ({
  id: "event-1",
  user: { id: "admin-1", role: "admin" } as { id: string; role: string } | null,
  detail: {
    data: undefined as Partial<Event> | undefined,
    isLoading: false,
    isPending: false,
    error: null as unknown,
  },
  detailQueryCalls: [] as Array<[string | undefined, string]>,
  navigate: vi.fn(),
  historyCanGoBack: vi.fn(() => false),
  historyBack: vi.fn(),
  apiDelete: vi.fn(),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  logError: vi.fn(),
  setEventsHeroId: vi.fn(),
}))

vi.mock("@tanstack/react-router", () => ({
  useParams: () => ({ id: mocks.id }),
  useNavigate: () => mocks.navigate,
  useRouter: () => ({
    history: {
      canGoBack: mocks.historyCanGoBack,
      back: mocks.historyBack,
    },
  }),
  Link: ({ children, to }: { children: ReactNode; to?: string }) => <a href={to}>{children}</a>,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user }),
}))

vi.mock("@/api/hooks/events", () => ({
  useEventDetailQuery: (id: string | undefined, language: string) => {
    mocks.detailQueryCalls.push([id, language])
    return mocks.detail
  },
  useEventNavigation: () => ({
    prevId: null,
    nextId: null,
    prevTitle: null,
    nextTitle: null,
  }),
}))

vi.mock("@/api/client", () => ({
  default: {
    delete: mocks.apiDelete,
    get: mocks.apiGet,
    post: mocks.apiPost,
  },
}))

vi.mock("@/app/logger", () => ({
  logError: mocks.logError,
}))

vi.mock("@/utils/eventsTransition", () => ({
  setEventsHeroId: mocks.setEventsHeroId,
}))

vi.mock("@/components/events/EventDetailBody", () => ({
  EventDetailBody: ({ onRefresh }: { onRefresh: () => void }) => (
    <div>
      <button type="button" onClick={() => void onRefresh()}>
        Refresh details
      </button>
    </div>
  ),
}))

vi.mock("@/components/events/RelatedEvents", () => ({
  RelatedEvents: ({ items }: { items: Event[] }) => (
    <section aria-label="Related events list">
      <ul>
        {items.map((item) => (
          <li key={item.id}>{item.title}</li>
        ))}
      </ul>
    </section>
  ),
}))

vi.mock("@/components/events/EventDetailNavigation", () => ({
  EventDetailNavigation: () => null,
}))

vi.mock("@/components/events/EventDetailSkeleton", () => ({
  EventDetailSkeleton: () => <div role="status" aria-label="Loading event" />,
}))

vi.mock("@/components/events/EventDetailEditDialog", async () => {
  const { useState } = await import("react")
  return {
    EventDetailEditDialog: ({ open, event }: { open: boolean; event: Event }) => {
      const [draftTitle, setDraftTitle] = useState(event.title ?? "")
      const [wasOpen, setWasOpen] = useState(open)
      if (open !== wasOpen) {
        setWasOpen(open)
        setDraftTitle(event.title ?? "")
      }
      return open ? (
        <div role="dialog" aria-label="Edit event dialog">
          <label>
            Title
            <input
              value={draftTitle}
              onChange={(changeEvent) => setDraftTitle(changeEvent.target.value)}
            />
          </label>
        </div>
      ) : null
    },
  }
})

vi.mock("@/components/events/EventTicketDialog", () => ({
  EventTicketDialog: ({
    open,
    eventTitle,
  }: {
    open: boolean
    onClose: () => void
    eventId: string
    eventTitle: string
  }) => (open ? <div role="dialog" aria-label={`Event ticket ${eventTitle}`} /> : null),
}))

function renderEventDetail(
  options: { i18nInstance?: I18nInstance; queryClient?: QueryClient } = {}
) {
  const i18nInstance = options.i18nInstance ?? createI18nInstance("en")
  const queryClient = options.queryClient ?? createTestQueryClient()
  const wrap = (client: QueryClient, i18nArg: I18nInstance) => (
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18nArg}>
        <CampusTimezoneProvider timeZone="UTC">
          <LazyMotion features={domAnimation}>
            <Suspense fallback={null}>
              <EventDetail />
            </Suspense>
          </LazyMotion>
        </CampusTimezoneProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
  const view = render(wrap(queryClient, i18nInstance))
  return {
    ...view,
    i18nInstance,
    queryClient,
    rerenderWith: (nextClient = queryClient, nextI18n = i18nInstance) =>
      view.rerender(wrap(nextClient, nextI18n)),
  }
}

describe("EventDetail edge cases", () => {
  beforeEach(() => {
    localStorage.clear()
    mocks.id = "event-1"
    mocks.user = { id: "admin-1", role: "admin" }
    mocks.detail = { data: { ...baseEvent }, isLoading: false, isPending: false, error: null }
    mocks.detailQueryCalls = []
    mocks.navigate.mockReset()
    mocks.historyCanGoBack.mockReset().mockReturnValue(false)
    mocks.historyBack.mockReset()
    mocks.apiDelete.mockReset().mockResolvedValue(undefined)
    mocks.apiGet.mockReset().mockResolvedValue({ data: baseEvent })
    mocks.apiPost.mockReset().mockResolvedValue({ data: {} })
    mocks.logError.mockReset()
    mocks.setEventsHeroId.mockReset()
  })

  afterEach(() => {
    localStorage.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("loads both events and common translation namespaces on demand without requesting unknown namespaces", async () => {
    const failedNamespaces: string[] = []
    const instance = createLazyI18n(
      {
        events: enEvents,
        common: enCommon,
        navigation: enNavigation,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )
    const notFoundError = Object.assign(new Error("not found"), {
      isAxiosError: true,
      response: { status: 404 },
    })
    mocks.detail = { data: undefined, isLoading: false, isPending: false, error: notFoundError }

    renderEventDetail({ i18nInstance: instance })

    expect(await screen.findByRole("button", { name: enCommon.buttons.back })).toBeInTheDocument()
    expect(screen.getByText(enEvents.detail.messages.notFound)).toBeInTheDocument()
    await waitFor(() => {
      expect(document.title).toBe(`${enEvents.pageTitle} | GUU Ecosystem`)
    })
    expect(failedNamespaces).toEqual([])
  })

  it("defaults to Russian when the active i18n language is undefined", () => {
    const instance = createInstance()
    void instance
      .use({
        type: "logger",
        log: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      })
      .use(initReactI18next)
      .init({
        fallbackLng: false,
        defaultNS: "common",
        ns: ["common", "events", "navigation"],
        resources: {
          ru: { common: ruCommon, events: ruEvents, navigation: ruNavigation },
        },
        initAsync: false,
        react: { useSuspense: false },
        interpolation: { escapeValue: false },
      })
    expect(instance.language).toBeUndefined()

    renderEventDetail({ i18nInstance: instance })

    expect(mocks.detailQueryCalls[0]).toEqual(["event-1", "ru"])
    expect(screen.getByRole("heading", { level: 1, name: "Open lecture" })).toBeInTheDocument()
  })

  it("infers related-event category from event_type even when event_type_en is omitted", () => {
    const queryClient = createTestQueryClient()
    queryClient.setQueryData(["events", "list", "en"], {
      pages: [
        {
          items: [
            { ...baseEvent, id: "lec-1", title: "Lecture Alpha", event_type: "lecture" },
            { ...baseEvent, id: "lec-2", title: "Lecture Beta", event_type: "lecture" },
            { ...baseEvent, id: "lec-3", title: "Lecture Gamma", event_type: "lecture" },
            { ...baseEvent, id: "oth-1", title: "Misc Alpha", event_type: "mystery" },
            { ...baseEvent, id: "oth-2", title: "Misc Beta", event_type: "mystery" },
            { ...baseEvent, id: "oth-3", title: "Misc Gamma", event_type: "mystery" },
          ],
        },
      ],
    })
    mocks.detail = {
      data: { ...baseEvent, event_type: "lecture", event_type_en: undefined },
      isLoading: false,
      isPending: false,
      error: null,
    }

    renderEventDetail({ queryClient })

    const relatedSection = screen.getByRole("region", { name: "Related events list" })
    expect(within(relatedSection).getByText("Lecture Alpha")).toBeInTheDocument()
    expect(within(relatedSection).getByText("Lecture Beta")).toBeInTheDocument()
    expect(within(relatedSection).getByText("Lecture Gamma")).toBeInTheDocument()
    expect(within(relatedSection).queryByText("Misc Alpha")).not.toBeInTheDocument()
  })

  it("passes the signed-in user and initial participant count into event registration", () => {
    mocks.user = { id: "student-42", role: "student" }
    localStorage.setItem(eventRegistrationKey("event-1", "student-42"), "1")
    mocks.detail = {
      data: {
        ...baseEvent,
        participant_count: 8,
        is_registered: undefined,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    renderEventDetail()

    expect(screen.getByText("Participants: 8")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Cancel registration" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "My ticket" })).toBeInTheDocument()
  })

  it("closes registration at the exact end timestamp and keeps it open before then", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-01T10:00:00.000Z"))
    mocks.user = { id: "student-1", role: "student" }
    mocks.detail = {
      data: {
        ...baseEvent,
        is_active: true,
        is_registered: false,
        ends_at: "2026-08-01T10:00:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    const { rerenderWith } = renderEventDetail()

    expect(screen.queryByRole("button", { name: "Register" })).not.toBeInTheDocument()
    expect(screen.getByText("Event ended")).toBeInTheDocument()

    mocks.detail = {
      data: {
        ...baseEvent,
        is_active: true,
        is_registered: false,
        ends_at: "2026-08-01T10:01:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }
    rerenderWith()

    expect(screen.getByRole("button", { name: "Register" })).toBeInTheDocument()
  })

  it("keeps edit, delete, and ticket dialogs closed initially and enables delete controls before submission", async () => {
    renderEventDetail()

    expect(screen.queryByRole("dialog", { name: "Edit event dialog" })).not.toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Delete" }))

    const dialog = screen.getByRole("alertdialog", { name: enEvents.card.dialogs.delete.title })
    expect(dialog).toHaveAccessibleDescription(enEvents.card.dialogs.delete.description)
    const confirmButton = within(dialog).getByRole("button", { name: "Delete" })
    const cancelButton = within(dialog).getByRole("button", { name: "Cancel" })
    expect(confirmButton).toBeEnabled()
    expect(confirmButton).toHaveAttribute("aria-busy", "false")
    expect(cancelButton).toBeEnabled()
  })

  it("keeps the lazy attendee ticket dialog closed until the student explicitly opens it", async () => {
    // Preload the lazy module so any unintended initial open state mounts immediately.
    await import("@/components/events/EventTicketDialog")
    mocks.user = { id: "student-1", role: "student" }
    mocks.detail = {
      data: {
        ...baseEvent,
        is_registered: true,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })

    renderEventDetail()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Share" }))
    })
    expect(screen.getAllByText(enEvents.detail.messages.linkCopied).length).toBeGreaterThan(0)
    expect(
      screen.queryByRole("dialog", { name: "Event ticket Open lecture" })
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "My ticket" }))
    expect(
      await screen.findByRole("dialog", { name: "Event ticket Open lecture" })
    ).toBeInTheDocument()
  })

  it("hides new registration for teachers while keeping ticket and unregister actions for registered teachers", async () => {
    mocks.user = { id: "teacher-1", role: "teacher" }
    mocks.detail = {
      data: {
        ...baseEvent,
        created_by: "teacher-2",
        is_active: true,
        is_registered: false,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    const { rerenderWith } = renderEventDetail()

    expect(screen.queryByRole("button", { name: "Register" })).not.toBeInTheDocument()

    mocks.detail = {
      data: {
        ...baseEvent,
        created_by: "teacher-2",
        is_active: true,
        is_registered: true,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }
    rerenderWith()

    expect(screen.queryByRole("button", { name: "Register" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Cancel registration" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "My ticket" }))
    expect(
      await screen.findByRole("dialog", { name: "Event ticket Open lecture" })
    ).toBeInTheDocument()
  })

  it("invalidates the latest QueryClient when the provider client changes", async () => {
    const firstClient = createTestQueryClient()
    const secondClient = createTestQueryClient()
    const firstSpy = vi.spyOn(firstClient, "invalidateQueries")
    const secondSpy = vi.spyOn(secondClient, "invalidateQueries")

    const { rerenderWith } = renderEventDetail({ queryClient: firstClient })
    rerenderWith(secondClient)

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh details" }))
    })

    expect(firstSpy).not.toHaveBeenCalled()
    expect(secondSpy).toHaveBeenCalledWith({ queryKey: ["events", "detail", "event-1"] })
  })

  it.each([
    ["CSS global is undefined", undefined],
    ["CSS.supports is unavailable", {}],
  ])("renders event details without throwing when %s", (_label, cssStub) => {
    vi.stubGlobal("CSS", cssStub)

    renderEventDetail()

    expect(screen.getByRole("heading", { level: 1, name: baseEvent.title })).toBeInTheDocument()
  })

  it("reports share failure when clipboard rejects with DOMException AbortError or native share rejects with a plain Error named AbortError", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
    vi.stubGlobal("navigator", { clipboard: { writeText } })

    const { unmount } = renderEventDetail()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Share" }))
    })
    expect(screen.getAllByText(enEvents.detail.messages.shareFailed).length).toBeGreaterThan(0)
    unmount()

    const plainAbortError = new Error("aborted")
    plainAbortError.name = "AbortError"
    const share = vi.fn().mockRejectedValueOnce(plainAbortError)
    vi.stubGlobal("navigator", { share })

    renderEventDetail()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Share" }))
    })
    expect(screen.getAllByText(enEvents.detail.messages.shareFailed).length).toBeGreaterThan(0)
  })

  it("uses the updated event title in native share actions after mount", async () => {
    const share = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { share })
    mocks.detail = { data: undefined, isLoading: true, isPending: true, error: null }

    const { rerenderWith } = renderEventDetail()

    mocks.detail = {
      data: { ...baseEvent, title: "Updated lecture title" },
      isLoading: false,
      isPending: false,
      error: null,
    }
    rerenderWith()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Share" }))
    })
    expect(share).toHaveBeenCalledWith({
      title: "Updated lecture title",
      url: window.location.href,
    })
  })

  it("uses the active language in clipboard share feedback after switching locale", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    const i18nInstance = createI18nInstance("en")

    renderEventDetail({ i18nInstance })

    await act(async () => {
      await i18nInstance.changeLanguage("ru")
    })

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: ruEvents.detail.actions.share }))
    })
    expect(screen.getAllByText(ruEvents.detail.messages.linkCopied).length).toBeGreaterThan(0)
  })

  it("marks delete confirmation controls busy while in flight, logs failure with prefix, and re-enables controls for retry", async () => {
    let rejectDelete!: (reason: Error) => void
    mocks.apiDelete.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDelete = reject
        })
    )

    renderEventDetail()

    fireEvent.click(screen.getByRole("button", { name: "Delete" }))
    const dialog = screen.getByRole("alertdialog", { name: enEvents.card.dialogs.delete.title })
    const confirmButton = within(dialog).getByRole("button", { name: "Delete" })
    const cancelButton = within(dialog).getByRole("button", { name: "Cancel" })

    fireEvent.click(confirmButton)

    expect(confirmButton).toBeDisabled()
    expect(confirmButton).toHaveAttribute("aria-busy", "true")
    expect(cancelButton).toBeDisabled()

    const deleteError = new Error("backend unavailable")
    await act(async () => {
      rejectDelete(deleteError)
    })

    expect(mocks.logError).toHaveBeenCalledWith("[EventDetail] Delete failed:", deleteError)
    expect(screen.getAllByText(enEvents.card.messages.deleteFailure).length).toBeGreaterThan(0)
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole("button", { name: "Delete" }))
    const retryDialog = screen.getByRole("alertdialog", {
      name: enEvents.card.dialogs.delete.title,
    })
    const retryConfirm = within(retryDialog).getByRole("button", { name: "Delete" })
    const retryCancel = within(retryDialog).getByRole("button", { name: "Cancel" })
    expect(retryConfirm).toBeEnabled()
    expect(retryConfirm).toHaveAttribute("aria-busy", "false")
    expect(retryCancel).toBeEnabled()
  })

  it("uses the updated language for delete failure feedback after switching locale", async () => {
    mocks.apiDelete.mockRejectedValueOnce(new Error("delete failed"))
    const i18nInstance = createI18nInstance("en")

    renderEventDetail({ i18nInstance })

    await act(async () => {
      await i18nInstance.changeLanguage("ru")
    })

    fireEvent.click(screen.getByRole("button", { name: ruCommon.buttons.delete }))
    const dialog = screen.getByRole("alertdialog", { name: ruEvents.card.dialogs.delete.title })
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: ruCommon.buttons.delete }))
    })

    expect(screen.getAllByText(ruEvents.card.messages.deleteFailure).length).toBeGreaterThan(0)
  })

  it("renders empty heading and fallback SEO metadata when title and description are omitted", () => {
    mocks.detail = {
      data: {
        ...baseEvent,
        title: undefined,
        description: undefined,
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    renderEventDetail()

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("")
    expect(document.title).toBe("| GUU Ecosystem")
    expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
      "content",
      enNavigation.brandDescription
    )
  })

  it("trims leading whitespace before truncating the SEO description to 160 characters and collapses whitespace runs", () => {
    const expectedTruncated = `${"a".repeat(159)}Z`
    mocks.detail = {
      data: {
        ...baseEvent,
        description: `   ${expectedTruncated}${"b".repeat(20)}`,
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    const { rerenderWith } = renderEventDetail()

    const descriptionMeta = document.head.querySelector('meta[name="description"]')
    expect(descriptionMeta).toHaveAttribute("content", expectedTruncated)
    expect(descriptionMeta?.getAttribute("content")).toHaveLength(160)

    mocks.detail = {
      data: {
        ...baseEvent,
        description: "Alpha   \n\t  Beta",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }
    rerenderWith()

    expect(document.head.querySelector('meta[name="description"]')).toHaveAttribute(
      "content",
      "Alpha Beta"
    )
  })

  it("renders formatted start and end timestamps and toggles the hero image based on image_url", () => {
    mocks.detail = {
      data: {
        ...baseEvent,
        starts_at: "2026-08-01T10:00:00.000Z",
        ends_at: "2026-08-01T12:30:00.000Z",
        image_url: "https://example.test/hero.jpg",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    const { container, rerenderWith } = renderEventDetail()

    const timeEl = container.querySelector("time")
    expect(timeEl).not.toBeNull()
    expect(timeEl).toHaveAttribute("datetime", "2026-08-01T10:00:00.000Z")
    expect(timeEl?.textContent).toContain("10:00")
    expect(timeEl?.textContent).toContain("—")
    expect(timeEl?.textContent).toContain("12:30")

    expect(screen.getByRole("img", { name: enEvents.alt.image })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enEvents.detail.actions.zoom })).toBeInTheDocument()

    mocks.detail = {
      data: {
        ...baseEvent,
        image_url: null,
      },
      isLoading: false,
      isPending: false,
      error: null,
    }
    rerenderWith()

    expect(screen.queryByRole("img", { name: enEvents.alt.image })).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: enEvents.detail.actions.zoom })
    ).not.toBeInTheDocument()
  })

  it("closes the delete confirmation dialog when switching from manager to student", () => {
    const { rerenderWith } = renderEventDetail()

    fireEvent.click(screen.getByRole("button", { name: "Delete" }))
    expect(
      screen.getByRole("alertdialog", { name: enEvents.card.dialogs.delete.title })
    ).toBeInTheDocument()

    mocks.user = { id: "student-1", role: "student" }
    rerenderWith()

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("closes the edit dialog and discards its draft when switching from one manager to another", () => {
    const { rerenderWith } = renderEventDetail()

    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.edit }))
    const dialog = screen.getByRole("dialog", { name: "Edit event dialog" })
    const titleInput = within(dialog).getByLabelText("Title")
    fireEvent.change(titleInput, { target: { value: "Manager draft title" } })
    expect(titleInput).toHaveValue("Manager draft title")

    mocks.user = { id: "admin-2", role: "admin" }
    rerenderWith()

    expect(screen.queryByRole("dialog", { name: "Edit event dialog" })).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue("Manager draft title")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.edit }))
    const reopenedDialog = screen.getByRole("dialog", { name: "Edit event dialog" })
    expect(within(reopenedDialog).getByLabelText("Title")).toHaveValue(baseEvent.title)
  })

  it("closes the edit dialog and discards its draft when switching from manager to student", () => {
    const { rerenderWith } = renderEventDetail()

    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.edit }))
    const dialog = screen.getByRole("dialog", { name: "Edit event dialog" })
    const titleInput = within(dialog).getByLabelText("Title")
    fireEvent.change(titleInput, { target: { value: "Manager draft title" } })
    expect(titleInput).toHaveValue("Manager draft title")

    mocks.user = { id: "student-1", role: "student" }
    rerenderWith()

    expect(screen.queryByRole("dialog", { name: "Edit event dialog" })).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue("Manager draft title")).not.toBeInTheDocument()

    mocks.user = { id: "admin-1", role: "admin" }
    rerenderWith()

    expect(screen.queryByRole("dialog", { name: "Edit event dialog" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.edit }))
    const reopenedDialog = screen.getByRole("dialog", { name: "Edit event dialog" })
    expect(within(reopenedDialog).getByLabelText("Title")).toHaveValue(baseEvent.title)
  })

  it("closes the ticket dialog when switching to a different account", async () => {
    mocks.user = { id: "student-1", role: "student" }
    mocks.detail = {
      data: {
        ...baseEvent,
        is_registered: true,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    const { rerenderWith } = renderEventDetail()

    fireEvent.click(screen.getByRole("button", { name: "My ticket" }))
    expect(
      await screen.findByRole("dialog", { name: "Event ticket Open lecture" })
    ).toBeInTheDocument()

    mocks.user = { id: "student-2", role: "student" }
    rerenderWith()

    expect(
      screen.queryByRole("dialog", { name: "Event ticket Open lecture" })
    ).not.toBeInTheDocument()
  })

  it("closes the ticket dialog when unregistered and does not reopen after re-registering", async () => {
    mocks.user = { id: "student-1", role: "student" }
    mocks.detail = {
      data: {
        ...baseEvent,
        is_registered: true,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    const { rerenderWith } = renderEventDetail()

    fireEvent.click(screen.getByRole("button", { name: "My ticket" }))
    expect(
      await screen.findByRole("dialog", { name: "Event ticket Open lecture" })
    ).toBeInTheDocument()

    mocks.detail = {
      data: {
        ...baseEvent,
        is_registered: false,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }
    rerenderWith()

    expect(screen.getByRole("button", { name: "Register" })).toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "Event ticket Open lecture" })
    ).not.toBeInTheDocument()

    mocks.detail = {
      data: {
        ...baseEvent,
        is_registered: true,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }
    rerenderWith()

    expect(screen.getByRole("button", { name: "My ticket" })).toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "Event ticket Open lecture" })
    ).not.toBeInTheDocument()
  })

  it("closes the ticket dialog when registration closes and does not reopen if registration reopens", async () => {
    mocks.user = { id: "student-1", role: "student" }
    mocks.detail = {
      data: {
        ...baseEvent,
        is_registered: true,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }

    const { rerenderWith } = renderEventDetail()

    fireEvent.click(screen.getByRole("button", { name: "My ticket" }))
    expect(
      await screen.findByRole("dialog", { name: "Event ticket Open lecture" })
    ).toBeInTheDocument()

    mocks.detail = {
      data: {
        ...baseEvent,
        is_registered: true,
        ends_at: "2020-08-01T10:00:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }
    rerenderWith()

    expect(screen.queryByRole("button", { name: "My ticket" })).not.toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "Event ticket Open lecture" })
    ).not.toBeInTheDocument()

    mocks.detail = {
      data: {
        ...baseEvent,
        is_registered: true,
        ends_at: "2099-08-01T12:30:00.000Z",
      },
      isLoading: false,
      isPending: false,
      error: null,
    }
    rerenderWith()

    expect(screen.getByRole("button", { name: "My ticket" })).toBeInTheDocument()
    expect(
      screen.queryByRole("dialog", { name: "Event ticket Open lecture" })
    ).not.toBeInTheDocument()
  })
})
