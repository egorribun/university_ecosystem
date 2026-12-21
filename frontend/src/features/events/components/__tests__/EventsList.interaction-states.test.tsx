import type { ComponentProps } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import type { Event } from "@/types/Event"

vi.mock("@/components/events/EventCard/EventCard", () => ({
  default: ({ id, title }: { id: string; title?: string }) => (
    <article aria-label={title ?? id}>{title ?? id}</article>
  ),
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

function makeProps(overrides: Partial<ComponentProps<typeof EventsList>> = {}) {
  return {
    eventsList: [makeEvent("e1", "Opening Keynote"), makeEvent("e2", "Closing Panel")],
    isInitialLoading: false,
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
    ...overrides,
  }
}

function renderList(props: ComponentProps<typeof EventsList>) {
  const i18n = createLazyI18n({ events: enEvents, common: enCommon })
  const tree = (next: ComponentProps<typeof EventsList>) => (
    <I18nextProvider i18n={i18n}>
      <EventsList {...next} />
    </I18nextProvider>
  )
  const view = render(tree(props))
  return { ...view, update: (next: ComponentProps<typeof EventsList>) => view.rerender(tree(next)) }
}

const observerOptions: Array<IntersectionObserverInit | undefined> = []

beforeEach(() => {
  observerOptions.length = 0
  class RecordingIntersectionObserver {
    constructor(_callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      observerOptions.push(options)
    }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
  vi.stubGlobal("IntersectionObserver", RecordingIntersectionObserver)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("EventsList keyboard highlight", () => {
  it("highlights no card until the keyboard position is known", () => {
    const { container } = renderList(makeProps())

    expect(screen.getAllByRole("article")).toHaveLength(2)
    expect(container.querySelector(".ring-2")).toBeNull()
  })

  it("highlights only the card at the keyboard position", () => {
    const { container } = renderList(makeProps({ activeKeyboardIndex: 1 }))

    const highlighted = container.querySelectorAll(".ring-2")
    expect(highlighted).toHaveLength(1)
    expect(highlighted[0]).toContainElement(screen.getByRole("article", { name: "Closing Panel" }))
  })
})

describe("EventsList refresh indicator", () => {
  it("appears only while the listed events refetch in the background", () => {
    const view = renderList(makeProps())
    const panel = screen.getByRole("tabpanel", { name: enEvents.pageTitle })
    const indicators = () =>
      Array.from(panel.children).filter((child) => child.getAttribute("aria-hidden") === "true")

    expect(indicators()).toHaveLength(0)

    view.update(makeProps({ isFetching: true }))
    expect(indicators()).toHaveLength(1)

    // A next page loads behind its own skeleton cards instead.
    view.update(makeProps({ isFetching: true, isFetchingNextPage: true }))
    expect(indicators()).toHaveLength(0)

    view.update(makeProps({ isFetchingNextPage: true }))
    expect(indicators()).toHaveLength(0)

    view.update(makeProps({ isFetching: true }))
    expect(indicators()).toHaveLength(1)

    view.update(makeProps())
    expect(indicators()).toHaveLength(0)
  })
})

describe("EventsList next-page prefetch", () => {
  it("starts loading the next page 300px before the sentinel scrolls into view", () => {
    renderList(makeProps({ hasNextPage: true }))

    expect(observerOptions).toEqual([{ rootMargin: "300px" }])
  })
})

describe("EventsList My Events page change", () => {
  it("moves focus to the panel without scrolling the page when a page button is used", () => {
    const pagination = {
      atFirst: false,
      hasPrevious: true,
      hasNext: true,
      onFirst: vi.fn(),
      onPrevious: vi.fn(),
      onNext: vi.fn(),
    }
    renderList(makeProps({ tab: "my", myPagination: pagination }))
    const panel = screen.getByRole("tabpanel", { name: enEvents.pageTitle })
    const focus = vi.spyOn(panel, "focus")

    fireEvent.click(screen.getByRole("button", { name: enCommon.pagination.nextPage }))
    expect(pagination.onNext).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })

    fireEvent.click(screen.getByRole("button", { name: enCommon.pagination.prevPage }))
    expect(pagination.onPrevious).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledTimes(2)
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })

    fireEvent.click(screen.getByRole("button", { name: enCommon.pagination.firstPage }))
    expect(pagination.onFirst).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledTimes(3)
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })
  })
})
