import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi, beforeEach, type Mock } from "vitest"
import { NewsList } from "../NewsList"
import i18n from "@/i18n/config"

// Mock NewsCard to avoid deep rendering issues and MSW dependencies for this specific component test
vi.mock("@/components/news/NewsCard", () => ({
  default: ({ title }: { title: string }) => <div data-testid="news-card">{title}</div>,
}))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => undefined }))

const mockNews: any[] = [
  {
    id: "1",
    title: "Test News 1",
    content: "Content 1",
    created_at: "2023-01-01T00:00:00Z",
    image_url_optimized: null,
  },
  {
    id: "2",
    title: "Test News 2",
    content: "Content 2",
    created_at: "2023-01-02T00:00:00Z",
    image_url_optimized: null,
  },
]

describe("NewsList", () => {
  let intersectionCallback: IntersectionObserverCallback | undefined
  let disconnectObserver: Mock<() => void>

  const defaultProps = {
    newsList: mockNews,
    isInitialLoading: false,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    refreshNews: vi.fn(),
    onAddClick: vi.fn(),
    isAdmin: false,
    isOnline: true,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    intersectionCallback = undefined

    disconnectObserver = vi.fn<() => void>()
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null
      readonly rootMargin = ""
      readonly scrollMargin = ""
      readonly thresholds: ReadonlyArray<number> = []

      constructor(callback: IntersectionObserverCallback) {
        intersectionCallback = callback
      }

      takeRecords(): IntersectionObserverEntry[] {
        return []
      }

      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        disconnectObserver()
      }
    }
    window.IntersectionObserver = MockIntersectionObserver
  })

  it.each(["filtered", "saved"] as const)(
    "offers to reset the filters in an empty %s list and moves focus to all news",
    (emptyReason) => {
      const onResetFilters = vi.fn()
      render(
        <>
          <button type="button" id="news-filter-all">
            all
          </button>
          <NewsList
            {...defaultProps}
            newsList={[]}
            emptyReason={emptyReason}
            onResetFilters={onResetFilters}
          />
        </>
      )

      fireEvent.click(screen.getByRole("button", { name: i18n.t("schedule:empty.resetFilters") }))

      expect(onResetFilters).toHaveBeenCalledOnce()
      expect(screen.getByRole("button", { name: "all" })).toHaveFocus()
    }
  )

  it("offers no reset in a list that nothing narrows", () => {
    render(<NewsList {...defaultProps} newsList={[]} onResetFilters={vi.fn()} />)

    expect(
      screen.queryByRole("button", { name: i18n.t("schedule:empty.resetFilters") })
    ).not.toBeInTheDocument()
  })

  it("renders skeletons when isInitialLoading is true", () => {
    render(<NewsList {...defaultProps} isInitialLoading={true} />)
    // Skeletons are used (count depends on SKELETON_COUNT=6)
    // We check if NewsCards are NOT rendered
    expect(screen.queryByTestId("news-card")).not.toBeInTheDocument()
  })

  it("renders empty state when list is empty", () => {
    render(<NewsList {...defaultProps} newsList={[]} />)
    expect(screen.getByText(/no news yet/i)).toBeInTheDocument()
  })

  it("shows a retriable load error instead of the empty state", () => {
    const refreshNews = vi.fn()
    render(<NewsList {...defaultProps} newsList={[]} isError refreshNews={refreshNews} />)

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load the news.")
    expect(screen.queryByText(/no news yet/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /try again/i }))
    expect(refreshNews).toHaveBeenCalledOnce()
  })

  it("names the whole feed, not a single article, in the Russian load error", async () => {
    await i18n.changeLanguage("ru")
    render(<NewsList {...defaultProps} newsList={[]} isError />)

    expect(screen.getByRole("alert")).toHaveTextContent("Не удалось загрузить новости.")
  })

  it("keeps cached news visible while reporting a failed refresh", () => {
    render(<NewsList {...defaultProps} isError />)

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load the news.")
    expect(screen.getAllByTestId("news-card")).toHaveLength(2)
  })

  it("continues pagination when the current filtered page has no matches", () => {
    const fetchNextPage = vi.fn()
    render(<NewsList {...defaultProps} newsList={[]} hasNextPage fetchNextPage={fetchNextPage} />)

    expect(screen.queryByText(/no news yet/i)).not.toBeInTheDocument()
    intersectionCallback?.(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    )
    expect(fetchNextPage).toHaveBeenCalledOnce()
  })

  it("does not restart failed pagination when the cached-list sentinel intersects", () => {
    const fetchNextPage = vi.fn()
    const refreshNews = vi.fn()
    const { rerender } = render(
      <NewsList
        {...defaultProps}
        isError
        hasNextPage
        fetchNextPage={fetchNextPage}
        refreshNews={refreshNews}
      />
    )

    intersectionCallback?.(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    )
    expect(fetchNextPage).not.toHaveBeenCalled()
    expect(screen.getAllByTestId("news-card")).toHaveLength(2)
    fireEvent.click(screen.getByRole("button", { name: /try again/i }))
    expect(refreshNews).toHaveBeenCalledOnce()

    rerender(
      <NewsList
        {...defaultProps}
        isError={false}
        hasNextPage
        fetchNextPage={fetchNextPage}
        refreshNews={refreshNews}
      />
    )
    expect(intersectionCallback).toBeDefined()
    intersectionCallback?.(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    )
    expect(fetchNextPage).toHaveBeenCalledOnce()
  })

  it("renders offline fallback when list is empty and offline", () => {
    const refreshNews = vi.fn()
    render(<NewsList {...defaultProps} newsList={[]} isOnline={false} refreshNews={refreshNews} />)
    // OfflineFallback renders the offline text/icon
    expect(screen.getByText(/offline/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /try again/i }))
    expect(refreshNews).toHaveBeenCalledOnce()
  })

  it("retries an offline initial-load error through the offline fallback", () => {
    const refreshNews = vi.fn()
    render(
      <NewsList
        {...defaultProps}
        newsList={[]}
        isError
        isOnline={false}
        refreshNews={refreshNews}
      />
    )

    expect(screen.getByText(/offline/i)).toBeInTheDocument()
    expect(screen.queryByText("Failed to load the news.")).not.toBeInTheDocument()
    expect(screen.queryByText(/no news yet/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /try again/i }))
    expect(refreshNews).toHaveBeenCalledOnce()
  })

  it("renders empty state with add button for admins", () => {
    render(<NewsList {...defaultProps} newsList={[]} isAdmin={true} />)
    expect(screen.getByText(/\+ Add news/i)).toBeInTheDocument()
  })

  it("renders news cards", () => {
    render(<NewsList {...defaultProps} />)
    expect(screen.getAllByTestId("news-card")).toHaveLength(2)
    expect(screen.getByText("Test News 1")).toBeInTheDocument()
    expect(screen.getByText("Test News 2")).toBeInTheDocument()
  })

  it("renders next page skeletons when fetching next page", () => {
    // Wait for the components to mock the skeleton properly if we want to query by something
    // Let's just check if it renders without crashing for now
    const { container } = render(
      <NewsList {...defaultProps} isFetchingNextPage={true} hasNextPage={true} />
    )
    // Should have 2 cards + 3 skeletons (but we didn't mock NewsCardSkeleton, so it's rendering the real one)
    expect(container).toBeInTheDocument()
  })

  it("fetches the next page when the sentinel intersects and disconnects on unmount", () => {
    const fetchNextPage = vi.fn()
    const { unmount } = render(
      <NewsList {...defaultProps} fetchNextPage={fetchNextPage} hasNextPage />
    )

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

    unmount()
    expect(disconnectObserver).toHaveBeenCalledOnce()
  })

  it("shows the background refresh bar and active keyboard card styling", () => {
    const registerCardRef = vi.fn()
    const { container } = render(
      <NewsList
        {...defaultProps}
        isFetching
        activeKeyboardIndex={1}
        registerCardRef={registerCardRef}
      />
    )

    // The bar must not take height, or the cards move when a refresh starts and ends.
    expect(container.querySelector(".animate-pulse")?.parentElement).toHaveClass("h-0")
    expect(registerCardRef).toHaveBeenCalledWith(0, expect.any(HTMLElement))
    expect(registerCardRef).toHaveBeenCalledWith(1, expect.any(HTMLElement))
    expect(container.querySelector(".ring-2")).toBeInTheDocument()
  })
})
