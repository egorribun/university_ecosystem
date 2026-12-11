import { useCallback, useMemo, useSyncExternalStore } from "react"

type MediaQueryCallback = (event: MediaQueryListEvent | MediaQueryList) => void

const TRUE_SERVER_SNAPSHOT = () => true
const FALSE_SERVER_SNAPSHOT = () => false

export interface UseMediaQueryOptions {
  /** Value used before the first client render when matchMedia is unavailable. */
  defaultValue?: boolean
}

type MatchMediaResolver = (query: string) => MediaQueryList | null

const getMatchMedia = (): MatchMediaResolver => {
  if (typeof window === "undefined") return () => null
  const matchMedia = window.matchMedia
  if (typeof matchMedia !== "function") return () => null
  return matchMedia.bind(window)
}

export const toMediaQueryList = (query: string): MediaQueryList | null => {
  const matchMedia = getMatchMedia()
  try {
    return matchMedia(query)
  } catch {
    return null
  }
}

class SharedMediaQueryStore {
  private current: boolean
  private readonly listeners = new Set<() => void>()
  private readonly handleChange: MediaQueryCallback

  constructor(
    readonly mediaQueryList: MediaQueryList,
    private readonly onActivate: (store: SharedMediaQueryStore) => void,
    private readonly onEmpty: (store: SharedMediaQueryStore) => void
  ) {
    this.current = mediaQueryList.matches
    this.handleChange = (event) => {
      this.current = event.matches
      for (const listener of this.listeners) listener()
    }
  }

  readonly getSnapshot = (): boolean => this.current

  hasSubscribers(): boolean {
    return this.listeners.size > 0
  }

  subscribe(listener: () => void): () => void {
    const isFirst = this.listeners.size === 0
    this.listeners.add(listener)

    if (isFirst) {
      this.onActivate(this)
      if (typeof this.mediaQueryList.addEventListener === "function") {
        this.mediaQueryList.addEventListener("change", this.handleChange)
      } else if (typeof this.mediaQueryList.addListener === "function") {
        this.mediaQueryList.addListener(this.handleChange)
      }
    }

    // useSyncExternalStore checks the snapshot again after subscribe returns.
    // Refresh the shadow snapshot here so a change between render and listener
    // registration is visible even though no listener could observe that event.
    const currentMatches = this.mediaQueryList.matches
    if (currentMatches !== this.current) {
      this.current = currentMatches
      for (const sub of this.listeners) sub()
    }

    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        if (typeof this.mediaQueryList.removeEventListener === "function") {
          this.mediaQueryList.removeEventListener("change", this.handleChange)
        } else if (typeof this.mediaQueryList.removeListener === "function") {
          this.mediaQueryList.removeListener(this.handleChange)
        }
        this.onEmpty(this)
      }
    }
  }
}

// WeakMap keyed on the active `window.matchMedia` function isolates shared
// registries automatically whenever tests stub or restore `window.matchMedia`.
const sharedStoreRegistry = new WeakMap<
  typeof window.matchMedia,
  Map<string, SharedMediaQueryStore>
>()

function getSharedMediaQueryStore(query: string): SharedMediaQueryStore | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null
  const matchMediaFn = window.matchMedia
  let byQuery = sharedStoreRegistry.get(matchMediaFn)
  if (!byQuery) {
    byQuery = new Map()
    sharedStoreRegistry.set(matchMediaFn, byQuery)
  }
  const existing = byQuery.get(query)
  if (existing && existing.hasSubscribers()) return existing

  const mql = toMediaQueryList(query)
  if (!mql) return null

  const store = new SharedMediaQueryStore(
    mql,
    (active) => {
      if (!byQuery.has(query)) {
        byQuery.set(query, active)
      }
    },
    (inactive) => {
      if (byQuery.get(query) === inactive) {
        byQuery.delete(query)
      }
    }
  )
  return store
}

export default function useMediaQuery(
  query: string,
  { defaultValue = false }: UseMediaQueryOptions = {}
): boolean {
  const sharedStore = useMemo(() => getSharedMediaQueryStore(query), [query])

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!sharedStore) return () => undefined
      // Depend on defaultValue so changing fallback options cleanly re-binds
      // the subscription lifecycle when no other listeners share the entry.
      void defaultValue
      return sharedStore.subscribe(onStoreChange)
    },
    [defaultValue, sharedStore]
  )

  const getSnapshot = useCallback(
    () => (sharedStore ? sharedStore.getSnapshot() : defaultValue),
    [defaultValue, sharedStore]
  )

  const getServerSnapshot = defaultValue ? TRUE_SERVER_SNAPSHOT : FALSE_SERVER_SNAPSHOT

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
