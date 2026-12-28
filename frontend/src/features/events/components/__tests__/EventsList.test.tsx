import type { ComponentProps } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import type { Event } from "@/types/Event"

vi.mock("@/components/events/EventCard/EventCard", () => ({
  default: ({
    id,
    title,
    onChange,
    qrStorage,
    priority,
  }: {
    id: string
    title?: string
    onChange?: () => void
    qrStorage?: string
    priority?: boolean
  }) => {
    if (id === "crash-card") {
      throw new Error("Simulated EventCard crash")
    }
    return (
      <article
        aria-label={title ?? id}
        data-qr-storage={qrStorage}
        data-priority={String(Boolean(priority))}
      >
        <button type="button" onClick={onChange}>
          {title ?? id}
        </button>
      </article>
    )
  },
}))

import { EventsList } from "../EventsList"

function makeEvent(id: string, title: string): Event {
  return {
    id,
    title,
    created_at: "2026-01-01T00:00:00Z",
    created_by: "organizer-1",
    starts_at: "2026-12-20T10:00:00Z",
    ends_at: "2026-12-20T12:00:00Z",
    is_active: true,
  }
}

function makePagination() {
  return {
    atFirst: false,
    hasPrevious: true,
    hasNext: true,
    onFirst: vi.fn(),
    onPrevious: vi.fn(),
    onNext: vi.fn(),
  }
}

function makeProps(overrides: Partial<ComponentProps<typeof EventsList>> = {}) {
  return {
    eventsList: [],
    isInitialLoading: false,
    queryError: false,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    refreshEvents: vi.fn(),
    onAddClick: vi.fn(),
    isAdmin: false,
    isOnline: true,
    tab: "active" as const,
    onTabChange: vi.fn(),
    filterUnavailable: false,
    ...overrides,
  }
}

interface ObserverRecord {
  callback: IntersectionObserverCallback
  options: IntersectionObserverInit | undefined
  observed: Set<Element>
  disconnected: boolean
  instance: IntersectionObserver
}

let observerRecords: ObserverRecord[] = []

function installTrackingIntersectionObserver() {
  observerRecords = []
  class TrackingIntersectionObserver implements IntersectionObserver {
    readonly root: Element | Document | null
    readonly rootMargin: string
    readonly scrollMargin = "0px"
    readonly thresholds: ReadonlyArray<number>
    private readonly record: ObserverRecord

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.root = options?.root ?? null
      this.rootMargin = options?.rootMargin ?? "0px"
      this.thresholds = Array.isArray(options?.threshold)
        ? options.threshold
        : [options?.threshold ?? 0]
      this.record = {
        callback,
        options,
        observed: new Set<Element>(),
        disconnected: false,
        instance: this,
      }
      observerRecords.push(this.record)
    }

    observe(target: Element) {
      this.record.observed.add(target)
    }

    unobserve(target: Element) {
      this.record.observed.delete(target)
    }

    disconnect() {
      this.record.disconnected = true
      this.record.observed.clear()
    }

    takeRecords(): IntersectionObserverEntry[] {
      return []
    }
  }

  vi.stubGlobal("IntersectionObserver", TrackingIntersectionObserver)
}

function triggerIntersection(target: Element, isIntersecting: boolean) {
  for (const record of observerRecords) {
    if (record.disconnected || !record.observed.has(target)) continue
    const rect = new DOMRectReadOnly(0, 0, 10, 10)
    const entry: IntersectionObserverEntry = {
      boundingClientRect: rect,
      intersectionRatio: isIntersecting ? 1 : 0,
      intersectionRect: isIntersecting ? rect : new DOMRectReadOnly(0, 0, 0, 0),
      isIntersecting,
      rootBounds: null,
      target,
      time: 0,
    }
    record.callback([entry], record.instance)
  }
}

beforeEach(() => {
  installTrackingIntersectionObserver()
})

afterEach(() => {
  cleanup()
  observerRecords = []
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("EventsList behavior", () => {
  it("lazily loads events and common namespaces for panel, alerts, and My pagination labels", () => {
    const lazyI18n = createLazyI18n({ events: enEvents, common: enCommon })
    render(
      <I18nextProvider i18n={lazyI18n}>
        <EventsList
          {...makeProps({
            tab: "my",
            queryError: true,
            isOnline: true,
            myPagination: makePagination(),
          })}
        />
      </I18nextProvider>
    )

    expect(screen.getByRole("tabpanel", { name: enEvents.pageTitle })).toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent(enCommon.statuses.error)
    expect(screen.getByRole("button", { name: enCommon.statuses.tryAgain })).toBeInTheDocument()
    expect(screen.getByRole("navigation", { name: enEvents.tabs.my })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.pagination.firstPage })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.pagination.prevPage })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.pagination.nextPage })).toBeInTheDocument()
  })

  it("sets tabpanel aria-label, aria-labelledby, aria-busy, and tabIndex according to tab and loading state", () => {
    const { rerender } = render(
      <EventsList
        {...makeProps({
          tab: "active",
          isInitialLoading: false,
          isFetching: false,
          eventsList: [makeEvent("e1", "Orientation")],
        })}
      />
    )

    const panel = screen.getByRole("tabpanel", { name: enEvents.pageTitle })
    expect(panel).toHaveAttribute("aria-label", enEvents.pageTitle)
    expect(panel).toHaveAttribute("aria-labelledby", "events-tab-active")
    expect(panel).not.toHaveAttribute("aria-busy")
    expect(panel).not.toHaveAttribute("tabindex")

    rerender(
      <EventsList
        {...makeProps({
          tab: "active",
          isInitialLoading: false,
          isFetching: true,
          eventsList: [makeEvent("e1", "Orientation")],
        })}
      />
    )
    expect(panel).not.toHaveAttribute("aria-busy")
    expect(panel).not.toHaveAttribute("tabindex")

    rerender(
      <EventsList
        {...makeProps({
          tab: "archive",
          isInitialLoading: false,
          isFetching: false,
          eventsList: [makeEvent("e1", "Orientation")],
        })}
      />
    )
    expect(panel).toHaveAttribute("aria-labelledby", "events-tab-archive")
    expect(panel).not.toHaveAttribute("tabindex")

    rerender(
      <EventsList
        {...makeProps({
          tab: "my",
          isInitialLoading: false,
          isFetching: false,
          eventsList: [makeEvent("e1", "Orientation")],
        })}
      />
    )
    expect(panel).toHaveAttribute("aria-labelledby", "events-tab-my")
    expect(panel).toHaveAttribute("tabindex", "-1")
    expect(panel).not.toHaveAttribute("aria-busy")

    rerender(
      <EventsList
        {...makeProps({
          tab: "my",
          isInitialLoading: false,
          isFetching: true,
          eventsList: [makeEvent("e1", "Orientation")],
        })}
      />
    )
    expect(panel).toHaveAttribute("aria-busy", "true")

    rerender(
      <EventsList
        {...makeProps({
          tab: "active",
          isInitialLoading: true,
          isFetching: false,
          eventsList: [],
        })}
      />
    )
    expect(panel).toHaveAttribute("aria-busy", "true")
  })

  it("shows next-page skeletons instead of the empty state while fetching the next page with no current matches", () => {
    render(
      <EventsList
        {...makeProps({
          eventsList: [],
          isInitialLoading: false,
          isFetchingNextPage: true,
          hasNextPage: false,
          isOnline: true,
          queryError: false,
        })}
      />
    )

    expect(screen.queryByText(enEvents.states.empty)).not.toBeInTheDocument()
    const panel = screen.getByRole("tabpanel", { name: enEvents.pageTitle })
    expect(panel.querySelectorAll('[aria-busy="true"]').length).toBeGreaterThan(0)
  })

  it("hides cards, sentinel, and refetch bar during initial loading or when showing the empty state", () => {
    const { rerender } = render(
      <EventsList
        {...makeProps({
          eventsList: [makeEvent("e1", "Open Day")],
          isInitialLoading: true,
          hasNextPage: true,
          isFetching: true,
        })}
      />
    )

    const panel = screen.getByRole("tabpanel", { name: enEvents.pageTitle })
    expect(screen.queryByRole("article")).not.toBeInTheDocument()
    expect(screen.queryByTestId("events-next-page-sentinel")).not.toBeInTheDocument()
    expect(panel.querySelectorAll('[aria-busy="true"]').length).toBeGreaterThan(0)

    rerender(
      <EventsList
        {...makeProps({
          eventsList: [],
          isInitialLoading: false,
          isFetching: true,
          hasNextPage: false,
          isOnline: true,
          queryError: false,
        })}
      />
    )

    expect(screen.getByText(enEvents.states.none)).toBeInTheDocument()
  })

  it("renders the campus timezone unavailable alert without showing the empty state", () => {
    const { rerender } = render(
      <EventsList
        {...makeProps({
          filterUnavailable: true,
          isInitialLoading: false,
          eventsList: [],
        })}
      />
    )

    expect(screen.getByRole("alert")).toHaveTextContent(enEvents.filters.timezoneUnavailable)
    expect(screen.queryByText(enEvents.states.empty)).not.toBeInTheDocument()

    rerender(
      <EventsList
        {...makeProps({
          filterUnavailable: true,
          isInitialLoading: true,
          eventsList: [],
        })}
      />
    )
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("displays the tab-specific empty state hint for active, archive, and my tabs", () => {
    const { rerender } = render(<EventsList {...makeProps({ tab: "active", eventsList: [] })} />)
    expect(screen.getByText(enEvents.states.emptyHint.active)).toBeInTheDocument()
    expect(screen.queryByText(enEvents.states.emptyHint.archive)).not.toBeInTheDocument()
    expect(screen.queryByText(enEvents.states.emptyHint.my)).not.toBeInTheDocument()

    rerender(<EventsList {...makeProps({ tab: "archive", eventsList: [] })} />)
    expect(screen.getByText(enEvents.states.emptyHint.archive)).toBeInTheDocument()
    expect(screen.queryByText(enEvents.states.emptyHint.active)).not.toBeInTheDocument()
    expect(screen.queryByText(enEvents.states.emptyHint.my)).not.toBeInTheDocument()

    rerender(<EventsList {...makeProps({ tab: "my", eventsList: [] })} />)
    expect(screen.getByText(enEvents.states.emptyHint.my)).toBeInTheDocument()
    expect(screen.queryByText(enEvents.states.emptyHint.active)).not.toBeInTheDocument()
    expect(screen.queryByText(enEvents.states.emptyHint.archive)).not.toBeInTheDocument()
  })

  it("rebinds the IntersectionObserver to the latest fetchNextPage callback on rerender", () => {
    const firstFetch = vi.fn()
    const secondFetch = vi.fn()
    const { rerender } = render(
      <EventsList
        {...makeProps({
          tab: "active",
          hasNextPage: true,
          isFetchingNextPage: false,
          fetchNextPage: firstFetch,
          eventsList: [makeEvent("e1", "Hackathon")],
        })}
      />
    )

    rerender(
      <EventsList
        {...makeProps({
          tab: "active",
          hasNextPage: true,
          isFetchingNextPage: false,
          fetchNextPage: secondFetch,
          eventsList: [makeEvent("e1", "Hackathon")],
        })}
      />
    )

    const sentinel = screen.getByTestId("events-next-page-sentinel")
    triggerIntersection(sentinel, false)
    expect(secondFetch).not.toHaveBeenCalled()

    triggerIntersection(sentinel, true)
    expect(firstFetch).not.toHaveBeenCalled()
    expect(secondFetch).toHaveBeenCalledOnce()
  })

  it("isolates a crashing EventCard inside FeatureErrorBoundary so sibling events remain visible", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      render(
        <EventsList
          {...makeProps({
            eventsList: [makeEvent("crash-card", "Broken Event"), makeEvent("e2", "Healthy Event")],
          })}
        />
      )

      expect(screen.getByRole("article", { name: "Healthy Event" })).toBeInTheDocument()
      expect(screen.queryByRole("article", { name: "Broken Event" })).not.toBeInTheDocument()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it("omits the infinite-scroll sentinel on the My tab or when no next page exists, and shows My pagination only on the My tab", () => {
    const pagination = makePagination()
    const { rerender } = render(
      <EventsList
        {...makeProps({
          tab: "my",
          hasNextPage: true,
          myPagination: pagination,
          eventsList: [makeEvent("e1", "Club Fair")],
        })}
      />
    )

    expect(screen.queryByTestId("events-next-page-sentinel")).not.toBeInTheDocument()
    expect(screen.getByRole("navigation", { name: enEvents.tabs.my })).toBeInTheDocument()

    rerender(
      <EventsList
        {...makeProps({
          tab: "active",
          hasNextPage: false,
          myPagination: pagination,
          eventsList: [makeEvent("e1", "Club Fair")],
        })}
      />
    )

    expect(screen.queryByTestId("events-next-page-sentinel")).not.toBeInTheDocument()
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument()
  })

  it("updates the retry handler when onRetry or refreshEvents props change", () => {
    const retryV1 = vi.fn()
    const retryV2 = vi.fn()
    const refreshV1 = vi.fn()
    const refreshV2 = vi.fn()

    const { rerender } = render(
      <EventsList
        {...makeProps({
          queryError: true,
          isOnline: true,
          refreshEvents: refreshV1,
        })}
        onRetry={retryV1}
      />
    )

    rerender(
      <EventsList
        {...makeProps({
          queryError: true,
          isOnline: true,
          refreshEvents: refreshV1,
        })}
        onRetry={retryV2}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: enCommon.statuses.tryAgain }))
    expect(retryV2).toHaveBeenCalledOnce()
    expect(retryV1).not.toHaveBeenCalled()

    rerender(
      <EventsList
        {...makeProps({
          queryError: true,
          isOnline: true,
          refreshEvents: refreshV2,
        })}
        onRetry={undefined}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: enCommon.statuses.tryAgain }))
    expect(refreshV2).toHaveBeenCalledOnce()
    expect(refreshV1).not.toHaveBeenCalled()
  })

  it("forwards persistent vs memory QR storage per tab and LCP priority only to the first card", () => {
    const events = [makeEvent("e1", "Opening Keynote"), makeEvent("e2", "Closing Panel")]
    const { rerender } = render(
      <EventsList {...makeProps({ tab: "active", eventsList: events })} />
    )

    const firstCard = screen.getByRole("article", { name: "Opening Keynote" })
    const secondCard = screen.getByRole("article", { name: "Closing Panel" })

    expect(firstCard).toHaveAttribute("data-priority", "true")
    expect(secondCard).toHaveAttribute("data-priority", "false")
    expect(firstCard).toHaveAttribute("data-qr-storage", "persistent")
    expect(secondCard).toHaveAttribute("data-qr-storage", "persistent")

    rerender(<EventsList {...makeProps({ tab: "my", eventsList: events })} />)

    expect(firstCard).toHaveAttribute("data-qr-storage", "memory")
    expect(secondCard).toHaveAttribute("data-qr-storage", "memory")
  })
})

describe("EventsList reset filters", () => {
  it.each(["active", "archive", "my"] as const)(
    "offers to reset the filters in an empty %s list and moves focus to its tab",
    (tab) => {
      const onResetFilters = vi.fn()
      render(
        <>
          <button type="button" id={`events-tab-${tab}`}>
            tab
          </button>
          <EventsList {...makeProps({ tab, hasActiveFilters: true, onResetFilters })} />
        </>
      )

      fireEvent.click(screen.getByRole("button", { name: /Reset filters|resetFilters/u }))

      expect(onResetFilters).toHaveBeenCalledOnce()
      expect(screen.getByRole("button", { name: "tab" })).toHaveFocus()
    }
  )

  it("offers no reset while nothing narrows the list, or while it has events", () => {
    const onResetFilters = vi.fn()
    const { rerender } = render(<EventsList {...makeProps({ onResetFilters })} />)
    const reset = () => screen.queryByRole("button", { name: /Reset filters|resetFilters/u })
    expect(reset()).not.toBeInTheDocument()

    rerender(
      <EventsList
        {...makeProps({
          onResetFilters,
          hasActiveFilters: true,
          eventsList: [makeEvent("1", "Open Day")],
        })}
      />
    )
    expect(reset()).not.toBeInTheDocument()
  })
})
