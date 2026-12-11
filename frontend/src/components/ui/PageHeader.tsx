import type { LucideIcon } from "lucide-react"
import type { ReactNode } from "react"
import { cn } from "@/utils/cn"

interface PageHeaderProps {
  /** Page icon, shown in a 44px tile before the title from the `sm` breakpoint. */
  icon: LucideIcon
  /** Page title. It is the page's `<h1>` and its only direct text. */
  title: string
  /** Short pill after the title: a count, a group name or a one-word label. */
  badge?: ReactNode
  /**
   * Accessible name of a live count badge. When set, the badge is a status
   * region announced as "Title: n"; the heading name stays the bare title.
   */
  badgeLabel?: string
  /** Search field: a full-width row on phones, a fixed-width column from `sm`. */
  search?: ReactNode
  /** Trailing controls (add, export, icon buttons) at the end of the title row. */
  actions?: ReactNode
  /** Further header rows such as status tabs or a status card, 16px apart. */
  children?: ReactNode
  /** Outer spacing chosen by the page (see ADR-057 "Page header"). */
  className?: string
}

/**
 * Canonical page header of every main page (ADR-057 "Page header"): icon
 * tile, `text-fluid-h1` semibold title, optional pill badge, optional search
 * and trailing actions. The title group wraps (`flex-wrap min-w-0`) and the
 * title breaks inside long words, so a long title or badge never overflows a
 * 320px phone. The badge sits outside the `<h1>` so the heading's accessible
 * name is exactly the title; its `text-fluid-h3` size keeps it in proportion
 * to the fluid title.
 */
export function PageHeader({
  icon: Icon,
  title,
  badge,
  badgeLabel,
  search,
  actions,
  children,
  className,
}: PageHeaderProps) {
  return (
    <header className={cn("space-y-4", className)}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1">
          <span
            aria-hidden="true"
            className="hidden h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-surface text-text-primary sm:flex"
          >
            <Icon size={20} strokeWidth={2.2} />
          </span>
          <h1 className="min-w-0 max-w-full break-words text-fluid-h1 font-semibold tracking-tight text-text-primary">
            {title}
          </h1>
          {badge != null && (
            <span
              role={badgeLabel ? "status" : undefined}
              aria-label={badgeLabel}
              className="inline-flex max-w-full items-center rounded-full border border-border-subtle bg-surface px-3 py-1.5 text-fluid-h3 font-medium leading-tight break-words tabular-nums text-text-secondary"
            >
              {badge}
            </span>
          )}
        </div>
        {search && <div className="relative w-full sm:ml-auto sm:w-64 lg:w-72">{search}</div>}
        {actions && (
          <div className={cn("flex shrink-0 items-center gap-2", !search && "ml-auto")}>
            {actions}
          </div>
        )}
      </div>
      {children}
    </header>
  )
}
