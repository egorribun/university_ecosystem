export interface RefCountedSubscription {
  subscribe: (listener: () => void) => () => void
  notify: () => void
}

/** Lazily starts an external subscription on first listener and tears it down on the last. */
export function createRefCountedSubscription(
  start: () => (() => void) | null
): RefCountedSubscription {
  let cleanup: (() => void) | null = null
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const listener of listeners) listener()
  }

  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    if (cleanup === null) {
      cleanup = start()
    }
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && cleanup !== null) {
        const teardown = cleanup
        cleanup = null
        teardown()
      }
    }
  }

  return { subscribe, notify }
}
