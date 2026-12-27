import { memo } from "react"
import { Skeleton } from "@/components/ui/Skeleton"

export const NewsCardSkeleton = memo(() => {
  return (
    <article
      aria-busy="true"
      className="relative flex h-full w-full flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary"
    >
      {/* Image area */}
      <div className="h-48 shrink-0 bg-input-mix sm:h-52">
        <Skeleton className="h-full w-full" rounded={false} aria-hidden />
      </div>

      {/* Content area */}
      <div className="flex flex-1 flex-col gap-4 p-5">
        <Skeleton width="70%" height="1.25rem" aria-hidden />

        <div className="space-y-2">
          <Skeleton width="100%" height="0.875rem" aria-hidden />
          <Skeleton width="90%" height="0.875rem" aria-hidden />
        </div>

        <div className="mt-auto flex items-center gap-4 border-t border-border-subtle pt-3">
          <Skeleton width="3rem" height="1rem" aria-hidden />
          <Skeleton width="3rem" height="1rem" aria-hidden />
        </div>
      </div>
    </article>
  )
})

NewsCardSkeleton.displayName = "NewsCardSkeleton"
