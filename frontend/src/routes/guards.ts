/**
 * Pure-function extraction of route guard logic.
 *
 * -routeGuards by enabling unit testing of the
 * synchronous `beforeLoad` decision tree previously inlined in
 * `_auth.tsx` / `_public.tsx` / `_admin.tsx`. Each guard takes a plain
 * `GuardState` (user + loading) — no Zustand subscription, no TanStack
 * Router context — and either throws a `redirect()` or returns void.
 *
 * Route files call these via:
 *
 *   beforeLoad: ({ location }) => evaluateAuthGuard(useAuthStore.getState(), location)
 *   beforeLoad: => evaluatePublicGuard(useAuthStore.getState())
 *   beforeLoad: => evaluateAdminGuard(useAuthStore.getState())
 *
 * `redirect()` from `@tanstack/react-router` returns a `RouteRedirect` value
 * designed to be thrown from `beforeLoad` (TanStack catches the throw + applies
 * the navigation). The pure functions preserve this throw-based semantics so
 * route-file refactors are purely mechanical — no behavior change vs the
 * inline blocks.
 *
 * The VITE_LHCI bypass in `evaluateAuthGuard` mirrors behavior:
 * when `VITE_LHCI=true` (set ONLY by `scripts/run-lhci.mjs` before its own
 * build spawn — NEVER in normal `npm run build`), the guard returns without
 * redirect, allowing LHCI to score authenticated routes' a11y/perf. The
 * branch tree-shakes from production dist because Vite/Rolldown substitutes
 * `import.meta.env.VITE_LHCI` literally at build time.
 *
 * @see _auth.tsx (ssr:true + refactor)
 * @see _public.tsx (PublicLayout + refactor)
 * @see _admin.tsx (mounted-state + refactor)
 * @see __tests__/guards.test.ts (10 unit tests covering all branches)
 */

import { redirect, type ParsedLocation } from "@tanstack/react-router"

/**
 * Minimal user shape consumed by guards. Mirrors `useAuthStore`'s `user`
 * field (full type at `@/types/User`) but accepts the loose role check
 * structurally — only `role` is read by `evaluateAdminGuard`. `role` is
 * optional to accept the User type's `role?: string` shape; missing role
 * is treated as non-admin in `evaluateAdminGuard`. Use `null` for
 * unauthenticated state.
 */
export interface GuardUser {
  role?: string
}

export interface GuardState {
  user: GuardUser | null
  loading: boolean
  signedOut?: boolean
}

/** The page that a mailed email-change link opens. */
export const EMAIL_CONFIRM_PATH = "/settings/email-confirm"

/**
 * A page under `_auth` that sends a signed-out visitor to sign-in itself: its
 * one-time token must leave the address first, or the guard would copy it into
 * `?redirect=`.
 */
export function signsInItself(href: string): boolean {
  const path = href.split(/[?#]/u, 1)[0]!
  return path.endsWith(EMAIL_CONFIRM_PATH) || path.endsWith(`${EMAIL_CONFIRM_PATH}/`)
}

/**
 * Used by `_auth.tsx beforeLoad` to gate all authenticated
 * routes. Throws redirect to `/login` with TanStack canonical `search.redirect`
 * preserving the user's intended destination (+
 * `useLoginFlow.ts` reads search.redirect post-auth).
 *
 *  - loading state → returns void (lets initial useProfileSync settle)
 *  - VITE_LHCI bypass → returns void (a11y/perf scoring needs authed render)
 *  - unauth user → throws redirect to /login + search.redirect=location.href
 *  - unauth user on a page that signs in itself → returns void
 *  - authed user → returns void (proceeds to route)
 *
 * @param state - GuardState from useAuthStore.getState()
 * @param location - ParsedLocation from beforeLoad {location} arg (TanStack Router)
 */
export function evaluateAuthGuard(state: GuardState, location: ParsedLocation): void {
  if (state.loading) return
  if (import.meta.env.VITE_LHCI === "true") return
  if (!state.user) {
    if (signsInItself(location.href)) return
    if (state.signedOut) {
      throw redirect({ to: "/login" })
    }
    throw redirect({
      to: "/login",
      search: { redirect: location.href },
    })
  }
}

/**
 * Used by `_public.tsx beforeLoad` to gate the 5 public auth
 * routes (/login, /forgot-password, /register, /reset-password,
 * /reset-password/$token). Mirrors the logic: redirect already-authed
 * users to /dashboard (no /login in back-button history).
 *
 *  - loading state → returns void
 *  - authed user → throws redirect to /dashboard
 *  - unauth user → returns void (proceeds to route → form renders)
 *
 * Note: this only fires on INITIAL route mount. Post-mount user transitions
 * (e.g., useProfileSync settling after route already rendered) are caught by
 * the reactive useEffect in `PublicLayout` (redirect).
 *
 * @param state - GuardState from useAuthStore.getState()
 */
export function evaluatePublicGuard(state: GuardState): void {
  if (state.loading) return
  if (state.user) {
    throw redirect({ to: "/dashboard" })
  }
}

export type AdminRedirectTarget = "/login" | "/dashboard" | null

export function getAdminRedirectTarget(state: GuardState): AdminRedirectTarget {
  if (state.loading) return null
  if (!state.user) return "/login"
  return state.user.role === "admin" ? null : "/dashboard"
}

/**
 * Used by `_admin.tsx beforeLoad` to gate /admin/* routes.
 * Stricter than evaluateAuthGuard: requires authed user AND role === "admin".
 *
 *  - loading state → returns void
 *  - unauth user → throws redirect to /login (no search.redirect — admin pages
 *    typically aren't deep-linked by unauth users in canonical flow)
 *  - authed non-admin user → throws redirect to /dashboard (admin-page-deflect)
 *  - authed admin user → returns void
 *
 * @param state - GuardState from useAuthStore.getState()
 */
export function evaluateAdminGuard(state: GuardState): void {
  const target = getAdminRedirectTarget(state)
  if (target) throw redirect({ to: target })
}
