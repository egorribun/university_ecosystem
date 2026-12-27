import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { eventsListQueryKey, useEventNavigation } from "@/api/hooks/events"
import { newsListQueryKey } from "@/api/hooks/news"
import type { NewsItem } from "@/api/news"
import i18n from "@/i18n/config"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import type { Event } from "@/types/Event"
import { useArticleNavigation } from "../useArticleNavigation"
import { preferCachedListItems, useCachedRelatedLists } from "../useCachedRelatedLists"
import { useRelatedEvents } from "../useRelatedEvents"
import { useRelatedNews } from "../useRelatedNews"

function makeNews(id: string, title: string, content = "Lecture and exam schedule"): NewsItem {
  return {
    id,
    title,
    content,
    created_at: "2026-01-01T00:00:00Z",
  }
}

function makeEvent(id: string, title: string, eventType = "lecture"): Event {
  return {
    id,
    title,
    created_at: "2026-01-01T00:00:00Z",
    created_by: "organizer-1",
    starts_at: "2026-02-01T09:00:00Z",
    ends_at: "2026-02-01T11:00:00Z",
    is_active: true,
    event_type: eventType,
  }
}

const enNewsItems = () => [
  makeNews("a", "News A"),
  makeNews("b", "News B"),
  makeNews("c", "News C"),
]

const ruNewsItems = () => [
  makeNews("a", "Новость А"),
  makeNews("b", "Новость Б"),
  makeNews("c", "Новость В"),
]

const enEventItems = () => [
  makeEvent("a", "Event A"),
  makeEvent("b", "Event B"),
  makeEvent("c", "Event C"),
]

const ruEventItems = () => [
  makeEvent("a", "Событие А"),
  makeEvent("b", "Событие Б"),
  makeEvent("c", "Событие В"),
]

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false },
    },
  })
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
  }
}

function seedPages<T>(client: QueryClient, key: readonly unknown[], items: T[]) {
  client.setQueryData(key, {
    pages: [{ items }],
    pageParams: [null],
  })
}

function summarizeRelated<T extends { id: string; title: string }>(items: ReadonlyArray<T>) {
  return items.map((item) => ({ id: item.id, title: item.title }))
}

function SsrProbe() {
  const articleNav = useArticleNavigation("b")
  const eventNav = useEventNavigation("b")
  const relatedNews = useRelatedNews("b", "education", 3)
  const relatedEvents = useRelatedEvents("b", "lecture", 3)
  return (
    <output>
      {articleNav.prevTitle}|{articleNav.nextTitle}|{eventNav.prevTitle}|{eventNav.nextTitle}|
      {relatedNews.map((item) => item.title).join(",")}|
      {relatedEvents.map((item) => item.title).join(",")}
    </output>
  )
}

describe("cached news and events lists language selection", () => {
  let queryClient: QueryClient

  beforeEach(async () => {
    queryClient = makeClient()
    localStorage.clear()
    acceptBrowserSessionGeneration()
    globalThis.__ssrLangGetter__ = undefined
    await i18n.changeLanguage("en")
  })

  afterEach(async () => {
    cleanup()
    queryClient.clear()
    globalThis.__ssrLangGetter__ = undefined
    localStorage.clear()
    acceptBrowserSessionGeneration()
    vi.unstubAllGlobals()
    await i18n.changeLanguage("en")
  })

  describe("active language ru when en is cached before ru", () => {
    beforeEach(async () => {
      seedPages(queryClient, newsListQueryKey({ language: "en", limit: 12 }), enNewsItems())
      seedPages(queryClient, newsListQueryKey({ language: "ru", limit: 12 }), ruNewsItems())
      seedPages(queryClient, eventsListQueryKey({ language: "en" }), enEventItems())
      seedPages(queryClient, eventsListQueryKey({ language: "ru" }), ruEventItems())
      await i18n.changeLanguage("ru")
    })

    it("selects Russian titles in useArticleNavigation", () => {
      const { result } = renderHook(() => useArticleNavigation("b"), {
        wrapper: makeWrapper(queryClient),
      })

      expect(result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Новость А",
        nextTitle: "Новость В",
      })
    })

    it("selects Russian titles in useEventNavigation", () => {
      const { result } = renderHook(() => useEventNavigation("b"), {
        wrapper: makeWrapper(queryClient),
      })

      expect(result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Событие А",
        nextTitle: "Событие В",
      })
    })

    it("selects Russian titles in useRelatedNews", () => {
      const { result } = renderHook(() => useRelatedNews("b", "education", 3), {
        wrapper: makeWrapper(queryClient),
      })

      expect(summarizeRelated(result.current)).toEqual([
        { id: "a", title: "Новость А" },
        { id: "c", title: "Новость В" },
      ])
    })

    it("selects Russian titles in useRelatedEvents", () => {
      const { result } = renderHook(() => useRelatedEvents("b", "lecture", 3), {
        wrapper: makeWrapper(queryClient),
      })

      expect(summarizeRelated(result.current)).toEqual([
        { id: "a", title: "Событие А" },
        { id: "c", title: "Событие В" },
      ])
    })

    it("exposes Russian titles first through useCachedRelatedLists", () => {
      const { result } = renderHook(() => useCachedRelatedLists<NewsItem>("news"), {
        wrapper: makeWrapper(queryClient),
      })

      const items = result.current.flatMap(
        ([, data]) => data?.pages?.flatMap((page) => page.items ?? []) ?? []
      )
      const firstTitle = (id: string) => items.find((item) => item.id === id)?.title

      expect([firstTitle("a"), firstTitle("b"), firstTitle("c")]).toEqual([
        "Новость А",
        "Новость Б",
        "Новость В",
      ])
    })
  })

  describe("partial overlap preserves original order and full ID set", () => {
    beforeEach(async () => {
      seedPages(queryClient, newsListQueryKey({ language: "en", limit: 12 }), enNewsItems())
      seedPages(queryClient, newsListQueryKey({ language: "ru", limit: 12 }), [
        makeNews("b", "Новость Б"),
        makeNews("c", "Новость В"),
      ])
      seedPages(queryClient, eventsListQueryKey({ language: "en" }), enEventItems())
      seedPages(queryClient, eventsListQueryKey({ language: "ru" }), [
        makeEvent("b", "Событие Б"),
        makeEvent("c", "Событие В"),
      ])
      await i18n.changeLanguage("ru")
    })

    it("falls back to English for missing prev item while keeping Russian next item in navigation hooks", () => {
      const wrapper = makeWrapper(queryClient)
      const articleNav = renderHook(() => useArticleNavigation("b"), { wrapper })
      const eventNav = renderHook(() => useEventNavigation("b"), { wrapper })

      expect(articleNav.result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "News A",
        nextTitle: "Новость В",
      })
      expect(eventNav.result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Event A",
        nextTitle: "Событие В",
      })
    })

    it("falls back to English for missing items while preserving order in related hooks", () => {
      const wrapper = makeWrapper(queryClient)
      const relatedNews = renderHook(() => useRelatedNews("b", "education", 3), { wrapper })
      const relatedEvents = renderHook(() => useRelatedEvents("b", "lecture", 3), { wrapper })

      expect(summarizeRelated(relatedNews.result.current)).toEqual([
        { id: "a", title: "News A" },
        { id: "c", title: "Новость В" },
      ])
      expect(summarizeRelated(relatedEvents.result.current)).toEqual([
        { id: "a", title: "Event A" },
        { id: "c", title: "Событие В" },
      ])
    })
  })

  it("updates titles reactively when switching language from ru to en and back to ru", async () => {
    seedPages(queryClient, newsListQueryKey({ language: "en", limit: 12 }), enNewsItems())
    seedPages(queryClient, newsListQueryKey({ language: "ru", limit: 12 }), ruNewsItems())
    seedPages(queryClient, eventsListQueryKey({ language: "en" }), enEventItems())
    seedPages(queryClient, eventsListQueryKey({ language: "ru" }), ruEventItems())
    await i18n.changeLanguage("ru")

    const wrapper = makeWrapper(queryClient)
    const { result } = renderHook(
      () => ({
        articleNav: useArticleNavigation("b"),
        eventNav: useEventNavigation("b"),
        relatedNews: useRelatedNews("b", "education", 3),
        relatedEvents: useRelatedEvents("b", "lecture", 3),
      }),
      { wrapper }
    )

    expect(result.current.articleNav.prevTitle).toBe("Новость А")
    expect(result.current.eventNav.prevTitle).toBe("Событие А")
    expect(summarizeRelated(result.current.relatedNews)).toEqual([
      { id: "a", title: "Новость А" },
      { id: "c", title: "Новость В" },
    ])
    expect(summarizeRelated(result.current.relatedEvents)).toEqual([
      { id: "a", title: "Событие А" },
      { id: "c", title: "Событие В" },
    ])

    await act(async () => {
      await i18n.changeLanguage("en")
    })

    expect(result.current.articleNav).toEqual({
      prevId: "a",
      nextId: "c",
      prevTitle: "News A",
      nextTitle: "News C",
    })
    expect(result.current.eventNav).toEqual({
      prevId: "a",
      nextId: "c",
      prevTitle: "Event A",
      nextTitle: "Event C",
    })
    expect(summarizeRelated(result.current.relatedNews)).toEqual([
      { id: "a", title: "News A" },
      { id: "c", title: "News C" },
    ])
    expect(summarizeRelated(result.current.relatedEvents)).toEqual([
      { id: "a", title: "Event A" },
      { id: "c", title: "Event C" },
    ])

    await act(async () => {
      await i18n.changeLanguage("ru")
    })

    expect(result.current.articleNav).toEqual({
      prevId: "a",
      nextId: "c",
      prevTitle: "Новость А",
      nextTitle: "Новость В",
    })
    expect(result.current.eventNav).toEqual({
      prevId: "a",
      nextId: "c",
      prevTitle: "Событие А",
      nextTitle: "Событие В",
    })
    expect(summarizeRelated(result.current.relatedNews)).toEqual([
      { id: "a", title: "Новость А" },
      { id: "c", title: "Новость В" },
    ])
    expect(summarizeRelated(result.current.relatedEvents)).toEqual([
      { id: "a", title: "Событие А" },
      { id: "c", title: "Событие В" },
    ])
  })

  it("uses globalThis.__ssrLangGetter__ during SSR even when i18n.language is en", () => {
    seedPages(queryClient, newsListQueryKey({ language: "en", limit: 12 }), enNewsItems())
    seedPages(queryClient, newsListQueryKey({ language: "ru", limit: 12 }), ruNewsItems())
    seedPages(queryClient, eventsListQueryKey({ language: "en" }), enEventItems())
    seedPages(queryClient, eventsListQueryKey({ language: "ru" }), ruEventItems())
    expect(i18n.language).toBe("en")

    vi.stubGlobal("window", undefined)
    vi.stubGlobal("localStorage", undefined)
    globalThis.__ssrLangGetter__ = () => "ru"

    let markup: string
    try {
      markup = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <QueryClientProvider client={queryClient}>
            <SsrProbe />
          </QueryClientProvider>
        </I18nextProvider>
      )
    } finally {
      vi.unstubAllGlobals()
    }

    expect(markup).toBe(
      "<output>Новость А|Новость В|Событие А|Событие В|Новость А,Новость В|Событие А,Событие В</output>"
    )
  })

  describe("edge cases via public hooks", () => {
    it("matches string language keys alongside fallback string keys", async () => {
      seedPages(queryClient, ["news", "list", "en"], enNewsItems())
      seedPages(queryClient, ["news", "list", "ru"], ruNewsItems())
      seedPages(queryClient, ["events", "list", "en"], enEventItems())
      seedPages(queryClient, ["events", "list", "ru"], ruEventItems())
      await i18n.changeLanguage("ru")

      const wrapper = makeWrapper(queryClient)
      expect(renderHook(() => useArticleNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Новость А",
        nextTitle: "Новость В",
      })
      expect(renderHook(() => useEventNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Событие А",
        nextTitle: "Событие В",
      })
      expect(
        summarizeRelated(
          renderHook(() => useRelatedNews("b", "education", 3), { wrapper }).result.current
        )
      ).toEqual([
        { id: "a", title: "Новость А" },
        { id: "c", title: "Новость В" },
      ])
      expect(
        summarizeRelated(
          renderHook(() => useRelatedEvents("b", "lecture", 3), { wrapper }).result.current
        )
      ).toEqual([
        { id: "a", title: "Событие А" },
        { id: "c", title: "Событие В" },
      ])
    })

    it("handles non-language object keys, non-string languages, and keys without a third segment", async () => {
      seedPages(queryClient, ["news", "list", { limit: 12 }], enNewsItems())
      seedPages(
        queryClient,
        ["news", "list", { language: 42 }],
        [makeNews("a", "Numeric A"), makeNews("b", "Numeric B"), makeNews("c", "Numeric C")]
      )
      seedPages(queryClient, ["news", "list"], [makeNews("d", "Short D")])
      seedPages(queryClient, ["events", "list", { limit: 12 }], enEventItems())
      seedPages(
        queryClient,
        ["events", "list", { language: 42 }],
        [
          makeEvent("a", "Numeric Event A"),
          makeEvent("b", "Numeric Event B"),
          makeEvent("c", "Numeric Event C"),
        ]
      )
      seedPages(queryClient, ["events", "list"], [makeEvent("d", "Short Event D")])
      await i18n.changeLanguage("ru")

      const wrapper = makeWrapper(queryClient)
      expect(renderHook(() => useArticleNavigation("c"), { wrapper }).result.current).toEqual({
        prevId: "b",
        nextId: "d",
        prevTitle: "News B",
        nextTitle: "Short D",
      })
      expect(renderHook(() => useEventNavigation("c"), { wrapper }).result.current).toEqual({
        prevId: "b",
        nextId: "d",
        prevTitle: "Event B",
        nextTitle: "Short Event D",
      })

      act(() => {
        seedPages(queryClient, newsListQueryKey({ language: "ru", limit: 12 }), ruNewsItems())
        seedPages(queryClient, eventsListQueryKey({ language: "ru" }), ruEventItems())
      })

      expect(renderHook(() => useArticleNavigation("c"), { wrapper }).result.current).toEqual({
        prevId: "b",
        nextId: "d",
        prevTitle: "Новость Б",
        nextTitle: "Short D",
      })
      expect(renderHook(() => useEventNavigation("c"), { wrapper }).result.current).toEqual({
        prevId: "b",
        nextId: "d",
        prevTitle: "Событие Б",
        nextTitle: "Short Event D",
      })
    })

    it("handles empty cache and cached pages without items", async () => {
      await i18n.changeLanguage("ru")
      const wrapper = makeWrapper(queryClient)

      expect(renderHook(() => useArticleNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: null,
        nextId: null,
        prevTitle: null,
        nextTitle: null,
      })
      expect(renderHook(() => useEventNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: null,
        nextId: null,
        prevTitle: null,
        nextTitle: null,
      })
      expect(
        renderHook(() => useRelatedNews("b", "education", 3), { wrapper }).result.current
      ).toEqual([])
      expect(
        renderHook(() => useRelatedEvents("b", "lecture", 3), { wrapper }).result.current
      ).toEqual([])

      act(() => {
        queryClient.setQueryData(newsListQueryKey({ language: "en", limit: 12 }), {})
        queryClient.setQueryData(["news", "list", "de"], { pages: [{}, { items: undefined }] })
        queryClient.setQueryData(eventsListQueryKey({ language: "en" }), {})
        queryClient.setQueryData(["events", "list", "de"], { pages: [{}, { items: undefined }] })
      })

      expect(renderHook(() => useArticleNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: null,
        nextId: null,
        prevTitle: null,
        nextTitle: null,
      })
      expect(renderHook(() => useEventNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: null,
        nextId: null,
        prevTitle: null,
        nextTitle: null,
      })
      expect(
        renderHook(() => useRelatedNews("b", "education", 3), { wrapper }).result.current
      ).toEqual([])
      expect(
        renderHook(() => useRelatedEvents("b", "lecture", 3), { wrapper }).result.current
      ).toEqual([])

      act(() => {
        seedPages(queryClient, newsListQueryKey({ language: "ru", limit: 12 }), ruNewsItems())
        seedPages(queryClient, eventsListQueryKey({ language: "ru" }), ruEventItems())
      })

      expect(renderHook(() => useArticleNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Новость А",
        nextTitle: "Новость В",
      })
      expect(renderHook(() => useEventNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Событие А",
        nextTitle: "Событие В",
      })
    })

    it("preserves fallback items when only a non-matching language is cached", async () => {
      seedPages(queryClient, newsListQueryKey({ language: "de", limit: 12 }), [
        makeNews("a", "Nachricht A"),
        makeNews("b", "Nachricht B"),
        makeNews("c", "Nachricht C"),
      ])
      seedPages(queryClient, eventsListQueryKey({ language: "de" }), [
        makeEvent("a", "Termin A"),
        makeEvent("b", "Termin B"),
        makeEvent("c", "Termin C"),
      ])
      await i18n.changeLanguage("ru")

      const wrapper = makeWrapper(queryClient)
      expect(renderHook(() => useArticleNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Nachricht A",
        nextTitle: "Nachricht C",
      })
      expect(renderHook(() => useEventNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Termin A",
        nextTitle: "Termin C",
      })
      expect(
        summarizeRelated(
          renderHook(() => useRelatedNews("b", "education", 3), { wrapper }).result.current
        )
      ).toEqual([
        { id: "a", title: "Nachricht A" },
        { id: "c", title: "Nachricht C" },
      ])
      expect(
        summarizeRelated(
          renderHook(() => useRelatedEvents("b", "lecture", 3), { wrapper }).result.current
        )
      ).toEqual([
        { id: "a", title: "Termin A" },
        { id: "c", title: "Termin C" },
      ])
    })

    it("preserves fallback items and appends disjoint active-language items", async () => {
      seedPages(queryClient, newsListQueryKey({ language: "en", limit: 12 }), enNewsItems())
      seedPages(queryClient, newsListQueryKey({ language: "ru", limit: 12 }), [
        makeNews("x", "Новость Х"),
      ])
      seedPages(queryClient, eventsListQueryKey({ language: "en" }), enEventItems())
      seedPages(queryClient, eventsListQueryKey({ language: "ru" }), [makeEvent("x", "Событие Х")])
      await i18n.changeLanguage("ru")

      const wrapper = makeWrapper(queryClient)
      expect(renderHook(() => useArticleNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "News A",
        nextTitle: "News C",
      })
      expect(renderHook(() => useArticleNavigation("c"), { wrapper }).result.current).toEqual({
        prevId: "b",
        nextId: "x",
        prevTitle: "News B",
        nextTitle: "Новость Х",
      })
      expect(renderHook(() => useEventNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Event A",
        nextTitle: "Event C",
      })
      expect(renderHook(() => useEventNavigation("c"), { wrapper }).result.current).toEqual({
        prevId: "b",
        nextId: "x",
        prevTitle: "Event B",
        nextTitle: "Событие Х",
      })
      expect(
        summarizeRelated(
          renderHook(() => useRelatedNews("b", "education", 3), { wrapper }).result.current
        )
      ).toEqual([
        { id: "a", title: "News A" },
        { id: "c", title: "News C" },
        { id: "x", title: "Новость Х" },
      ])
      expect(
        summarizeRelated(
          renderHook(() => useRelatedEvents("b", "lecture", 3), { wrapper }).result.current
        )
      ).toEqual([
        { id: "a", title: "Event A" },
        { id: "c", title: "Event C" },
        { id: "x", title: "Событие Х" },
      ])
    })

    it("keeps the first duplicate inside a list while letting the active language override fallback", async () => {
      seedPages(queryClient, newsListQueryKey({ language: "en", limit: 12 }), [
        makeNews("a", "News A First"),
        makeNews("a", "News A Second"),
        makeNews("b", "News B"),
        makeNews("c", "News C"),
      ])
      seedPages(queryClient, newsListQueryKey({ language: "ru", limit: 12 }), [
        makeNews("a", "Новость А первая"),
        makeNews("a", "Новость А вторая"),
        makeNews("b", "Новость Б"),
        makeNews("c", "Новость В"),
      ])
      seedPages(queryClient, eventsListQueryKey({ language: "en" }), [
        makeEvent("a", "Event A First"),
        makeEvent("a", "Event A Second"),
        makeEvent("b", "Event B"),
        makeEvent("c", "Event C"),
      ])
      seedPages(queryClient, eventsListQueryKey({ language: "ru" }), [
        makeEvent("a", "Событие А первое"),
        makeEvent("a", "Событие А второе"),
        makeEvent("b", "Событие Б"),
        makeEvent("c", "Событие В"),
      ])
      await i18n.changeLanguage("ru")

      const wrapper = makeWrapper(queryClient)
      const { result } = renderHook(
        () => ({
          articleNav: useArticleNavigation("b"),
          eventNav: useEventNavigation("b"),
          relatedNews: useRelatedNews("b", "education", 3),
          relatedEvents: useRelatedEvents("b", "lecture", 3),
        }),
        { wrapper }
      )

      expect(result.current.articleNav).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Новость А первая",
        nextTitle: "Новость В",
      })
      expect(result.current.eventNav).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Событие А первое",
        nextTitle: "Событие В",
      })
      expect(summarizeRelated(result.current.relatedNews)).toEqual([
        { id: "a", title: "Новость А первая" },
        { id: "c", title: "Новость В" },
      ])
      expect(summarizeRelated(result.current.relatedEvents)).toEqual([
        { id: "a", title: "Событие А первое" },
        { id: "c", title: "Событие В" },
      ])

      await act(async () => {
        await i18n.changeLanguage("en")
      })

      expect(result.current.articleNav).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "News A First",
        nextTitle: "News C",
      })
      expect(result.current.eventNav).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Event A First",
        nextTitle: "Event C",
      })
      expect(summarizeRelated(result.current.relatedNews)).toEqual([
        { id: "a", title: "News A First" },
        { id: "c", title: "News C" },
      ])
      expect(summarizeRelated(result.current.relatedEvents)).toEqual([
        { id: "a", title: "Event A First" },
        { id: "c", title: "Event C" },
      ])
    })

    it("keeps original order and first-seen titles when preferCachedListItems has no active language", () => {
      const ordered = preferCachedListItems(
        [
          [newsListQueryKey({ language: "en", limit: 12 }), { pages: [{ items: enNewsItems() }] }],
          [newsListQueryKey({ language: "ru", limit: 12 }), { pages: [{ items: ruNewsItems() }] }],
        ],
        undefined
      )

      expect(summarizeRelated(ordered)).toEqual([
        { id: "a", title: "News A" },
        { id: "b", title: "News B" },
        { id: "c", title: "News C" },
      ])
    })

    it("handles active-language entries without pages or items alongside a fallback list", async () => {
      seedPages(queryClient, newsListQueryKey({ language: "en", limit: 12 }), enNewsItems())
      queryClient.setQueryData(["news", "list", "ru"], {})
      queryClient.setQueryData(newsListQueryKey({ language: "ru", limit: 12 }), { pages: [{}] })
      seedPages(queryClient, eventsListQueryKey({ language: "en" }), enEventItems())
      queryClient.setQueryData(["events", "list", "ru"], {})
      queryClient.setQueryData(eventsListQueryKey({ language: "ru" }), { pages: [{}] })
      await i18n.changeLanguage("ru")

      const wrapper = makeWrapper(queryClient)
      expect(renderHook(() => useArticleNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "News A",
        nextTitle: "News C",
      })
      expect(renderHook(() => useEventNavigation("b"), { wrapper }).result.current).toEqual({
        prevId: "a",
        nextId: "c",
        prevTitle: "Event A",
        nextTitle: "Event C",
      })
      expect(
        summarizeRelated(
          renderHook(() => useRelatedNews("b", "education", 3), { wrapper }).result.current
        )
      ).toEqual([
        { id: "a", title: "News A" },
        { id: "c", title: "News C" },
      ])
      expect(
        summarizeRelated(
          renderHook(() => useRelatedEvents("b", "lecture", 3), { wrapper }).result.current
        )
      ).toEqual([
        { id: "a", title: "Event A" },
        { id: "c", title: "Event C" },
      ])
    })
  })
})
