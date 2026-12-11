import type { ButtonHTMLAttributes, ReactNode } from "react"
import { cn } from "@/utils/cn"

type FilterChipProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  /** Selected state; the caller still sets the matching ARIA state. */
  active?: boolean
  /** Decorative leading icon. */
  icon?: ReactNode
}

/**
 * Canonical filter chip of every category row (ADR-057 "Filter chips"): a
 * 44px pill with 14px medium copy. Idle chips use the flat surface with a
 * 1px subtle border; the selected chip fills with the solid brand colour and
 * keeps a transparent border, so selecting a chip never shifts the row.
 * `data-active` marks the selected chip for styling hooks and for rows that
 * keep it in view.
 */
export function FilterChip({
  active = false,
  icon,
  className,
  children,
  ...rest
}: FilterChipProps) {
  return (
    <button
      type="button"
      data-active={active || undefined}
      className={cn(
        "inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-2 text-sm font-medium transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1",
        active
          ? "border-transparent bg-brand-solid text-on-brand"
          : "border-border-subtle bg-surface-mix text-text-secondary hover:border-border-strong hover:bg-surface-hover hover:text-text-primary",
        className
      )}
      {...rest}
    >
      {icon}
      {children}
    </button>
  )
}
