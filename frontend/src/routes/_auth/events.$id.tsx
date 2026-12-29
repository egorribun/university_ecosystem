import { createFileRoute } from "@tanstack/react-router"
import { Suspense } from "react"

import { FeatureErrorBoundary } from "@/components/error"
import { resolveLoaderLang } from "@/utils/loaderLang"

// TanStack Start code-splits route components and preloads the matched
// route chunk before hydration, so the page is imported statically, as in
// /dashboard. A nested React.lazy suspended during hydration and React
// re-inserted the page <title>/<meta> beside the server-rendered set.
import EventDetail from "@/pages/EventDetail"

function EventDetailRoute() {
  const { id } = Route.useParams()
  return (
    <FeatureErrorBoundary key={id}>
      <Suspense
        fallback={
          <div className="events-theme flex min-h-(--h-hero-md) w-full items-center justify-center">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
          </div>
        }
      >
        <EventDetail />
      </Suspense>
    </FeatureErrorBoundary>
  )
}

export const Route = createFileRoute("/_auth/events/$id")({
  ssr: true,
  // Per-route SSR inherits `_auth.tsx` ssr:true. `eventDetailQueryOptions` is the
  // pure factory shared with the page's own query.
  loader: async ({ context, params }) => {
    // Event details are not transferred by the router's dashboard-only hydration
    // allowlist. A server prefetch rendered the full event while the browser's
    // first render had no data, so React hit a hydration mismatch (#418) and
    // re-rendered the page. Keep SSR pending, as the events list does.
    if (import.meta.env.SSR) return
    // The events hooks load with this route, not with the application shell.
    const { eventDetailQueryOptions } = await import("@/api/hooks/events")
    // Best-effort browser warmup for client navigation; backend-down doesn't
    // crash the loader. EventDetail's own useQuery refetches on mount with
    // normal error handling (cached or error UI). The warmup does not retry,
    // so a failure does not hold the router's pending screen.
    const language = resolveLoaderLang()
    await Promise.allSettled([
      context.queryClient.ensureQueryData({
        ...eventDetailQueryOptions(params.id, language),
        retry: false,
      }),
    ])
  },
  component: EventDetailRoute,
})
