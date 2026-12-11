import { Skeleton } from "@/components/ui/Skeleton"

export function NewsDetailSkeleton() {
  return (
    <div aria-busy="true" className="news-theme relative min-h-screen">
      <div className="relative z-[1] px-4 sm:px-6 md:px-10 lg:px-14 py-8">
        <div className="max-w-4xl space-y-6">
          <Skeleton width="6rem" height="2.5rem" rounded="9999rem" />
          <Skeleton width="65%" height="2.75rem" />
          <div className="flex flex-wrap gap-3">
            <Skeleton width="10rem" height="1.75rem" rounded="9999rem" />
            <Skeleton width="7rem" height="1.75rem" rounded="9999rem" />
          </div>
          <div className="overflow-hidden rounded-xl border border-border-subtle bg-surface shadow-xs">
            <Skeleton className="w-full" height="22rem" rounded={false} />
          </div>
          <div className="space-y-4 rounded-xl border border-border-subtle bg-surface p-8 shadow-xs">
            <Skeleton width="100%" height="1rem" />
            <Skeleton width="96%" height="1rem" />
            <Skeleton width="90%" height="1rem" />
            <Skeleton width="80%" height="1rem" />
          </div>
        </div>
      </div>
    </div>
  )
}
