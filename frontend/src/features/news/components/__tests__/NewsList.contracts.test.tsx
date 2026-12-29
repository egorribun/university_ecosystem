import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("@/components/news/NewsCard", () => ({
  default: ({ title }: { title: string }) => <div data-testid="news-card">{title}</div>,
}))

import { NewsList } from "../NewsList"

type ListProps = Parameters<typeof NewsList>[0]

function makeProps(overrides: Partial<ListProps> = {}): ListProps {
  return {
    newsList: [],
    isInitialLoading: false,
    isError: false,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    refreshNews: vi.fn(),
    onAddClick: vi.fn(),
    isAdmin: false,
    isOnline: true,
    ...overrides,
  }
}

function renderList(overrides: Partial<ListProps> = {}) {
  const i18n = createLazyI18n({ news: enNews, common: enCommon, schedule: enSchedule })
  return render(
    <I18nextProvider i18n={i18n}>
      <button type="button" id="news-filter-all">
        {enNews.categories.all}
      </button>
      <NewsList {...makeProps(overrides)} />
    </I18nextProvider>
  )
}

describe("NewsList contracts", () => {
  it.each([
    ["filtered", enNews.states.emptyFiltered, enNews.states.emptyFilteredHint],
    ["saved", enNews.states.emptySaved, enNews.states.emptySavedHint],
  ] as const)("renders the %s empty-state title and hint", (emptyReason, title, hint) => {
    renderList({ emptyReason })

    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument()
    expect(screen.getByText(hint)).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: enNews.states.empty })).not.toBeInTheDocument()
    expect(screen.queryByText(enNews.states.checkLater)).not.toBeInTheDocument()
  })

  it.each(["filtered", "saved"] as const)(
    "omits the reset-filters button for %s when onResetFilters is absent",
    (emptyReason) => {
      renderList({ emptyReason, onResetFilters: undefined })

      expect(
        screen.queryByRole("button", { name: enSchedule.empty.resetFilters })
      ).not.toBeInTheDocument()
    }
  )

  it("renders both reset-filters and add-news actions for admins in an empty filtered list", () => {
    const onResetFilters = vi.fn()
    const onAddClick = vi.fn()
    renderList({ emptyReason: "filtered", isAdmin: true, onResetFilters, onAddClick })

    const allButton = screen.getByRole("button", { name: enNews.categories.all })
    const focusSpy = vi.spyOn(allButton, "focus")

    fireEvent.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    expect(allButton).toHaveFocus()
    expect(onResetFilters).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole("button", { name: enNews.actions.add }))
    expect(onAddClick).toHaveBeenCalledOnce()
  })
})
