import { createFileRoute } from "@tanstack/react-router"
import * as v from "valibot"

import { newsSearchSchema } from "@/features/news/searchSchema"
import { resolveLoaderLang } from "@/utils/loaderLang"

// TanStack Start code-splits route components and preloads the matched
// route chunk before hydration, so the page is imported statically, as in
// /dashboard. A nested React.lazy suspended during hydration and React
// re-inserted the page <title>/<meta> beside the server-rendered set.
import News from "@/pages/News"

export const Route = createFileRoute("/_auth/news/")({
  ssr: true,
  // Per-route SSR enabled. Inherits `_auth.tsx` ssr:true.
  // Loader prefetches first page of cursor-paginated news
  // articles into per-request QueryClient (SsrRoot) so SSR
  // HTML ships with real article cards rather than skeletons. News is
  // content-heavy + prime SSR candidate (high traffic, SEO-relevant).
  // `prefetchNewsListQuery` factory added mirrors events.ts:
  // 261-272 pattern — same cursor pagination shape so SSR + client
  // paths share queryKey identity.
  loader: async ({ context }) => {
    // News lists are not transferred by the router's dashboard-only hydration
    // allowlist. Keep SSR pending instead of fetching data that the browser
    // cannot hydrate on first render (matches events.index.tsx).
    if (import.meta.env.SSR) return

    // The news hooks load with this route, not with the application shell.
    const { NEWS_PAGE_SIZE, prefetchNewsListQuery } = await import("@/api/hooks/news")

    // Promise.allSettled — best-effort prefetch
    // NO_FCP guard). If backend is unreachable the route still renders
    // skeletons; client useInfiniteQuery refetches on mount.
    await Promise.allSettled([
      prefetchNewsListQuery(context.queryClient, {
        language: resolveLoaderLang(),
        limit: NEWS_PAGE_SIZE,
      }),
    ])
  },
  // The loader only warms the first feed page. Category, sort and search
  // params filter on the client, so re-running it on every search change only
  // risked the router's pending UI replacing the page (and its scroll
  // position) mid-switch; React Query owns freshness after entry.
  shouldReload: false,
  validateSearch: (search: Record<string, unknown>) => v.parse(newsSearchSchema, search),
  component: News,
})
