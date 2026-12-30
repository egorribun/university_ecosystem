import { onlineManager } from "@tanstack/react-query"
import { createFileRoute } from "@tanstack/react-router"
import * as v from "valibot"
import { scheduleGroupsQueryOptions, pageScheduleQueryOptions } from "@/api/hooks/schedule"
import { currentUserQueryOptions } from "@/api/hooks/users"
import { scheduleSearchSchema } from "@/features/schedule/schema"
import { resolveLoaderLang } from "@/utils/loaderLang"

// TanStack Start code-splits route components and preloads the matched
// route chunk before hydration, so the page is imported statically, as in
// /dashboard. A nested React.lazy suspended during hydration and React
// re-inserted the page <title>/<meta> beside the server-rendered set.
import Schedule from "@/pages/Schedule"

export const Route = createFileRoute("/_auth/schedule")({
  ssr: true,
  // Schedule.tsx renders on the server (its browser APIs sit in effects and
  // conditional dialogs), but keeps data out of that render: the router
  // transfers only dashboard queries to the browser, so anything fetched on the
  // server is thrown away and the browser asks again. The loader therefore does
  // nothing on the server.
  //
  // On client navigation it warms up /users/me and /groups, and then the lessons
  // of the user's group. The prefetches do not retry: the router shows its
  // pending screen until the loader settles, so a 5xx must fail at once into the
  // page, whose own queries keep their retry back-off behind the page's loading
  // and error states.
  validateSearch: (search: Record<string, unknown>) => v.parse(scheduleSearchSchema, search),
  loader: async ({ context }) => {
    if (import.meta.env.SSR || !onlineManager.isOnline()) return
    const [userResult] = await Promise.allSettled([
      context.queryClient.ensureQueryData({ ...currentUserQueryOptions(), retry: false }),
      context.queryClient.ensureQueryData({ ...scheduleGroupsQueryOptions(), retry: false }),
    ])
    if (
      onlineManager.isOnline() &&
      userResult.status === "fulfilled" &&
      userResult.value &&
      typeof userResult.value.group_id === "string"
    ) {
      await context.queryClient
        .ensureQueryData({
          ...pageScheduleQueryOptions(userResult.value.group_id, false, resolveLoaderLang()),
          retry: false,
        })
        .catch(() => undefined)
    }
  },
  component: Schedule,
})
