import { useCallback, useMemo, useSyncExternalStore } from "react"

type MediaQueryCallback = (event: MediaQueryListEvent | MediaQueryList) => void

const FALSE_SERVER_SNAPSHOT = () => false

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
    // Readers compare the snapshot, so an unchanged one renders nothing.
    this.current = this.mediaQueryList.matches
    for (const sub of this.listeners) sub()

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
  // Only a subscribed store is registered; the last one to leave removes it.
  if (existing) return existing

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

export default function useMediaQuery(query: string): boolean {
  const sharedStore = useMemo(() => getSharedMediaQueryStore(query), [query])

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!sharedStore) return () => undefined
      return sharedStore.subscribe(onStoreChange)
    },
    [sharedStore]
  )

  const getSnapshot = useCallback(
    () => (sharedStore ? sharedStore.getSnapshot() : false),
    [sharedStore]
  )

  return useSyncExternalStore(subscribe, getSnapshot, FALSE_SERVER_SNAPSHOT)
}
