import { useMemo, useSyncExternalStore } from "react"
import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { isCurrentBrowserSession, subscribeSessionIdentity } from "@/stores/sessionEpoch"

type CachedListPages<T> = { pages?: Array<{ items?: T[] }> }
type CachedListEntry<T> = readonly [QueryKey, CachedListPages<T> | undefined]

export function getCachedListQueryLanguage(queryKey: QueryKey): string | undefined {
  const meta = queryKey[2]
  if (typeof meta === "string") return meta
  if (typeof meta === "object" && meta !== null) {
    const language = Reflect.get(meta, "language")
    return typeof language === "string" ? language : undefined
  }
  return undefined
}

function collectPreferredItems<T extends { id: string }>(
  queries: ReadonlyArray<CachedListEntry<T>>,
  activeLanguage: string | undefined
): Map<string, T> {
  const preferredById = new Map<string, T>()
  if (!activeLanguage) return preferredById
  for (const [queryKey, data] of queries) {
    if (getCachedListQueryLanguage(queryKey) !== activeLanguage) continue
    for (const page of data?.pages ?? []) {
      for (const item of page.items ?? []) {
        if (!preferredById.has(item.id)) preferredById.set(item.id, item)
      }
    }
  }
  return preferredById
}

export function preferCachedListItems<T extends { id: string }>(
  queries: ReadonlyArray<CachedListEntry<T>>,
  activeLanguage: string | undefined
): T[] {
  const preferredById = collectPreferredItems(queries, activeLanguage)
  const seen = new Set<string>()
  const ordered: T[] = []
  for (const [, data] of queries) {
    for (const page of data?.pages ?? []) {
      for (const item of page.items ?? []) {
        if (!seen.has(item.id)) {
          seen.add(item.id)
          ordered.push(preferredById.get(item.id) ?? item)
        }
      }
    }
  }
  return ordered
}

export function useActiveCacheLanguage(): string | undefined {
  const { i18n: activeI18n } = useTranslation()
  return globalThis.__ssrLangGetter__?.() ?? activeI18n?.language
}

function preferQueryEntries<T extends { id: string }>(
  queries: ReadonlyArray<CachedListEntry<T>>,
  activeLanguage: string | undefined
): ReadonlyArray<CachedListEntry<T>> {
  const preferredById = collectPreferredItems(queries, activeLanguage)
  if (preferredById.size === 0) return queries
  return queries.map(([queryKey, data]) => {
    if (getCachedListQueryLanguage(queryKey) === activeLanguage || !data?.pages) {
      return [queryKey, data] as const
    }
    return [
      queryKey,
      {
        ...data,
        pages: data.pages.map((page) =>
          page.items
            ? { ...page, items: page.items.map((item) => preferredById.get(item.id) ?? item) }
            : page
        ),
      },
    ] as const
  })
}

// The mutable snapshot belongs to this external store, not a render closure.
function createCachedRelatedListsStore<T>(queryClient: QueryClient, root: "news" | "events") {
  const read = () =>
    queryClient.getQueriesData<CachedListPages<T>>({
      queryKey: [root, "list"],
    })
  const empty: ReturnType<typeof read> = []
  let snapshot = empty
  const getSnapshot = () => {
    if (typeof window !== "undefined" && !isCurrentBrowserSession()) {
      snapshot = empty
      return snapshot
    }
    const next = read()
    const unchanged =
      next.length === snapshot.length &&
      next.every(([key, data], index) => {
        const previous = snapshot[index]
        return previous?.[0] === key && previous[1] === data
      })
    if (!unchanged) snapshot = next
    return snapshot
  }
  const subscribe = (listener: () => void) => {
    const stopCache = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey
      if (key[0] === root && key[1] === "list") listener()
    })
    const stopSession = subscribeSessionIdentity(listener)
    return () => {
      stopCache()
      stopSession()
    }
  }
  return { getSnapshot, subscribe }
}

/** Read-only cache observer: never starts a request or creates a query. */
export function useCachedRelatedLists<T extends { id: string }>(root: "news" | "events") {
  const queryClient = useQueryClient()
  const activeLanguage = useActiveCacheLanguage()
  const store = useMemo(
    () => createCachedRelatedListsStore<T>(queryClient, root),
    [queryClient, root]
  )
  const queries = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return useMemo(() => preferQueryEntries(queries, activeLanguage), [queries, activeLanguage])
}
