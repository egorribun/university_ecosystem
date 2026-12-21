import { vi } from "vitest"

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"

/** A static `MediaQueryList` whose listener methods are spies; it never fires a change event. */
export function createMediaQueryList(media: string, matches: boolean): MediaQueryList {
  return {
    matches,
    media,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }
}

/** Spies on `window.matchMedia` so only the reduced-motion query matches. */
export function mockReducedMotionMatchMedia() {
  return vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => createMediaQueryList(query, query === REDUCED_MOTION_QUERY))
}

type LegacyMediaQueryListener = (this: MediaQueryList, ev: MediaQueryListEvent) => void

/** A `MediaQueryList` whose listeners really fire; a test drives it through `fireChange`. */
interface ControllableMediaQueryList {
  readonly query: string
  readonly mql: MediaQueryList
  readonly listenerCount: number
  readonly addCount: number
  readonly removeCount: number
  setMatchesSilently: (nextMatches: boolean) => void
  fireChange: (nextMatches: boolean) => void
}

/** A `window.matchMedia` replacement that records the lists it created, per query. */
interface ControllableMatchMediaController {
  readonly matchMedia: (query: string) => MediaQueryList
  readonly totalCalls: number
  callsByQuery: (query: string) => number
  entriesFor: (query: string) => readonly ControllableMediaQueryList[]
  latestFor: (query: string) => ControllableMediaQueryList
}

const createControllableMediaQueryList = (
  query: string,
  initialMatches: boolean,
  mode: "modern" | "legacy"
): ControllableMediaQueryList => {
  let currentMatches = initialMatches
  let addCount = 0
  let removeCount = 0
  const modernListeners = new Set<EventListenerOrEventListenerObject>()
  const legacyListeners = new Set<LegacyMediaQueryListener>()

  const makeChangeEvent = (nextMatches: boolean): MediaQueryListEvent =>
    Object.assign(new Event("change"), {
      matches: nextMatches,
      media: query,
    })

  const invokeModern = (
    listener: EventListenerOrEventListenerObject,
    event: MediaQueryListEvent
  ) => {
    if (typeof listener === "function") {
      listener(event)
    } else {
      listener.handleEvent(event)
    }
  }

  const mql: MediaQueryList = {
    get matches() {
      return currentMatches
    },
    media: query,
    onchange: null,
    addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
      if (type === "change" && listener) {
        addCount += 1
        modernListeners.add(listener)
      }
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
      if (type === "change" && listener) {
        removeCount += 1
        modernListeners.delete(listener)
      }
    },
    addListener(callback: LegacyMediaQueryListener | null) {
      if (callback) {
        addCount += 1
        legacyListeners.add(callback)
      }
    },
    removeListener(callback: LegacyMediaQueryListener | null) {
      if (callback) {
        removeCount += 1
        legacyListeners.delete(callback)
      }
    },
    dispatchEvent(event: Event) {
      const mqlEvent = Object.assign(event, { matches: currentMatches, media: query })
      for (const listener of [...modernListeners]) {
        invokeModern(listener, mqlEvent)
      }
      return true
    },
  }

  if (mode === "legacy") {
    Object.defineProperty(mql, "addEventListener", { value: undefined, configurable: true })
    Object.defineProperty(mql, "removeEventListener", { value: undefined, configurable: true })
  }

  return {
    query,
    mql,
    get listenerCount() {
      return mode === "legacy" ? legacyListeners.size : modernListeners.size
    },
    get addCount() {
      return addCount
    },
    get removeCount() {
      return removeCount
    },
    setMatchesSilently(nextMatches: boolean) {
      currentMatches = nextMatches
    },
    fireChange(nextMatches: boolean) {
      currentMatches = nextMatches
      const event = makeChangeEvent(nextMatches)
      if (mode === "legacy") {
        for (const listener of [...legacyListeners]) {
          listener.call(mql, event)
        }
        return
      }
      for (const listener of [...modernListeners]) {
        invokeModern(listener, event)
      }
    },
  }
}

export const createControllableMatchMedia = (
  initialMatchesByQuery: Record<string, boolean> = {},
  mode: "modern" | "legacy" = "modern"
): ControllableMatchMediaController => {
  let totalCalls = 0
  const callCounts = new Map<string, number>()
  const entriesByQuery = new Map<string, ControllableMediaQueryList[]>()

  const matchMedia = (query: string): MediaQueryList => {
    totalCalls += 1
    callCounts.set(query, (callCounts.get(query) ?? 0) + 1)
    const entry = createControllableMediaQueryList(
      query,
      initialMatchesByQuery[query] ?? false,
      mode
    )
    const list = entriesByQuery.get(query) ?? []
    list.push(entry)
    entriesByQuery.set(query, list)
    return entry.mql
  }

  return {
    matchMedia,
    get totalCalls() {
      return totalCalls
    },
    callsByQuery(query: string) {
      return callCounts.get(query) ?? 0
    },
    entriesFor(query: string) {
      return entriesByQuery.get(query) ?? []
    },
    latestFor(query: string) {
      const list = entriesByQuery.get(query)
      if (!list || list.length === 0) {
        throw new Error(`No MediaQueryList created for query: ${query}`)
      }
      return list[list.length - 1]!
    },
  }
}
