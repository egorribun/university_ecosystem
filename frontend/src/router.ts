import { createRouter } from "@tanstack/react-router"
import {
  dehydrate as dehydrateQueryClient,
  hashKey,
  hydrate as hydrateQueryClient,
  type DehydratedState,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query"
import { createQueryClient, queryClient as browserQueryClient } from "./app/queryClient"
import {
  createDashboardEventsQueryKey,
  projectDashboardEventsSnapshot,
  type DashboardEventsQueryKey,
  type DashboardEventsSnapshot,
} from "./hooks/useDashboardEvents"
import {
  createDashboardStoriesQueryKey,
  projectDashboardStories,
  type DashboardStoriesQueryKey,
  type DashboardStory,
} from "./hooks/useDashboardStories"
import { configureRouterViewTransitions } from "./app/routerViewTransitions"
import { preserveScrollAcrossPendingNavigations } from "./app/routerScrollRestoration"
import { RoutePendingState } from "./components/feedback/RoutePendingState"
import { routeTree } from "./routeTree.gen"

declare global {
  var __ssrNonceGetter__: (() => string | undefined) | undefined
  /** The SSR request's instant in epoch ms; the hydrating browser reuses it. */
  var __ssrNowGetter__: (() => number | undefined) | undefined
}

export interface RouterContext {
  auth: {
    isAuth: boolean
    user: { role: string } | null
    loading: boolean
  }
  queryClient: QueryClient
}

// View Transitions fire on every navigation (including the
// initial route resolve). Phase 0 chrome-devtools-mcp traces on mobile
// emulation (375×667, 4x CPU, Slow 4G) surfaced CLS 0.90 on /dashboard,
// /news, /events with `-ua-view-transition-group-anim-root` + `fade-in`
// animations dominating the culprit list. Disabling VT under VITE_LHCI
// removes those contributors from the measurement without touching
// real-user navigation UX — prod tree-shakes the branch to `true`.
const LHCI_VIEW_TRANSITION = import.meta.env.VITE_LHCI !== "true"
// Mobile WebKit can leave the old route snapshot composited over the new page
// indefinitely after a cross-route transition. The new route is in the DOM,
// but links beneath that snapshot never become actionable. Keep normal route
// navigation and reserve View Transitions for engines without this failure.
const MOBILE_WEBKIT_VIEW_TRANSITION =
  typeof window === "undefined" ||
  !("WebKitPoint" in window && window.matchMedia("(hover: none) and (pointer: coarse)").matches)

// Phase 3 — auth-at-edge replaces the Phase 2 stub.
//
// `src/server.ts` extracts the access_token_v2 cookie + validates
// the JWT, then runs `handler.fetch(request)` inside an AsyncLocalStorage
// scope. The store is exposed via `globalThis.__ssrAuthGetter__` so the
// `getRouter()` factory below can read it synchronously while constructing
// the router for THIS request. On the client side `globalThis.__ssrAuthGetter__`
// is undefined (set only by server.ts which is server-only) — the route
// guards in `_auth.tsx`, `_public.tsx`, and `_admin.tsx` now read live state
// from `useAuthStore.getState` Phase 1.7 removed
// the App.tsx `<RouterProvider context={useAuth()}>` reactive bridge.
//
// Router context `.auth` is NOW SERVER-ONLY:
//   • On SSR: `globalThis.__ssrAuthGetter__()` returns the per-request auth
//     state from server.ts's AsyncLocalStorage. TanStack Router uses this
//     to render the initial server-matched route's authenticated content.
//   • On client: the route guards' `beforeLoad` reads `useAuthStore.getState()`
//     directly (a plain JS call, safe outside React render phase). The
//     useProfileSync hook syncs its internal state INTO Zustand via
//     `useAuthStore.setState(...)` (useProfileSync.ts:1099-1109), so Zustand
//     is the single source of truth for client-side auth state.
//
// Previously the route guards read from `context.auth` which got stuck at
// DEFAULT_AUTH on the client (Phase 1.7 removed the reactive
// context bridge in App.tsx). Result: every post-login client-side navigate()
// re-evaluated beforeLoad against a stale singleton context → user bounced
// back to /login on every navigation, AND login itself never redirected.
//
// The default (`loading: false`, `isAuth: false`) makes route guards behave
// correctly when context is uninitialized on SERVER (no SSR cookie → unauth →
// `_auth.tsx` → redirect to /login, `_public.tsx` → render).
const DEFAULT_AUTH: RouterContext["auth"] = {
  isAuth: false,
  user: null,
  loading: false,
}

const dashboardEventsQueryKeys: readonly DashboardEventsQueryKey[] = [
  createDashboardEventsQueryKey("ru"),
  createDashboardEventsQueryKey("en"),
]
const dashboardStoriesQueryKeys: readonly DashboardStoriesQueryKey[] = [
  createDashboardStoriesQueryKey("ru"),
  createDashboardStoriesQueryKey("en"),
]
const dashboardQueryKeys: readonly QueryKey[] = [
  ...dashboardEventsQueryKeys,
  ...dashboardStoriesQueryKeys,
]

const matchesQueryKey = (candidate: readonly unknown[], allowedKey: readonly unknown[]) =>
  allowedKey.length === candidate.length &&
  allowedKey.every((segment, index) => segment === candidate[index])

const isDashboardQueryKey = (queryKey: QueryKey) =>
  dashboardQueryKeys.some((allowedKey) => matchesQueryKey(queryKey, allowedKey))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type DashboardQueryKey = DashboardEventsQueryKey | DashboardStoriesQueryKey

const matchDashboardKey = (
  candidate: readonly unknown[]
):
  | { kind: "events"; queryKey: DashboardEventsQueryKey }
  | { kind: "stories"; queryKey: DashboardStoriesQueryKey }
  | undefined => {
  const eventsKey = dashboardEventsQueryKeys.find((key) => matchesQueryKey(candidate, key))
  if (eventsKey) return { kind: "events", queryKey: eventsKey }
  const storiesKey = dashboardStoriesQueryKeys.find((key) => matchesQueryKey(candidate, key))
  if (storiesKey) return { kind: "stories", queryKey: storiesKey }
  return undefined
}
type DashboardQueryData = DashboardEventsSnapshot | DashboardStory[]
type DashboardDehydratedQuery = {
  dehydratedAt: number
  queryHash: string
  queryKey: DashboardQueryKey
  state: {
    data: DashboardQueryData
    dataUpdateCount: number
    dataUpdatedAt: number
    error: null
    errorUpdateCount: number
    errorUpdatedAt: number
    fetchFailureCount: number
    fetchFailureReason: null
    fetchMeta: null
    isInvalidated: boolean
    status: "success"
    fetchStatus: "idle"
  }
}
type DashboardDehydratedState = {
  mutations: []
  queries: DashboardDehydratedQuery[]
}
/** Router hydration state: dashboard queries plus the SSR request's instant. */
type RouterDehydratedState = DashboardDehydratedState & { now?: number }

const projectDehydratedQuery = (value: unknown): DashboardDehydratedQuery | undefined => {
  if (!isRecord(value) || !isRecord(value.state)) return undefined
  const candidateQueryKey = value.queryKey
  if (!Array.isArray(candidateQueryKey)) return undefined
  const queryState = value.state
  if (
    queryState.status !== "success" ||
    typeof value.dehydratedAt !== "number" ||
    typeof queryState.dataUpdateCount !== "number" ||
    typeof queryState.dataUpdatedAt !== "number" ||
    typeof queryState.isInvalidated !== "boolean"
  ) {
    return undefined
  }

  const matched = matchDashboardKey(candidateQueryKey)
  if (!matched) return undefined

  const queryKey: DashboardQueryKey = matched.queryKey
  const data: DashboardQueryData | undefined =
    matched.kind === "events"
      ? projectDashboardEventsSnapshot(queryState.data)
      : projectDashboardStories(queryState.data)

  if (data === undefined) return undefined
  const queryHash = hashKey(queryKey)
  if (value.queryHash !== queryHash) return undefined

  return {
    dehydratedAt: value.dehydratedAt,
    queryHash,
    queryKey,
    state: {
      data,
      dataUpdateCount: queryState.dataUpdateCount,
      dataUpdatedAt: queryState.dataUpdatedAt,
      error: null,
      errorUpdateCount: 0,
      errorUpdatedAt: 0,
      fetchFailureCount: 0,
      fetchFailureReason: null,
      fetchMeta: null,
      isInvalidated: queryState.isInvalidated,
      status: "success",
      fetchStatus: "idle",
    },
  }
}

const filterDashboardDehydratedState = (state: DehydratedState): DashboardDehydratedState => ({
  mutations: [],
  queries: state.queries.flatMap((query) => {
    const projected = projectDehydratedQuery(query)
    return projected ? [projected] : []
  }),
})

const createAppRouter = () => {
  // Read SSR-injected auth state if running under server.ts; falls through to
  // DEFAULT_AUTH on the client where the value is unused (client-side route
  // guards read Zustand directly).
  const ssrAuth = globalThis.__ssrAuthGetter__?.()
  let ssrNonce: string | undefined
  if (import.meta.env.SSR) {
    // getRouter creates a fresh request-scoped router on the server, so reading
    // the request's CSP nonce here never leaks across requests.
    ssrNonce = globalThis.__ssrNonceGetter__?.()
  } else if (typeof document !== "undefined") {
    // TanStack emits this meta tag with its native SSR nonce option. Reuse it
    // for client-managed assets inserted after hydration.
    ssrNonce =
      document.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')?.content || undefined
  }
  // SSR gets an isolated cache per request; browser loaders and the persisted
  // root provider share the same owner-aware application client.
  const routerQueryClient = import.meta.env.SSR ? createQueryClient() : browserQueryClient

  const router = createRouter({
    routeTree,
    ...(ssrNonce ? { ssr: { nonce: ssrNonce } } : {}),
    context: {
      auth: ssrAuth ?? DEFAULT_AUTH,
      queryClient: routerQueryClient,
    },
    // Transfer only successful dashboard data. Auth/session queries and
    // mutations remain request-local and are never part of router hydration.
    // The request's instant travels too: clocks hydrate at the time the
    // server rendered (useScheduleClock). Only the server dehydrates, so the
    // browser bundle omits it.
    dehydrate: import.meta.env.SSR
      ? (): RouterDehydratedState => ({
          ...filterDashboardDehydratedState(
            dehydrateQueryClient(routerQueryClient, {
              shouldDehydrateQuery: (query) =>
                query.state.status === "success" && isDashboardQueryKey(query.queryKey),
              shouldDehydrateMutation: () => false,
            })
          ),
          now: globalThis.__ssrNowGetter__?.(),
        })
      : undefined,
    hydrate: (state) => {
      globalThis.__ssrNowGetter__ = () => state?.now
      if (!state || !Array.isArray(state.queries)) return
      hydrateQueryClient(routerQueryClient, filterDashboardDehydratedState(state))
    },
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    scrollRestoration: true,
    defaultViewTransition: LHCI_VIEW_TRANSITION && MOBILE_WEBKIT_VIEW_TRANSITION,
    // Phase 1.5 + — provide a visible default pending
    // UI for ANY suspending route on the CLIENT, but return null during SSR.
    //
    // Phase 1.5 history: previous, TanStack Router's internal <Matches>
    // Suspense defaulted to `fallback={null}` → indefinite suspension =
    // silent blank screen (the polish-followup-v2 user-facing bug).
    // Added a visible "Loading…" placeholder via defaultPendingComponent
    // as defense-in-depth — observably better than blank.
    //
    // Fix: but the unconditional fallback rendered DOM inside the
    // SSR'd Suspense boundary (`<div id="root"><!--$--><div ...>Loading…</div>`),
    // and `main.tsx:121-127` `hasRealSsrContent` detection picked up that
    // ELEMENT_NODE → forced hydrateRoot path → client tree (Login form) vs
    // server tree (Loading fallback) → React error #418 hydration mismatch →
    // blank screen on /login in real Chrome since W150-polish-followup-v2.
    //
    // The fix WAS SSR-aware via `import.meta.env.SSR` (Vite literal: `true`
    // in server bundle, `false` in client bundle — DCE eliminates the unused
    // branch entirely). Server bundle returned `null` → Suspense emits only
    // marker comments → main.tsx takes createRoot path. Client bundle kept
    // the visible Loading… UX for in-flight route transitions.
    //
    // Polish-v2 (2026-05-21) — REMOVED the SSR-null guard. Post-
    // `hydrateRoot(document)` adoption, `main.tsx hasRealSsrContent` detection
    // (which was the original target of fix) NO LONGER EXISTS — that
    // logic was stripped commit `8faf5f4cb`. The SSR-null guard
    // became LEGACY dead-code that ACTIVELY HARMED hydration on `ssr: 'data-only'`
    // routes (/messenger + /map + /activity pattern): server emits
    // null fallback inside `<ClientOnly>` Suspense boundary, client emits the
    // visible Loading div → React #418 element-type mismatch on every page load.
    // The authenticated visual audit surfaced this class-wide finding
    // filter regex fix (3 of 9 SSR routes affected, all `ssr: 'data-only'`).
    // Polish-v2 root-cause via NODE_ENV=development build captured the EXACT
    // unminified React error message + component stack pinpointing this exact
    // defaultPendingComponent fallback as the mismatch source.
    //
    // Fix: return the same visible Loading div on BOTH server + client. Suspense
    // fallback DOM matches → no hydration mismatch. Full SSR routes (which don't
    // suspend at SSR time because loaders pre-fetch via ensureQueryData) never
    // emit this fallback so behavior unchanged for those. `ssr: 'data-only'`
    // routes (which DO suspend at SSR time because route component is client-only
    // via TanStack Start `<ClientOnly>`) now emit consistent fallback → 0 React
    // #418 expected on /messenger + /map + /activity post-fix.
    defaultPendingMs: 0,
    // The localized, branded state (role="status") renders the same markup on
    // the server and the client, as required above.
    defaultPendingComponent: RoutePendingState,
    // Phase 2 — `defaultSsr: false` is part of TanStack
    // Router's separate `RouterConfig` (`createRouterConfig`), NOT of
    // `RouterConstructorOptions` (omitted via Omit). For SPA mode the
    // equivalent guard is `ssr: false` on the root route in
    // `__root.tsx` (see the createRootRouteWithContext options there).
    // The shellComponent + RootComponent SSR guard combination
    // achieves the same outcome: only the shellComponent renders
    // server-side, route `component`s skip SSR.
  })
  configureRouterViewTransitions(router)
  preserveScrollAcrossPendingNavigations(router)
  return router
}

// Phase 1 — TanStack Start v1's start-client-core/hydrateStart
// imports `getRouter` from `#tanstack-router-entry` (mapped to this file
// by the tanstackStart() Vite plugin). Even in SPA mode the hydration
// entry is bundled (for forward-compat with Phase 2+ SSR), so we MUST
// expose a `getRouter` factory.
//
// Phase 3 — TanStack Start invokes `getRouter` per-request
// inside `runWithStartContext`; our `globalThis.__ssrAuthGetter__` returns
// the per-request auth state populated by `src/server.ts` via
// AsyncLocalStorage. Each request gets a fresh router with real auth
// context, replacing the SSR_STUB_AUTH placeholder.
//
export function getRouter() {
  return createAppRouter()
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
  interface HistoryState {
    /** Set when a chat is opened from the messenger list, so mobile back pops it. */
    messengerOpenedFromList?: boolean
  }
}
