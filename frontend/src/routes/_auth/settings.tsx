import { createFileRoute, stripSearchParams } from "@tanstack/react-router"
import { lazy } from "react"
import * as v from "valibot"
import { currentUserQueryOptions } from "@/api/hooks/users"
import { sessionsQueryOptions } from "@/api/hooks/sessions"
import { DEFAULT_SETTINGS_TAB, SETTINGS_TAB } from "@/features/settings/schema"
import { settingsSearchSchema } from "@/features/settings/searchSchema"

const Settings = lazy(() => import("@/pages/Settings"))

export const Route = createFileRoute("/_auth/settings")({
  // Settings uses a lazy page component and reads browser-only APIs inside its
  // sections (e.g. Notification.permission in NotificationsSection). Keep the
  // route loader SSR-active ("data-only") while rendering the lazy page only on
  // the client so hydration never suspends on React.lazy (#418).
  ssr: "data-only",
  // Server fetches are skipped because only dashboard queries are dehydrated;
  // client navigation warms up user and sessions with retry: false so failures
  // reach the page without holding the router pending screen.
  // Top-level component is a tab-routing shell; only
  // useSearch + useState + useRef at render → SSR-safe.
  //
  // validateSearch makes the tab a deep-linkable URL param
  // (?tab=security, ?tab=sessions; legacy numeric indices still resolve).
  // The tab value is view state; the page handles it without replacing the
  // focused tablist. On a direct Sessions deep link, client navigation still
  // warms up its query. The default Account tab is omitted from the URL.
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
    if (import.meta.env.SSR) return null
    const userResult = await context.queryClient
      .ensureQueryData({ ...currentUserQueryOptions(), retry: false })
      .catch(() => undefined)

    const routeSearch = v.parse(settingsSearchSchema, location.search)

    if (routeSearch.tab === SETTINGS_TAB.SESSIONS && userResult?.id) {
      // Sessions tab — prefetch sessions list. Best-effort: any
      // failure (backend down, expired session) does not block the
      // loader, the sessions tab will fall back to its client-side
      // useQuery which fires when the tab mounts for a signed-in user. Mirrors
      // Followup Promise.allSettled pattern.
      await context.queryClient
        .ensureQueryData({ ...sessionsQueryOptions(userResult.id), retry: false })
        .catch(() => undefined)
    }

    return null
  },
  component: Settings,
})
