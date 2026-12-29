import { createFileRoute } from "@tanstack/react-router"
import { Suspense } from "react"

import { FeatureErrorBoundary } from "@/components/error"
import { resolveLoaderLang } from "@/utils/loaderLang"

// TanStack Start code-splits route components and preloads the matched
// route chunk before hydration, so the page is imported statically, as in
// /dashboard. A nested React.lazy suspended during hydration and React
// re-inserted the page <title>/<meta> beside the server-rendered set.
import NewsDetail from "@/pages/NewsDetail"

function NewsDetailRoute() {
  const { id } = Route.useParams()
  return (
    <FeatureErrorBoundary key={id} featureName="news-detail">
      <Suspense fallback={null}>
        <NewsDetail />
      </Suspense>
    </FeatureErrorBoundary>
  )
}

export const Route = createFileRoute("/_auth/news/$id")({
  ssr: true,
  // Per-route SSR inherits `_auth.tsx` ssr:true. `newsDetailQueryOptions` uses
  // the page query's key shape `["news", id, language]`.
  loader: async ({ context, params }) => {
    // News details are not transferred by the router's dashboard-only hydration
    // allowlist. A server prefetch rendered the full article while the browser's
    // first render had no data, so React hit a hydration mismatch (#418) and
    // re-rendered the page. Keep SSR pending, as the events list does.
    if (import.meta.env.SSR) return
    // The news hooks load with this route, not with the application shell.
    const { newsDetailQueryOptions } = await import("@/api/hooks/news")
    // Best-effort browser warmup for client navigation; backend-down doesn't
    // crash the loader. NewsDetail's own useQuery refetches on mount with
    // normal error handling (no-data throws are swallowed here since this is
    // best-effort, not authoritative). The warmup does not retry: a 404 or
    // 5xx would otherwise hold the router's pending screen through the retry
    // back-off, and Back pressed on that screen loses the list position.
    await Promise.allSettled([
      context.queryClient.ensureQueryData({
        ...newsDetailQueryOptions(params.id, resolveLoaderLang()),
        retry: false,
      }),
    ])
  },
  component: NewsDetailRoute,
})
