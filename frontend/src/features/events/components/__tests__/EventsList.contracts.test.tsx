import { fireEvent, render, screen } from "@testing-library/react"
import type { ComponentProps } from "react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("@/components/events/EventCard/EventCard", () => ({
  default: ({ id }: { id: string }) => <article>{id}</article>,
}))

import { EventsList } from "../EventsList"

const makeProps = (overrides: Partial<ComponentProps<typeof EventsList>> = {}) => ({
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
})

const renderWithI18n = (overrides: Partial<ComponentProps<typeof EventsList>> = {}) => {
  const i18n = createLazyI18n({ events: enEvents, common: enCommon, schedule: enSchedule })
  return render(
    <I18nextProvider i18n={i18n}>
      <EventsList {...makeProps(overrides)} />
    </I18nextProvider>
  )
}

describe("EventsList contracts", () => {
  it("lazily loads the schedule namespace for the Reset filters button", () => {
    renderWithI18n({ hasActiveFilters: true, onResetFilters: vi.fn() })

    expect(screen.getByRole("button", { name: enSchedule.empty.resetFilters })).toBeInTheDocument()
  })

  it("omits the Reset filters button when onResetFilters is not provided", () => {
    renderWithI18n({ hasActiveFilters: true, onResetFilters: undefined })

    expect(
      screen.queryByRole("button", { name: enSchedule.empty.resetFilters })
    ).not.toBeInTheDocument()
  })

  it("moves focus to the active tab without scrolling when Reset filters is clicked", () => {
    const onResetFilters = vi.fn()
    const i18n = createLazyI18n({ events: enEvents, common: enCommon, schedule: enSchedule })
    render(
      <I18nextProvider i18n={i18n}>
        <button type="button" id="events-tab-active">
          Current
        </button>
        <EventsList {...makeProps({ tab: "active", hasActiveFilters: true, onResetFilters })} />
      </I18nextProvider>
    )
    const tabButton = screen.getByRole("button", { name: "Current" })
    const focusSpy = vi.spyOn(tabButton, "focus")

    fireEvent.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(focusSpy).toHaveBeenCalledExactlyOnceWith({ preventScroll: true })
    expect(onResetFilters).toHaveBeenCalledOnce()
  })

  it("keeps the secondary empty-state action alongside Reset filters when filters are active", () => {
    const i18n = createLazyI18n({ events: enEvents, common: enCommon, schedule: enSchedule })
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <EventsList
          {...makeProps({ tab: "active", hasActiveFilters: true, onResetFilters: vi.fn() })}
        />
      </I18nextProvider>
    )
    expect(screen.getByRole("button", { name: enSchedule.empty.resetFilters })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enEvents.tabs.archive })).toBeInTheDocument()

    rerender(
      <I18nextProvider i18n={i18n}>
        <EventsList
          {...makeProps({
            tab: "my",
            isAdmin: true,
            hasActiveFilters: true,
            onResetFilters: vi.fn(),
          })}
        />
      </I18nextProvider>
    )
    expect(screen.getByRole("button", { name: enSchedule.empty.resetFilters })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enEvents.actions.openCreate })).toBeInTheDocument()
  })
})
