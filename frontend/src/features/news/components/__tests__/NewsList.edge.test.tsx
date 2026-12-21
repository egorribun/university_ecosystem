import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"
import type { NewsCardProps } from "@/components/news/NewsCard"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("@/components/news/NewsCard", () => ({
  default: ({ title, image_url, priority, onChange }: NewsCardProps) => (
    <article aria-label={title}>
      <h3>{title}</h3>
      {image_url ? <img alt={title} src={image_url} loading={priority ? "eager" : "lazy"} /> : null}
      <button type="button" onClick={onChange}>
        Refresh {title}
      </button>
    </article>
  ),
}))

import { NewsList } from "../NewsList"

function makeNewsItem(overrides: Partial<NewsItem> = {}): NewsItem {
  return {
    id: "123e4567-e89b-12d3-a456-426614174001",
    title: "Article One",
    content: "Body one",
    created_at: "2026-01-15T10:00:00.000Z",
    image_url: "https://cdn.example.test/one.png",
    image_url_optimized: null,
    likes_count: 0,
    comments_count: 0,
    is_liked: false,
    ...overrides,
  }
}

const sampleNews: NewsItem[] = [
  makeNewsItem({
    id: "123e4567-e89b-12d3-a456-426614174001",
    title: "Article One",
    image_url: "https://cdn.example.test/one.png",
  }),
  makeNewsItem({
    id: "123e4567-e89b-12d3-a456-426614174002",
    title: "Article Two",
    image_url: "https://cdn.example.test/two.png",
  }),
  makeNewsItem({
    id: "123e4567-e89b-12d3-a456-426614174003",
    title: "Article Three",
    image_url: "https://cdn.example.test/three.png",
  }),
]

type ListProps = Parameters<typeof NewsList>[0]

function makeProps(overrides: Partial<ListProps> = {}): ListProps {
  return {
    newsList: sampleNews,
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

class TrackingIntersectionObserver implements IntersectionObserver {
  static instances: TrackingIntersectionObserver[] = []

  readonly root: Element | Document | null
  readonly rootMargin: string
  readonly scrollMargin = ""
  readonly thresholds: ReadonlyArray<number>

  private readonly callback: IntersectionObserverCallback
  private readonly observed = new Set<Element>()

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback
    this.root = options?.root ?? null
    this.rootMargin = options?.rootMargin ?? "0px"
    this.thresholds = Array.isArray(options?.threshold)
      ? options.threshold
      : [options?.threshold ?? 0]
    TrackingIntersectionObserver.instances.push(this)
  }

  observe(target: Element): void {
    this.observed.add(target)
  }

  unobserve(target: Element): void {
    this.observed.delete(target)
  }

  disconnect(): void {
    this.observed.clear()
  }

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }

  triggerAll(isIntersecting: boolean): void {
    if (this.observed.size === 0) return
    const entries: IntersectionObserverEntry[] = Array.from(this.observed).map((target) => {
      const rect = target.getBoundingClientRect()
      return {
        boundingClientRect: rect,
        intersectionRatio: isIntersecting ? 1 : 0,
        intersectionRect: rect,
        isIntersecting,
        rootBounds: null,
        target,
        time: 0,
      }
    })
    this.callback(entries, this)
  }
}

describe("NewsList edge behaviors", () => {
  beforeEach(() => {
    TrackingIntersectionObserver.instances = []
    vi.stubGlobal("IntersectionObserver", TrackingIntersectionObserver)
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("lazily loads news and common namespaces for error, empty description, and feed region landmark", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const base = makeProps({ newsList: [], isError: true })

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <NewsList {...base} />
      </I18nextProvider>
    )

    expect(screen.getByRole("alert")).toHaveTextContent(enNews.states.listLoadError)
    expect(screen.getByRole("button", { name: enCommon.statuses.tryAgain })).toBeInTheDocument()

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsList {...base} isError={false} />
      </I18nextProvider>
    )

    expect(screen.getByRole("heading", { name: enNews.states.empty })).toBeInTheDocument()
    expect(screen.getByText(enNews.states.checkLater)).toBeInTheDocument()

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsList {...base} isError={false} newsList={sampleNews} />
      </I18nextProvider>
    )

    expect(screen.getByRole("region", { name: enNews.pageTitle })).toBeInTheDocument()
  })

  it("shows busy loading placeholders during initial load and next-page fetch only", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const base = makeProps({ isInitialLoading: true })

    const { container, rerender } = render(
      <I18nextProvider i18n={i18n}>
        <NewsList {...base} />
      </I18nextProvider>
    )

    expect(container.querySelectorAll('article[aria-busy="true"]').length).toBeGreaterThan(0)

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsList {...base} isInitialLoading={false} isFetchingNextPage={false} />
      </I18nextProvider>
    )

    expect(container.querySelectorAll('article[aria-busy="true"]')).toHaveLength(0)

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsList {...base} isInitialLoading={false} isFetchingNextPage={true} />
      </I18nextProvider>
    )

    expect(container.querySelectorAll('article[aria-busy="true"]').length).toBeGreaterThan(0)
  })

  it("renders next-page loading placeholders instead of empty state when newsList is empty while fetching next page", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })

    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <NewsList
          {...makeProps({
            newsList: [],
            isInitialLoading: false,
            isFetchingNextPage: true,
            hasNextPage: false,
          })}
        />
      </I18nextProvider>
    )

    expect(screen.queryByText(enNews.states.empty)).not.toBeInTheDocument()
    expect(screen.getByRole("region", { name: enNews.pageTitle })).toBeInTheDocument()
    expect(container.querySelectorAll('article[aria-busy="true"]').length).toBeGreaterThan(0)
  })

  it("does not invoke fetchNextPage while the next page is already being fetched", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const fetchNextPage = vi.fn()

    render(
      <I18nextProvider i18n={i18n}>
        <NewsList {...makeProps({ hasNextPage: true, isFetchingNextPage: true, fetchNextPage })} />
      </I18nextProvider>
    )

    for (const observer of TrackingIntersectionObserver.instances) {
      observer.triggerAll(true)
    }
    expect(fetchNextPage).not.toHaveBeenCalled()
  })

  it("invokes the latest refreshNews callback after rerender for retry and card change handlers", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const firstRefresh = vi.fn()
    const secondRefresh = vi.fn()
    const thirdRefresh = vi.fn()

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <NewsList {...makeProps({ newsList: [], isError: true, refreshNews: firstRefresh })} />
      </I18nextProvider>
    )

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsList {...makeProps({ newsList: [], isError: true, refreshNews: secondRefresh })} />
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: enCommon.statuses.tryAgain }))
    expect(firstRefresh).not.toHaveBeenCalled()
    expect(secondRefresh).toHaveBeenCalledTimes(1)

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsList
          {...makeProps({ newsList: sampleNews, isError: false, refreshNews: thirdRefresh })}
        />
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Refresh Article One" }))
    expect(secondRefresh).toHaveBeenCalledTimes(1)
    expect(thirdRefresh).toHaveBeenCalledTimes(1)
  })

  it("forwards eager priority only to the first news card", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })

    render(
      <I18nextProvider i18n={i18n}>
        <NewsList {...makeProps()} />
      </I18nextProvider>
    )

    expect(screen.getByRole("img", { name: "Article One" })).toHaveAttribute("loading", "eager")
    expect(screen.getByRole("img", { name: "Article Two" })).toHaveAttribute("loading", "lazy")
    expect(screen.getByRole("img", { name: "Article Three" })).toHaveAttribute("loading", "lazy")
  })

  it("watches the sentinel 300px ahead and loads the next page when it nears the viewport", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const fetchNextPage = vi.fn()

    render(
      <I18nextProvider i18n={i18n}>
        <NewsList {...makeProps({ hasNextPage: true, fetchNextPage })} />
      </I18nextProvider>
    )

    const [observer] = TrackingIntersectionObserver.instances
    expect(observer?.rootMargin).toBe("300px")
    // The observer reports only elements it was asked to observe.
    observer?.triggerAll(true)
    expect(fetchNextPage).toHaveBeenCalledTimes(1)
  })

  it("shows the refresh bar only while a background refresh is running", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const renderList = (overrides: Partial<ListProps>) => (
      <I18nextProvider i18n={i18n}>
        <NewsList {...makeProps(overrides)} />
      </I18nextProvider>
    )
    const { container, rerender } = render(renderList({}))
    // The refresh bar is the decorative direct child of the feed region.
    const refreshBar = () => container.querySelector('section > [aria-hidden="true"]')
    expect(refreshBar()).toBeNull()

    rerender(renderList({ isFetching: true }))
    expect(refreshBar()).not.toBeNull()

    // A next-page fetch has its own placeholders instead of the refresh bar.
    rerender(renderList({ isFetching: true, isFetchingNextPage: true }))
    expect(refreshBar()).toBeNull()
    expect(container.querySelectorAll('article[aria-busy="true"]').length).toBeGreaterThan(0)
  })

  it("frames only the card the keyboard has reached", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const renderList = (activeKeyboardIndex?: number) => (
      <I18nextProvider i18n={i18n}>
        <NewsList {...makeProps({ activeKeyboardIndex })} />
      </I18nextProvider>
    )
    const frame = (title: string) =>
      screen.getByRole("article", { name: title }).parentElement as HTMLElement

    const { rerender } = render(renderList())
    for (const title of ["Article One", "Article Two", "Article Three"]) {
      expect(frame(title)).not.toHaveClass("ring-2")
    }

    rerender(renderList(1))
    expect(frame("Article One")).not.toHaveClass("ring-2")
    expect(frame("Article Two")).toHaveClass("ring-2")
    expect(frame("Article Three")).not.toHaveClass("ring-2")
  })
})
