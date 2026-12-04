import { Link, useRouterState } from "@tanstack/react-router"
import { useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
// Events use a ticket rather than a second calendar, so the two tabs are
// told apart at a glance (Schedule keeps the calendar).
import {
  LayoutDashboard as DashboardIcon,
  Newspaper as ArticleIcon,
  Ticket as EventNoteIcon,
  CalendarDays as TodayIcon,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { markIfFromBottom, smoothToTop, getScrollRoot } from "@/utils/scrollUtils"
import useMediaQuery from "@/hooks/useMediaQuery"

/** Normalize route paths before comparing navigation sections. */
export function normalizeNavPath(path: string): string {
  const normalized = path.replace(/\/+$/u, "")
  return normalized || "/"
}

export function sameNavPath(a: string, b: string): boolean {
  return normalizeNavPath(a) === normalizeNavPath(b)
}

export function isNavSectionActive(pathname: string, section: string): boolean {
  const path = normalizeNavPath(pathname)
  const target = normalizeNavPath(section)
  return path === target || (target !== "/" && path.startsWith(`${target}/`))
}

export function navScrollBehavior(prefersReducedMotion: boolean): ScrollBehavior {
  return prefersReducedMotion ? "auto" : "smooth"
}

export const MOBILE_NAV_TRANSLATION_NAMESPACE = "navigation"

type MobileKeyboardStore = {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => boolean
  getServerSnapshot: () => boolean
}

/** Detach both VisualViewport listeners only when a viewport was subscribed. */
export function removeMobileKeyboardListeners(
  viewport: Pick<VisualViewport, "removeEventListener"> | null,
  listener: () => void
): void {
  if (viewport === null) return
  viewport.removeEventListener("resize", listener)
  viewport.removeEventListener("scroll", listener)
}

export function createMobileKeyboardStore(): MobileKeyboardStore {
  let isOpen = false
  let viewport: VisualViewport | null = null
  let cleanup: (() => void) | null = null
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const listener of listeners) listener()
  }

  const syncKeyboardState = () => {
    if (!viewport) return
    const activeElement = document.activeElement
    const next = shouldHideForVirtualKeyboard(
      activeElement,
      window.innerHeight,
      viewport.height,
      viewport.scale
    )
    if (next === isOpen) return
    isOpen = next
    notify()
  }

  const start = () => {
    viewport = window.visualViewport ?? null
    if (!viewport) return
    syncKeyboardState()
    viewport.addEventListener("resize", syncKeyboardState)
    viewport.addEventListener("scroll", syncKeyboardState)
    cleanup = () => {
      removeMobileKeyboardListeners(viewport, syncKeyboardState)
      viewport = null
      isOpen = false
      cleanup = null
    }
  }

  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    if (cleanup === null) start()
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) cleanup?.()
    }
  }

  return {
    subscribe,
    getSnapshot: () => isOpen,
    getServerSnapshot: () => false,
  }
}

export function mobileNavAriaHidden(isVirtualKeyboardOpen: boolean): true | undefined {
  return isVirtualKeyboardOpen ? true : undefined
}

export function mobileNavAriaCurrent(isActive: boolean): "page" | undefined {
  return isActive ? "page" : undefined
}

export function shouldHideForVirtualKeyboard(
  activeElement: Element | null,
  innerHeight: number,
  viewportHeight: number,
  scale?: number
): boolean {
  const hasEditableFocus =
    activeElement instanceof HTMLInputElement ||
    activeElement instanceof HTMLTextAreaElement ||
    (activeElement instanceof HTMLElement && activeElement.isContentEditable)
  const atDefaultScale = scale === undefined || Math.abs(scale - 1) < 0.01
  return Boolean(hasEditableFocus && atDefaultScale && innerHeight - viewportHeight > 150)
}

type Translation = (key: string) => string

export function createMobileNavItems(t: Translation) {
  return [
    { to: "/dashboard", label: t("navigation:menu.dashboard"), icon: DashboardIcon },
    { to: "/news", label: t("navigation:menu.news"), icon: ArticleIcon },
    { to: "/events", label: t("navigation:menu.events"), icon: EventNoteIcon },
    { to: "/schedule", label: t("navigation:menu.schedule"), icon: TodayIcon },
  ]
}

export default function MobileBottomNav() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const { t } = useTranslation(MOBILE_NAV_TRANSLATION_NAMESPACE)
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const deferredScrollFrame = useRef<number | null>(null)
  const [viewportStore] = useState(createMobileKeyboardStore)
  const isVirtualKeyboardOpen = useSyncExternalStore(
    viewportStore.subscribe,
    viewportStore.getSnapshot,
    viewportStore.getServerSnapshot
  )

  // Wave 128 SW3 — useIsomorphicLayoutEffect picks useEffect on SSR
  // (avoids React's "useLayoutEffect does nothing on the server" warning
  // surfaced by W128 plan exploration code-explorer audit). Behavior
  // identical on client.
  useIsomorphicLayoutEffect(() => {
    let shouldRestoreScroll = false
    try {
      if (sessionStorage.getItem("__scrollTopNext") === "1") {
        sessionStorage.removeItem("__scrollTopNext")
        shouldRestoreScroll = true
      }
    } catch {
      // An optional scroll hint must not make navigation depend on browser storage.
    }
    if (shouldRestoreScroll) {
      deferredScrollFrame.current = requestAnimationFrame(() => {
        deferredScrollFrame.current = null
        smoothToTop(getScrollRoot(), navScrollBehavior(prefersReducedMotion))
      })
    }

    return () => {
      if (deferredScrollFrame.current !== null) {
        cancelAnimationFrame(deferredScrollFrame.current)
        deferredScrollFrame.current = null
      }
    }
  }, [pathname, prefersReducedMotion])

  const items = useMemo(() => createMobileNavItems(t), [t])

  const hideOn = ["/login", "/register", "/forgot-password", "/reset-password"]
  const hidden = hideOn.some((path) => isNavSectionActive(pathname, path))

  const activeIndex = items.findIndex((item) => isNavSectionActive(pathname, item.to))

  if (hidden) return null

  return (
    <>
      <nav
        className={`fixed inset-x-0 bottom-0 z-(--z-navbar) grid h-[calc(var(--bottom-nav-h)+var(--safe-area-bottom))] w-full grid-cols-4 items-stretch border-t border-border-subtle bg-surface pb-(--safe-area-bottom) transition-[transform,opacity] duration-200 motion-reduce:transition-none md:hidden ${isVirtualKeyboardOpen ? "pointer-events-none translate-y-full opacity-0" : "translate-y-0 opacity-100"}`}
        role="navigation"
        aria-label={t("navigation:aria.mainNavigation")}
        aria-hidden={mobileNavAriaHidden(isVirtualKeyboardOpen)}
        data-virtual-keyboard={isVirtualKeyboardOpen ? "open" : "closed"}
        inert={isVirtualKeyboardOpen || undefined}
      >
        {activeIndex >= 0 && (
          <span
            aria-hidden="true"
            data-nav-indicator
            className="pointer-events-none absolute left-0 top-0 h-(--bottom-nav-h) w-1/4 p-1.5 transition-[transform,opacity] duration-300 motion-reduce:transition-none"
            style={{
              transform: `translate3d(${activeIndex * 100}%, 0, 0)`,
            }}
          >
            <span className="block h-full w-full rounded-(--bottom-nav-pill-radius) bg-(--bg-surface-hover)" />
          </span>
        )}
        {items.map((it) => {
          const isActive = isNavSectionActive(pathname, it.to)
          const Icon = it.icon
          // Native view-transition snapshots can intercept subsequent taps.
          return (
            <Link
              key={it.to}
              to={it.to}
              viewTransition={false}
              data-tab-key={it.to}
              onPointerDown={markIfFromBottom}
              onClick={(e) => {
                if (sameNavPath(pathname, it.to)) {
                  e.preventDefault()
                  smoothToTop(getScrollRoot(), navScrollBehavior(prefersReducedMotion))
                }
              }}
              className="group relative flex h-full min-h-11 w-full flex-col items-center justify-center text-text-primary outline-none select-none active:bg-(--bg-surface-active) focus-visible:shadow-focus"
              aria-label={it.label}
              aria-current={mobileNavAriaCurrent(isActive)}
            >
              <span
                data-nav-icon
                aria-hidden="true"
                className={`relative z-surface flex h-6 w-6 shrink-0 items-center justify-center rounded-lg transition-[transform,color] duration-200 motion-reduce:transition-none ${isActive ? "-translate-y-px text-(--nav-active-color)" : "translate-y-0 text-(--text-secondary) group-hover:text-(--text-primary)"}`}
              >
                <Icon size={20} aria-hidden="true" />
              </span>
              {/* Every tab keeps its sentence-case label; the active one
                  takes the accent colour. */}
              <span
                data-nav-label
                aria-hidden="true"
                className={`relative z-surface mt-1 h-4 text-xs font-medium leading-4 transition-colors duration-200 motion-reduce:transition-none ${isActive ? "text-(--nav-active-color)" : "text-(--text-secondary) group-hover:text-(--text-primary)"}`}
              >
                {it.label}
              </span>
            </Link>
          )
        })}
      </nav>

      {/* Spacer for bottom nav */}
      {!isVirtualKeyboardOpen && !isNavSectionActive(pathname, "/messenger") && (
        <span
          data-bottom-nav-spacer
          className="relative z-decor block h-[calc(var(--bottom-nav-h)+var(--safe-area-bottom))] bg-transparent md:hidden"
          aria-hidden="true"
        />
      )}
    </>
  )
}
