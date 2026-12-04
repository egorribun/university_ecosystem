import { createFileRoute, stripSearchParams } from "@tanstack/react-router"
import { lazy } from "react"
import * as v from "valibot"
import { currentUserQueryOptions } from "@/api/hooks/users"
import { sessionsQueryOptions } from "@/api/hooks/sessions"
import { DEFAULT_SETTINGS_TAB, SETTINGS_TAB } from "@/features/settings/schema"
import { settingsSearchSchema } from "@/features/settings/searchSchema"

const Settings = lazy(() => import("@/pages/Settings"))

export const Route = createFileRoute("/_auth/settings")({
  // Wave 133 SW5 — SSR enabled by inheriting parent _auth.tsx ssr:true
  // (W128 SW2). The page is verified SSR-safe per W133 SW3 plan
  // exploration: top-level component is a tab-routing shell; only
  // useSearch + useState + useRef at render. Spotify-callback handler
  // (Settings.tsx) lives inside useEffect → SSR-safe.
  //
  // validateSearch makes the tab a deep-linkable URL param
  // (?tab=security, ?tab=sessions; legacy numeric indices still resolve).
  // The tab value is view state; the page handles it without replacing the
  // focused tablist. On a direct Sessions deep link, the loader still
  // prefetches its query. The default Account tab is omitted from the URL.
  //
  // Browser path uses withCredentials. Node SSR uses W133 SW1
  // requestCookieStorage via the axios interceptor.
  search: {
    middlewares: [stripSearchParams({ tab: DEFAULT_SETTINGS_TAB })],
  },
  validateSearch: (search: Record<string, unknown>) => v.parse(settingsSearchSchema, search),
  // Keep in-page tab search changes in the same route match. A changed
  // loader dependency would show the zero-delay router pending UI and
  // unmount the keyboard-focused tablist during activation.
  loaderDeps: () => ({}),
  shouldReload: false,
  loader: async ({ context, location }) => {
    const userResult = await context.queryClient
      .ensureQueryData(currentUserQueryOptions())
      .catch(() => null)

    const routeSearch = v.parse(settingsSearchSchema, location.search)

    if (routeSearch.tab === SETTINGS_TAB.SESSIONS && userResult?.id) {
      // Sessions tab — prefetch sessions list. Best-effort: any
      // failure (backend down, expired session) does not block the
      // loader, the sessions tab will fall back to its client-side
      // useQuery which fires when tabActive becomes true. Mirrors
      // W128 SW3-followup Promise.allSettled pattern.
      await context.queryClient
        .ensureQueryData(sessionsQueryOptions(userResult.id))
        .catch(() => undefined)
    }

    return null
  },
  component: Settings,
})
