/**
 * EventDetailNavigation — prev/next event navigation links.
 * Pattern source: components/news/NewsDetailNavigation.tsx
 */

import { Link } from "@tanstack/react-router"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { useTranslation } from "react-i18next"

interface EventDetailNavigationProps {
  prevId: string | null
  nextId: string | null
  prevTitle: string | null
  nextTitle: string | null
}

export function EventDetailNavigation({
  prevId,
  nextId,
  prevTitle,
  nextTitle,
}: EventDetailNavigationProps) {
  const { t } = useTranslation(["events"])

  if (!prevId && !nextId) return null

  return (
    // Phones stack the two cards so each title has the full width; titles wrap
    // to two lines before they are cut off.
    <nav
      aria-label={t("events:detail.nav.label")}
      className="mt-10 flex flex-col gap-3 sm:flex-row sm:items-stretch sm:gap-4"
    >
      {/* Previous event */}
      {prevId ? (
        <Link
          to="/events/$id"
          params={{ id: prevId }}
          className="group flex flex-1 items-center gap-3 rounded-xl border border-border-subtle bg-surface px-4 py-3 transition-colors duration-fast hover:border-border-strong hover:bg-surface-hover min-h-[44px] focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2"
        >
          <ChevronLeft
            size={16}
            className="shrink-0 text-(--text-secondary) transition-transform duration-fast group-hover:-translate-x-0.5"
          />
          <div className="min-w-0">
            <div className="text-xs font-medium text-(--text-secondary)">
              {t("events:detail.nav.prev")}
            </div>
            <div className="text-sm font-semibold text-text-primary line-clamp-2 transition-colors duration-fast group-hover:text-brand">
              {prevTitle}
            </div>
          </div>
        </Link>
      ) : (
        <div className="hidden flex-1 sm:block" />
      )}

      {/* Next event */}
      {nextId ? (
        <Link
          to="/events/$id"
          params={{ id: nextId }}
          className="group flex flex-1 items-center justify-end gap-3 rounded-xl border border-border-subtle bg-surface px-4 py-3 transition-colors duration-fast hover:border-border-strong hover:bg-surface-hover text-right min-h-[44px] focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2"
        >
          <div className="min-w-0">
            <div className="text-xs font-medium text-(--text-secondary)">
              {t("events:detail.nav.next")}
            </div>
            <div className="text-sm font-semibold text-text-primary line-clamp-2 transition-colors duration-fast group-hover:text-brand">
              {nextTitle}
            </div>
          </div>
          <ChevronRight
            size={16}
            className="shrink-0 text-(--text-secondary) transition-transform duration-fast group-hover:translate-x-0.5"
          />
        </Link>
      ) : (
        <div className="hidden flex-1 sm:block" />
      )}
    </nav>
  )
}
