import { useLayoutEffect } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import i18n from "@/i18n/config"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import {
  preferCachedListItems,
  useActiveCacheLanguage,
  useCachedRelatedLists,
} from "../useCachedRelatedLists"

type CachedItem = { id: string; title: string }
type CachedEntry = ReturnType<typeof useCachedRelatedLists<CachedItem>>[number]

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
}

function ActiveLanguageProbe() {
  return <output aria-label="Active language">{useActiveCacheLanguage() ?? "none"}</output>
}

function EntriesProbe({
  root,
  onEntries,
}: {
  root: "news" | "events"
  onEntries: (entries: ReadonlyArray<CachedEntry>) => void
}) {
  const entries = useCachedRelatedLists<CachedItem>(root)
  useLayoutEffect(() => {
    onEntries(entries)
  })
  return <output aria-label="Entry count">{entries.length}</output>
}

function findEntryByKind(entries: ReadonlyArray<CachedEntry>, kind: string) {
  return entries.find(([key]) => {
    const meta = key[2]
    return typeof meta === "object" && meta !== null && Reflect.get(meta, "kind") === kind
  })
}

beforeEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
})

afterEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("useCachedRelatedLists edge guarantees", () => {
  it("prefers matching-language items in first-seen order without duplicating or overwriting the first match", () => {
    const entries: ReadonlyArray<CachedEntry> = [
      [
        ["news", "list", { language: "en" }],
        {
          pages: [
            {
              items: [
                { id: "1", title: "EN 1" },
                { id: "2", title: "EN 2" },
              ],
            },
          ],
        },
      ],
      [
        ["news", "list", { language: "ru" }],
        {
          pages: [
            {
              items: [
                { id: "3", title: "RU 3" },
                { id: "1", title: "RU 1 first" },
              ],
            },
          ],
        },
      ],
      [
        ["news", "list", { language: "ru", page: "alt" }],
        {
          pages: [{ items: [{ id: "1", title: "RU 1 second" }] }],
        },
      ],
    ]

    expect(preferCachedListItems(entries, "ru")).toEqual([
      { id: "1", title: "RU 1 first" },
      { id: "2", title: "EN 2" },
      { id: "3", title: "RU 3" },
    ])

    const stringLanguageEntries: ReadonlyArray<CachedEntry> = [
      [["news", "list", { language: "en" }], { pages: [{ items: [{ id: "1", title: "EN 1" }] }] }],
      [["news", "list", "ru"], { pages: [{ items: [{ id: "1", title: "RU 1 string" }] }] }],
    ]

    expect(preferCachedListItems(stringLanguageEntries, "ru")).toEqual([
      { id: "1", title: "RU 1 string" },
    ])
  })

  it("ignores inactive or invalid language keys and skips missing pages or items safely", () => {
    expect(preferCachedListItems<CachedItem>([], "ru")).toEqual([])

    const missingDataAndPages: ReadonlyArray<CachedEntry> = [
      [["news", "list", null], undefined],
      [["news", "list", 42], {}],
      [
        ["news", "list", { language: 123 }],
        { pages: [{ items: [{ id: "1", title: "Numeric" }] }] },
      ],
      [["news", "list", { language: "ru" }], undefined],
      [["news", "list", { language: "ru" }], {}],
      [
        ["news", "list", { language: "ru" }],
        { pages: [{}, { items: [{ id: "1", title: "RU 1" }] }] },
      ],
    ]

    expect(preferCachedListItems(missingDataAndPages, "ru")).toEqual([{ id: "1", title: "RU 1" }])

    const untaggedAndEmpty: ReadonlyArray<CachedEntry> = [
      [["news", "list", "en"], { pages: [{ items: [{ id: "1", title: "EN 1" }] }] }],
      [["news", "list"], { pages: [{ items: [{ id: "1", title: "Untagged 1" }] }] }],
      [["news", "list", ""], { pages: [{ items: [{ id: "1", title: "Empty 1" }] }] }],
    ]

    expect(preferCachedListItems(untaggedAndEmpty, undefined)).toEqual([{ id: "1", title: "EN 1" }])
    expect(preferCachedListItems(untaggedAndEmpty, "")).toEqual([{ id: "1", title: "EN 1" }])
  })

  it("prefers __ssrLangGetter__ over i18n.language, including empty string, and falls back when undefined", () => {
    const view = render(<ActiveLanguageProbe />)
    try {
      expect(screen.getByLabelText("Active language").textContent).toBe("en")

      vi.stubGlobal("__ssrLangGetter__", () => "ru")
      view.rerender(<ActiveLanguageProbe />)
      expect(screen.getByLabelText("Active language").textContent).toBe("ru")

      vi.stubGlobal("__ssrLangGetter__", () => "")
      view.rerender(<ActiveLanguageProbe />)
      expect(screen.getByLabelText("Active language").textContent).toBe("")

      vi.stubGlobal("__ssrLangGetter__", () => undefined)
      view.rerender(<ActiveLanguageProbe />)
      expect(screen.getByLabelText("Active language").textContent).toBe("en")
    } finally {
      view.unmount()
    }
  })

  it("preserves query entry references when active language has no matching items", () => {
    const client = makeClient()
    const ruData = {
      pages: [{ items: [{ id: "1", title: "RU 1" }] }],
      pageParams: [null],
    }
    client.setQueryData(["news", "list", "ru"], ruData)
    client.setQueryData(["news", "list", "en"], { pages: [{}], pageParams: [null] })

    const snapshots: Array<ReadonlyArray<CachedEntry>> = []
    const view = render(
      <QueryClientProvider client={client}>
        <EntriesProbe
          root="news"
          onEntries={(entries) => {
            snapshots.push(entries)
          }}
        />
      </QueryClientProvider>
    )
    try {
      expect(snapshots).toHaveLength(1)
      const initial = snapshots[0]
      expect(initial?.find(([key]) => key[2] === "ru")?.[1]).toBe(ruData)

      vi.stubGlobal("__ssrLangGetter__", () => "fr")
      view.rerender(
        <QueryClientProvider client={client}>
          <EntriesProbe
            root="news"
            onEntries={(entries) => {
              snapshots.push(entries)
            }}
          />
        </QueryClientProvider>
      )
      expect(snapshots).toHaveLength(2)
      expect(snapshots[1]).toBe(initial)
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("rewrites only non-matching entries with pages, preserves metadata and missing structures, and updates on language change", async () => {
    const client = makeClient()
    const emptyPage = { nextCursor: "c1" }
    const enData = {
      pages: [
        emptyPage,
        {
          nextCursor: "c2",
          items: [
            { id: "1", title: "EN 1" },
            { id: "2", title: "EN 2" },
          ],
        },
      ],
      pageParams: [null, "c1"],
    }
    const enNoPagesData = { pageParams: [null] }
    const ruFirstData = {
      pages: [{ items: [{ id: "1", title: "RU 1 first" }] }],
      pageParams: [null],
    }
    const ruSecondData = {
      pages: [{ items: [{ id: "1", title: "RU 1 second" }] }],
      pageParams: [null],
    }

    client.setQueryData(["news", "list", { language: "en", kind: "pages" }], enData)
    client.getQueryCache().build(client, {
      queryKey: ["news", "list", { language: "en", kind: "missing-data" }],
    })
    client.setQueryData(["news", "list", { language: "en", kind: "missing-pages" }], enNoPagesData)
    client.setQueryData(["news", "list", { language: "ru", kind: "first" }], ruFirstData)
    client.setQueryData(["news", "list", { language: "ru", kind: "second" }], ruSecondData)

    let latestEntries: ReadonlyArray<CachedEntry> = []
    const view = render(
      <QueryClientProvider client={client}>
        <EntriesProbe
          root="news"
          onEntries={(entries) => {
            latestEntries = entries
          }}
        />
      </QueryClientProvider>
    )
    try {
      expect(findEntryByKind(latestEntries, "pages")?.[1]).toBe(enData)
      expect(findEntryByKind(latestEntries, "second")?.[1]?.pages?.[0]?.items).toEqual([
        { id: "1", title: "EN 1" },
      ])

      await act(async () => {
        await i18n.changeLanguage("ru")
      })

      const rewrittenEn = findEntryByKind(latestEntries, "pages")?.[1]
      expect(rewrittenEn).toBeDefined()
      expect(rewrittenEn && Reflect.get(rewrittenEn, "pageParams")).toEqual([null, "c1"])
      expect(rewrittenEn?.pages?.[0]).toBe(emptyPage)
      const secondPage = rewrittenEn?.pages?.[1]
      expect(secondPage && Reflect.get(secondPage, "nextCursor")).toBe("c2")
      expect(secondPage?.items).toEqual([
        { id: "1", title: "RU 1 first" },
        { id: "2", title: "EN 2" },
      ])

      expect(findEntryByKind(latestEntries, "missing-data")?.[1]).toBeUndefined()
      expect(findEntryByKind(latestEntries, "missing-pages")?.[1]).toBe(enNoPagesData)
      expect(findEntryByKind(latestEntries, "first")?.[1]).toBe(ruFirstData)
      expect(findEntryByKind(latestEntries, "second")?.[1]).toBe(ruSecondData)
      expect(findEntryByKind(latestEntries, "second")?.[1]?.pages?.[0]?.items).toEqual([
        { id: "1", title: "RU 1 second" },
      ])
    } finally {
      view.unmount()
      client.clear()
    }
  })
})
