import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from "react"

interface OverlayState {
  blurred: boolean
  scrollLocked: boolean
}

type OverlayMap = Map<string, OverlayState>

type ScrollBehaviorOption = "auto" | "smooth"

interface AppShellContextValue {
  setOverlayState: (id: string, state: OverlayState | null) => void
  scrollToTop: (behavior?: ScrollBehaviorOption) => void
  markScrollSnapshot: () => void
  restoreScrollIfNeeded: () => void
}

const AppShellContext = createContext<AppShellContextValue | undefined>(undefined)

const isBrowser = () => typeof window !== "undefined"

const prefersReducedMotionGlobal = () => {
  if (!isBrowser() || typeof window.matchMedia !== "function") return false
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches
  } catch {
    return false
  }
}

const getScrollRoot = (): HTMLElement | null => {
  if (!isBrowser()) return null
  const candidates: (Element | Document | null | undefined)[] = [
    document.querySelector("[data-scroll-root]"),
    document.querySelector("main[role='main']"),
    document.querySelector("main"),
    document.getElementById("scroll-root"),
    document.querySelector("#root"),
    (document as unknown as { scrollingElement?: Element }).scrollingElement,
    document.documentElement,
    document.body,
  ]

  for (const candidate of candidates) {
    if (!candidate) continue
    const element = candidate as HTMLElement
    const overflowY = window.getComputedStyle(element).overflowY
    const scrollable =
      (overflowY === "auto" || overflowY === "scroll") &&
      element.scrollHeight > element.clientHeight
    if (scrollable) return element
  }

  return (document.scrollingElement || document.documentElement || null) as HTMLElement | null
}

const smoothScrollToTop = (
  target: HTMLElement,
  behavior: ScrollBehaviorOption,
  trackFrame?: (frame: number | null) => void
) => {
  if (behavior === "auto") {
    try {
      target.scrollTo({ top: 0, behavior: "auto" })
    } catch {
      target.scrollTop = 0
    }
    trackFrame?.(null)
    return
  }

  try {
    target.scrollTo({ top: 0, behavior: "smooth" })
    trackFrame?.(null)
  } catch {
    const start = target.scrollTop
    const duration = 420
    let startTimestamp = 0
    const step = (timestamp: number) => {
      if (!startTimestamp) startTimestamp = timestamp
      const progress = Math.min(1, (timestamp - startTimestamp) / duration)
      const eased = 1 - Math.pow(1 - progress, 3)
      target.scrollTop = Math.round(start * (1 - eased))
      if (progress < 1) {
        trackFrame?.(requestAnimationFrame(step))
      } else {
        trackFrame?.(null)
      }
    }
    trackFrame?.(requestAnimationFrame(step))
  }
}

const markScrollTopNext = () => {
  try {
    window.sessionStorage.setItem("__scrollTopNext", "1")
  } catch {
    /* noop */
  }
}

const consumeScrollTopNext = (): boolean => {
  if (!isBrowser()) return false
  try {
    const value = window.sessionStorage.getItem("__scrollTopNext")
    if (value === "1") {
      window.sessionStorage.removeItem("__scrollTopNext")
      return true
    }
  } catch {
    return false
  }
  return false
}

export const AppShellProvider = ({ children }: PropsWithChildren) => {
  const overlaysRef = useRef<OverlayMap>(new Map())
  const previousOverflowRef = useRef<string>("")
  const scrollLockActiveRef = useRef(false)
  const pendingScrollFrameRef = useRef<number | null>(null)

  const [overlayStatus, setOverlayStatus] = useState({ blurred: false, scrollLocked: false })

  useEffect(() => {
    const { blurred, scrollLocked } = overlayStatus

    if (blurred) {
      document.body.classList.add("blurred")
    } else {
      document.body.classList.remove("blurred")
    }

    if (scrollLocked && !scrollLockActiveRef.current) {
      previousOverflowRef.current = document.body.style.overflow
      scrollLockActiveRef.current = true
      document.body.style.overflow = "hidden"
    } else if (!scrollLocked && scrollLockActiveRef.current) {
      document.body.style.overflow = previousOverflowRef.current || ""
      scrollLockActiveRef.current = false
    }
  }, [overlayStatus])

  const setOverlayState = useCallback((id: string, state: OverlayState | null) => {
    const map = overlaysRef.current
    if (state) {
      map.set(id, state)
    } else {
      map.delete(id)
    }

    const values = Array.from(map.values())
    const nextBlurred = values.some((s) => s.blurred)
    const nextScrollLocked = values.some((s) => s.scrollLocked)
    setOverlayStatus((prev) =>
      prev.blurred === nextBlurred && prev.scrollLocked === nextScrollLocked
        ? prev
        : { blurred: nextBlurred, scrollLocked: nextScrollLocked }
    )
  }, [])

  const cancelPendingScrollFrame = useCallback(() => {
    if (pendingScrollFrameRef.current === null) return
    cancelAnimationFrame(pendingScrollFrameRef.current)
    pendingScrollFrameRef.current = null
  }, [])

  useEffect(
    () => () => {
      cancelPendingScrollFrame()
      document.body.classList.remove("blurred")
      if (scrollLockActiveRef.current) {
        document.body.style.overflow = previousOverflowRef.current || ""
        scrollLockActiveRef.current = false
      }
    },
    [cancelPendingScrollFrame]
  )

  const scrollToTop = useCallback(
    (behavior?: ScrollBehaviorOption) => {
      const target = getScrollRoot()
      if (!target) return
      cancelPendingScrollFrame()
      const resolvedBehavior = behavior ?? (prefersReducedMotionGlobal() ? "auto" : "smooth")
      smoothScrollToTop(target, resolvedBehavior, (frame) => {
        pendingScrollFrameRef.current = frame
      })
    },
    [cancelPendingScrollFrame]
  )

  const markScrollSnapshot = useCallback(() => {
    const target = getScrollRoot()
    if (!target) return
    const nearBottom = target.scrollTop + target.clientHeight >= target.scrollHeight - 24
    if (nearBottom) {
      markScrollTopNext()
    }
  }, [])

  const restoreScrollIfNeeded = useCallback(() => {
    if (!consumeScrollTopNext()) return
    const target = getScrollRoot()
    if (!target) return
    cancelPendingScrollFrame()
    pendingScrollFrameRef.current = requestAnimationFrame(() => {
      pendingScrollFrameRef.current = requestAnimationFrame(() => {
        smoothScrollToTop(target, prefersReducedMotionGlobal() ? "auto" : "smooth", (frame) => {
          pendingScrollFrameRef.current = frame
        })
      })
    })
  }, [cancelPendingScrollFrame])

  const value = useMemo<AppShellContextValue>(
    () => ({ setOverlayState, scrollToTop, markScrollSnapshot, restoreScrollIfNeeded }),
    [markScrollSnapshot, restoreScrollIfNeeded, scrollToTop, setOverlayState]
  )

  return <AppShellContext.Provider value={value}>{children}</AppShellContext.Provider>
}

export const useAppShell = () => {
  const context = useContext(AppShellContext)
  if (!context) {
    throw new Error("useAppShell must be used within an AppShellProvider")
  }
  return context
}

export type { AppShellContextValue }
