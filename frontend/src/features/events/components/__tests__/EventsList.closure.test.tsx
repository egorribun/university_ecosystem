import { fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ButtonHTMLAttributes, ReactNode } from "react"

import type { Event } from "@/types/Event"
import { EventsList } from "../EventsList"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock("@/components/events/EventCard/EventCard", () => ({
  default: ({ id, onChange }: { id: string; onChange: () => void }) => (
    <button type="button" data-testid={`event-${id}`} onClick={onChange}>
      {id}
    </button>
  ),
}))

vi.mock("@/components/events/EventCard/EventCardSkeleton", () => ({
  EventCardSkeleton: () => <div data-testid="event-skeleton" />,
}))

vi.mock("@/components/feedback/OfflineFallback", () => ({
  OfflineFallback: ({ onRetry }: { onRetry: () => void }) => (
    <button type="button" onClick={onRetry}>
      offline-retry
    </button>
  ),
}))

vi.mock("@/components/ui/Button", () => ({
  Button: ({
    children,
    leadingIcon,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { leadingIcon?: ReactNode }) => (
    <button type="button" {...props}>
      {leadingIcon}
      {children}
    </button>
  ),
}))

vi.mock("@/components/ui/EmptyState", () => ({
  EmptyState: ({
    title,
    description,
    action,
  }: {
    title: ReactNode
    description: ReactNode
    action?: ReactNode
  }) => (
    <div>
      <h2>{title}</h2>
      <p>{description}</p>
      {action}
    </div>
  ),
}))

vi.mock("@/components/error", () => ({
  FeatureErrorBoundary: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

const event = (id: string) => ({ id, title: `Event ${id}` }) as unknown as Event

const baseProps = {
  eventsList: [],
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
}

let intersectionCallback: IntersectionObserverCallback | undefined
const observe = vi.fn()
const disconnect = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  intersectionCallback = undefined
  class TestIntersectionObserver {
    constructor(callback: IntersectionObserverCallback) {
      intersectionCallback = callback
    }

    observe(target: Element) {
      observe(target)
    }

    disconnect() {
      disconnect()
    }
  }
  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    writable: true,
    value: TestIntersectionObserver,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("EventsList closure", () => {
  it("blames the filters only when some are set", () => {
    const view = render(<EventsList {...baseProps} />)
    expect(screen.getByText("events:states.none")).toBeInTheDocument()

    view.rerender(<EventsList {...baseProps} hasActiveFilters />)
    expect(screen.getByText("events:states.empty")).toBeInTheDocument()
  })

  it("does not tell staff to register for events", () => {
    const view = render(<EventsList {...baseProps} tab="my" />)
    expect(screen.getByText("events:states.emptyHint.my")).toBeInTheDocument()

    view.rerender(<EventsList {...baseProps} tab="my" isAdmin />)
    expect(screen.getByText("events:states.emptyHint.myStaff")).toBeInTheDocument()
  })

  it("renders the full initial loading skeleton set inside the tabpanel", () => {
    render(<EventsList {...baseProps} isInitialLoading />)

    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-busy", "true")
    expect(screen.getAllByTestId("event-skeleton")).toHaveLength(6)
    expect(screen.queryByText("events:states.empty")).not.toBeInTheDocument()
  })

  it("distinguishes an online query error from a successful empty result", () => {
    const refreshEvents = vi.fn()
    const view = render(<EventsList {...baseProps} queryError refreshEvents={refreshEvents} />)

    expect(screen.getByRole("alert")).toHaveTextContent("common:statuses.error")
    expect(screen.queryByText("events:states.empty")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "common:statuses.tryAgain" }))
    expect(refreshEvents).toHaveBeenCalledOnce()

    view.rerender(<EventsList {...baseProps} queryError={false} />)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByText("events:states.none")).toBeInTheDocument()
  })

  it("keeps cached events visible when an online refetch fails", () => {
    render(<EventsList {...baseProps} eventsList={[event("cached")]} queryError />)

    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(screen.getByTestId("event-cached")).toBeInTheDocument()
    expect(screen.queryByText("events:states.empty")).not.toBeInTheDocument()
  })

  it("keeps the offline fallback distinct from an online query error", () => {
    render(<EventsList {...baseProps} queryError isOnline={false} />)

    expect(screen.getByRole("button", { name: "offline-retry" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("events:states.empty")).not.toBeInTheDocument()
  })

  it("renders the offline empty state and retries through the stable callback", () => {
    const refreshEvents = vi.fn()
    render(<EventsList {...baseProps} isOnline={false} refreshEvents={refreshEvents} />)

    fireEvent.click(screen.getByRole("button", { name: "offline-retry" }))

    expect(refreshEvents).toHaveBeenCalledOnce()
  })

  it("renders online empty-state actions for active, archive, and admin tabs", () => {
    const onTabChange = vi.fn()
    const view = render(
      <EventsList {...baseProps} tab="active" onTabChange={onTabChange} eventsList={[]} />
    )
    fireEvent.click(screen.getByRole("button", { name: "events:tabs.archive" }))
    expect(onTabChange).toHaveBeenCalledWith("archive")

    view.rerender(
      <EventsList {...baseProps} tab="archive" onTabChange={onTabChange} eventsList={[]} />
    )
    fireEvent.click(screen.getByRole("button", { name: "events:tabs.active" }))
    expect(onTabChange).toHaveBeenCalledWith("active")

    view.rerender(<EventsList {...baseProps} tab="my" eventsList={[]} />)
    expect(
      screen.queryByRole("button", { name: "events:actions.openCreate" })
    ).not.toBeInTheDocument()

    const onAddClick = vi.fn()
    view.rerender(
      <EventsList
        {...baseProps}
        tab="my"
        isAdmin
        onAddClick={onAddClick}
        onTabChange={onTabChange}
        eventsList={[]}
      />
    )
    const addButton = screen.getByRole("button", { name: "events:actions.openCreate" })
    // Same Plus icon as the header's add button; the label carries no "+".
    expect(addButton.querySelector("svg")).not.toBeNull()
    fireEvent.click(addButton)
    expect(onAddClick).toHaveBeenCalledOnce()
  })

  it("continues pagination when the current filtered page has no matches", () => {
    const fetchNextPage = vi.fn()
    render(<EventsList {...baseProps} eventsList={[]} hasNextPage fetchNextPage={fetchNextPage} />)

    expect(screen.queryByText("events:states.empty")).not.toBeInTheDocument()
    intersectionCallback?.(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    )
    expect(fetchNextPage).toHaveBeenCalledOnce()
  })

  it("renders cards, refetch indicator, next-page skeletons, refs, and sentinel", () => {
    const refreshEvents = vi.fn()
    const fetchNextPage = vi.fn()
    const registerCardRef = vi.fn()
    const view = render(
      <EventsList
        {...baseProps}
        eventsList={[event("one"), event("two")]}
        isFetching
        hasNextPage
        fetchNextPage={fetchNextPage}
        refreshEvents={refreshEvents}
        activeKeyboardIndex={1}
        registerCardRef={registerCardRef}
      />
    )

    expect(screen.getByText("one")).toBeInTheDocument()
    expect(screen.getByText("two").parentElement).toHaveClass("ring-2")
    // The bar must not take height, or the cards move when a refresh starts and ends.
    expect(screen.getByRole("tabpanel").querySelector(".animate-pulse")?.parentElement).toHaveClass(
      "h-0"
    )
    expect(registerCardRef).toHaveBeenCalledWith(0, expect.anything())
    expect(registerCardRef).toHaveBeenCalledWith(1, expect.anything())
    fireEvent.click(screen.getByTestId("event-one"))
    expect(refreshEvents).toHaveBeenCalledOnce()

    expect(intersectionCallback).toBeDefined()
    intersectionCallback?.(
      [{ isIntersecting: false } as IntersectionObserverEntry],
      {} as IntersectionObserver
    )
    expect(fetchNextPage).not.toHaveBeenCalled()
    intersectionCallback?.(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    )
    expect(fetchNextPage).toHaveBeenCalledOnce()

    view.rerender(
      <EventsList {...baseProps} eventsList={[event("one")]} isFetchingNextPage hasNextPage />
    )
    expect(screen.getAllByTestId("event-skeleton")).toHaveLength(3)
    expect(disconnect).toHaveBeenCalled()
  })

  it("does not create an observer while the next page is already fetching", () => {
    render(<EventsList {...baseProps} eventsList={[event("one")]} hasNextPage isFetchingNextPage />)

    expect(observe).not.toHaveBeenCalled()
  })
})
