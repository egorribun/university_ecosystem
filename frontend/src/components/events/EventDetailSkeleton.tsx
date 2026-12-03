/**
 * EventDetailSkeleton — loading placeholder matching detail page layout.
 * Pattern source: components/news/NewsDetailSkeleton.tsx
 */

export function EventDetailSkeleton() {
  return (
    <div className="events-theme relative min-h-screen overflow-clip" aria-busy="true">
      <div className="relative z-[1] px-4 sm:px-6 md:px-10 lg:px-14 pb-20 pt-6 sm:pt-8">
        <div className="max-w-4xl 2xl:max-w-5xl space-y-6">
          {/* Back button skeleton */}
          <div className="h-10 w-28 rounded-xl bg-surface-hover animate-pulse" />

          {/* Category badge */}
          <div className="h-6 w-24 rounded-full bg-surface-hover animate-pulse" />

          {/* Title */}
          <div className="space-y-2">
            <div className="h-8 w-[65%] rounded-lg bg-surface-hover animate-pulse" />
            <div className="h-8 w-[40%] rounded-lg bg-surface-hover animate-pulse" />
          </div>

          {/* Meta pills */}
          <div className="flex gap-2">
            <div className="h-8 w-32 rounded-full bg-surface-hover animate-pulse" />
            <div className="h-8 w-40 rounded-full bg-surface-hover animate-pulse" />
            <div className="h-8 w-28 rounded-full bg-surface-hover animate-pulse" />
          </div>

          {/* Hero image placeholder */}
          <div className="w-full aspect-video rounded-xl border border-border-subtle bg-surface-hover overflow-hidden animate-pulse" />

          {/* Body content */}
          <div className="space-y-3">
            <div className="h-4 w-[96%] rounded bg-surface-hover animate-pulse" />
            <div className="h-4 w-[90%] rounded bg-surface-hover animate-pulse" />
            <div className="h-4 w-[80%] rounded bg-surface-hover animate-pulse" />
            <div className="h-4 w-[70%] rounded bg-surface-hover animate-pulse" />
          </div>

          {/* Related events skeleton */}
          <div className="pt-8 space-y-4">
            <div className="h-6 w-40 rounded bg-surface-hover animate-pulse" />
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="rounded-xl border border-border-subtle bg-surface overflow-hidden animate-pulse"
                >
                  <div className="h-32 bg-surface-hover" />
                  <div className="p-4 space-y-2">
                    <div className="h-4 w-[80%] rounded bg-surface-hover" />
                    <div className="h-3 w-[50%] rounded bg-surface-hover" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
