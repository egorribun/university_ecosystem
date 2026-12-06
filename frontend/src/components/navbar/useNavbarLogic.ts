import { useState, useEffect, useRef, useMemo, useCallback } from "react"
import { useNavigate, useRouterState } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"

import { logError, logWarning } from "@/app/logger"
import { useAuth } from "@/contexts/AuthContext"
import {
  markLogoutFailed,
  setLogoutPending,
  useLogoutNoticeStore,
} from "@/stores/logoutNoticeStore"
import { useAuthStore } from "@/stores/useAuthStore"
import useMediaQuery from "@/hooks/useMediaQuery"
import useFocusTrap from "@/hooks/useFocusTrap"
import useScrollRestoration from "@/hooks/useScrollRestoration"
import { breakpoints } from "@/theme/tokens"

import { getNavigationConfig } from "@/config/navigation"
import { useScrollBehavior } from "@/hooks/ui/useScrollBehavior"
import type { NavbarViewport } from "./useNavbarMorph"

export type NavbarLogicResult = ReturnType<typeof useNavbarLogic>

/** Search params a navbar destination carries, such as a Settings tab. */
type NavbarSearch = Readonly<Record<string, string>>

/** Opens a navbar destination; a bare link to the current page scrolls it to the top. */
export type NavbarGo = (to: string, search?: NavbarSearch) => void

/**
 * How long the account menu waits for a sign-out before it reports it as not
 * finished. The sign-out's offline discard, push release and request each have
 * a shorter timeout of their own, so this only catches a stalled sign-out.
 */
const LOGOUT_TIMEOUT_MS = 15_000

/** How long a confirmed sign-out waits for the auth store before leaving anyway. */
const SIGNED_OUT_STORE_WAIT_MS = 2_000

/** Before the navbar mounts, nothing it starts can outlive it. */
const NOT_MOUNTED = new AbortController().signal

/** Why a bounded wait ended without its work's result. */
type Interrupted = "timed-out" | "stopped"

/**
 * Settles with `work`'s result, as "timed-out" after `ms`, or as "stopped" once
 * the navbar unmounts (`lifetime`). A rejection of `work` passes through, and
 * `release` runs once however the wait ends.
 */
const settleWithin = <T>(
  work: Promise<T>,
  ms: number,
  lifetime: AbortSignal,
  release: () => void = () => undefined
) =>
  new Promise<T | Interrupted>((resolve, reject) => {
    let settled = false
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      lifetime.removeEventListener("abort", stop)
      release()
      settle()
    }
    const stop = () => finish(() => resolve("stopped"))
    const timer = setTimeout(() => finish(() => resolve("timed-out")), ms)
    lifetime.addEventListener("abort", stop)
    if (lifetime.aborted) stop()
    work.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    )
  })

/**
 * Settles once the auth store, which the public /login guard reads, holds no
 * account; after a bounded wait; or when the navbar unmounts (`lifetime`).
 */
const whenStoreSignedOut = (lifetime: AbortSignal) => {
  let unsubscribe: () => void = () => undefined
  const signedOut = new Promise<"signed-out">((resolve) => {
    if (useAuthStore.getState().user === null) {
      resolve("signed-out")
      return
    }
    unsubscribe = useAuthStore.subscribe((state) => {
      if (state.user === null) resolve("signed-out")
    })
  })
  return settleWithin(signedOut, SIGNED_OUT_STORE_WAIT_MS, lifetime, () => unsubscribe())
}

export const useNavbarLogic = () => {
  const navigate = useNavigate()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const { user, isAuth, loading, logout } = useAuth()
  const { t } = useTranslation(["navigation"])

  const [mobileMenuStart, setMobileMenuStart] = useState(false)
  const { isScrolled } = useScrollBehavior()

  // Wave 167 SW2 (Tier 1 Path B) — mounted-state pattern (W156 SW3
  // LiveRegionProvider canonical at frontend/src/components/ui/
  // LiveRegionProvider.tsx:50-115, W166 SW2 applied to AdminLayout at
  // _admin.tsx:30-51) closes the React #418 hydration mismatch caused by
  // these two `useMediaQuery()` calls returning SSR defaults (`false` +
  // `false`) vs CSR browser values (`true` on narrow viewports / under
  // prefers-reduced-motion). Pre-W167 SW2, `isMobile` divergence
  // cascaded through Navbar.tsx:91 `{isMobile && <MobileMenu>}` (fragment
  // child count differs server vs client), NavbarActions.tsx:43
  // `if (isMobile) ... <div> ... else ... <ul>` (element-type swap),
  // and multiple subcomponents receiving `isMobile` + `prefersReducedMotion`
  // props (NavbarLogo, NavbarPill, NavbarActions, DesktopNav, UserMenu,
  // NavbarOverflowMenu). Verified empirically W167 SW2 via Path B
  // NODE_ENV=development build admin-visual-smoke.mjs re-run:
  // dev React bundle emitted full unminified error message with diff
  // showing `<ul>` (server) vs `<div>` (client) for NavbarActions
  // root element on /admin/audit_light sidecar.
  //
  // Standard pattern: server + client first render both see `mounted=false`
  // → both pass safe defaults (matching DOM output). useEffect fires
  // post-hydration → setMounted(true) triggers re-render with real hook
  // values. Single-frame visual flicker on mobile (~16ms at 60fps) is
  // imperceptible and acceptable per W156 SW3 trade-off.
  //
  // Because Navbar mounts on EVERY non-compact route (not just /admin/*),
  // this fix benefits all SSR-rendered authenticated routes (W128+ SSR
  // arc covered /dashboard + /events + /news + /schedule + /profile +
  // /settings — same React #418 was firing × 2 there too but smoke was
  // admin-scoped per W165 SW3).
  const [mounted, setMounted] = useState(false)
  // Disable "scrolled" state on mobile to avoid layout shifts or too much blur
  const rawIsPhone = useMediaQuery(`(max-width: ${breakpoints.tablet})`)
  const rawIsTablet = useMediaQuery(
    // The drawer-based actions cover the full tablet width. Above that range,
    // the tablet overflow menu owns lower-priority links until the full labelled
    // desktop navigation fits at `wide` (WCAG 2.5.8).
    `(min-width: ${breakpoints.tablet}) and (max-width: calc(${breakpoints.wide} - 0.02px))`
  )
  const rawPrefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  useEffect(() => {
    setMounted(true)
  }, [])
  const lifetimeRef = useRef(NOT_MOUNTED)
  useEffect(() => {
    const lifetime = new AbortController()
    lifetimeRef.current = lifetime.signal
    return () => lifetime.abort()
  }, [])
  // Server + client initial render: pass defaults (mounted=false branch).
  // After hydration: useEffect → re-render with actual hook values.
  const viewport: NavbarViewport = mounted
    ? rawIsPhone
      ? "phone"
      : rawIsTablet
        ? "tablet"
        : "desktop"
    : "desktop"
  const isMobile = viewport === "phone"
  const isTablet = viewport === "tablet"
  const isDesktop = viewport === "desktop"
  const prefersReducedMotion = mounted ? rawPrefersReducedMotion : false
  const { scrollToTop, markScrollFromBottom, isSamePath } = useScrollRestoration(pathname)
  const prevIsMobile = useRef(isMobile)
  const navRef = useRef<HTMLElement | null>(null)
  const burgerBtnRef = useRef<HTMLButtonElement | null>(null)

  // Mobile menu focus trap
  const drawerTrapRef = useFocusTrap<HTMLDivElement>({
    active: mobileMenuStart && isMobile,
    onDeactivate: () => setMobileMenuStart(false),
    escapeDeactivates: false,
  })

  useEffect(() => {
    if (prevIsMobile.current !== isMobile && !isMobile) setMobileMenuStart(false)
    prevIsMobile.current = isMobile
  }, [isMobile])

  useEffect(() => {
    setMobileMenuStart(false)
  }, [pathname])

  const menuLinks = useMemo(() => {
    return getNavigationConfig(t, user?.role)
  }, [t, user?.role])

  // The account menu signs out through the shared auth flow, then leaves for
  // the login page from any page, including ones outside the protected layout.
  // The auth store publishes the cleared account after the provider commits,
  // and the public /login guard would send a still-stored account back. Every
  // wait is bounded; a sign-out that does not finish is logged and reported.
  const onLogout = useCallback(() => {
    // The menu item stays disabled while the sign-out runs; this also drops a
    // repeat that arrives before it re-renders.
    if (useLogoutNoticeStore.getState().pending) return
    const lifetime = lifetimeRef.current
    setLogoutPending(true)
    void (async () => {
      let signedOut: boolean | Interrupted
      try {
        signedOut = await settleWithin(logout(), LOGOUT_TIMEOUT_MS, lifetime)
      } finally {
        setLogoutPending(false)
      }
      if (signedOut === "stopped") return
      if (signedOut !== true) {
        // A timed-out sign-out keeps running, and a repeat joins it; one that
        // another sign-in superseded leaves the account here.
        logWarning(
          signedOut === "timed-out"
            ? "Sign-out from the account menu timed out"
            : "Sign-out from the account menu left the account signed in"
        )
        markLogoutFailed()
        return
      }
      const outcome = await whenStoreSignedOut(lifetime)
      if (outcome === "stopped") return
      if (outcome === "timed-out") {
        logWarning("The signed-out account is still in the auth store; leaving for the login page")
      }
      await navigate({ to: "/login", replace: true })
    })().catch((error: unknown) => {
      logError("Sign-out from the account menu failed", error)
      markLogoutFailed()
    })
  }, [logout, navigate])

  const isActive = useCallback(
    (to: string) => {
      if (to === "/dashboard") {
        return pathname === "/" || pathname === "/dashboard" || pathname.startsWith("/dashboard/")
      }
      return pathname === to || pathname.startsWith(`${to}/`)
    },
    [pathname]
  )

  const isSameTarget = useCallback((to: string) => isSamePath(to), [isSamePath])

  // A destination with search params (a Settings tab) always navigates: the
  // pathname alone cannot tell whether that tab is the one already open.
  const go = useCallback<NavbarGo>(
    (to, search) => {
      if (search === undefined && isSameTarget(to)) {
        scrollToTop(prefersReducedMotion ? "auto" : "smooth")
      } else {
        markScrollFromBottom()
        navigate(search === undefined ? { to } : { to, search })
      }
    },
    [isSameTarget, markScrollFromBottom, navigate, prefersReducedMotion, scrollToTop]
  )

  return {
    mobileMenu: mobileMenuStart,
    setMobileMenu: setMobileMenuStart,
    isScrolled,
    viewport,
    isMobile,
    isTablet,
    isDesktop,
    prefersReducedMotion,
    scrollToTop,
    markScrollFromBottom,
    isSameTarget,
    go,
    navRef,
    burgerBtnRef,
    drawerTrapRef,
    menuLinks,
    isActive,
    user,
    isAuth,
    loading,
    onLogout,
    t,
  }
}
