import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"
import type { NewsCardProps } from "@/components/news/NewsCard"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"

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
  const originalIntersectionObserver = window.IntersectionObserver

  beforeEach(() => {
    TrackingIntersectionObserver.instances = []
    window.IntersectionObserver = TrackingIntersectionObserver
  })

  afterEach(() => {
    cleanup()
    window.IntersectionObserver = originalIntersectionObserver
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

  it("renders six initial skeletons and toggles three next-page skeletons only while fetching next page", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const base = makeProps({ isInitialLoading: true })

    const { container, rerender } = render(
      <I18nextProvider i18n={i18n}>
        <NewsList {...base} />
      </I18nextProvider>
    )

    expect(container.querySelectorAll('article[aria-busy="true"]')).toHaveLength(6)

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

    expect(container.querySelectorAll('article[aria-busy="true"]')).toHaveLength(3)
  })

  it("renders next-page skeletons instead of empty state when newsList is empty while fetching next page", () => {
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
    expect(container.querySelectorAll('article[aria-busy="true"]')).toHaveLength(3)
  })

  it("observes the scroll sentinel and invokes fetchNextPage when it intersects", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const fetchNextPage = vi.fn()

    render(
      <I18nextProvider i18n={i18n}>
        <NewsList {...makeProps({ hasNextPage: true, fetchNextPage })} />
      </I18nextProvider>
    )

    for (const observer of TrackingIntersectionObserver.instances) {
      observer.triggerAll(true)
    }
    expect(fetchNextPage).toHaveBeenCalledTimes(1)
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

  it("shows the background refetch indicator bar only when refetching without fetching next page", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const countRefetchBars = () => {
      const region = screen.getByRole("region", { name: enNews.pageTitle })
      return Array.from(region.children).filter(
        (child) => child.getAttribute("aria-hidden") === "true"
      ).length
    }

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <NewsList
          {...makeProps({ isFetching: false, isFetchingNextPage: false, hasNextPage: false })}
        />
      </I18nextProvider>
    )
    expect(countRefetchBars()).toBe(0)

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsList
          {...makeProps({ isFetching: true, isFetchingNextPage: true, hasNextPage: false })}
        />
      </I18nextProvider>
    )
    expect(countRefetchBars()).toBe(0)

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsList
          {...makeProps({ isFetching: true, isFetchingNextPage: false, hasNextPage: false })}
        />
      </I18nextProvider>
    )
    expect(countRefetchBars()).toBe(1)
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
})
