import { type FC } from "react"
import { Skeleton } from "@/components/ui/Skeleton"

/**
 * Loading placeholder with the event card's own box model: the same bordered
 * container (and its `events-card` container queries), the edge-to-edge
 * `h-48 sm:h-52` hero and the content column's padding, gaps and line boxes.
 * Each bar is one line box tall (`1lh`) inside a row that carries the card
 * row's typography, so the grid keeps its height when the cards replace it.
 */
export const EventCardSkeleton: FC = () => {
  return (
    <div
      aria-busy="true"
      className="events-card-container flex h-full w-full flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface shadow-xs"
    >
      <Skeleton rounded={false} className="h-48 w-full shrink-0 sm:h-52" />

      <div className="flex flex-1 flex-col gap-2.5 p-4 pt-3">
        {/* Title */}
        <div className="events-card-title font-semibold leading-snug">
          <Skeleton className="h-[1lh] w-3/4" />
        </div>
        {/* Date range and location rows */}
        <div className="text-xs">
          <Skeleton className="h-[1lh] w-3/5" />
        </div>
        <div className="text-xs">
          <Skeleton className="h-[1lh] w-2/5" />
        </div>
        {/* Description preview; hidden with the card's own on narrow cards */}
        <div className="events-card-preview mt-0.5 text-xs leading-relaxed">
          <Skeleton className="h-[1lh] w-full" />
        </div>
        {/* Footer: participants and status */}
        <div className="events-card-footer mt-auto flex items-center justify-between border-t border-border-subtle pt-2 text-xs">
          <Skeleton className="h-[1lh] w-8" />
          <Skeleton className="h-[1lh] w-1/3" />
        </div>
      </div>
    </div>
  )
}
