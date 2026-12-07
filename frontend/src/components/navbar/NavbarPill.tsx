import { cn } from "@/utils/cn"

interface NavbarPillProps {
  isCompact: boolean
  isPhone?: boolean
  prefersReducedMotion: boolean
  children: React.ReactNode
}

/**
 * NavbarPill — the navbar's inner container.
 *
 * The parent <nav> has FIXED height (64px always, no layout shift).
 * This container fills that height and snaps between two flat states:
 * - Expanded: full width, no border-radius, no surface of its own
 * - Compact: a bounded solid surface with a 1px subtle border and no shadow
 *
 * No overlays, textures or continuous animation; layout properties snap at the
 * scroll hysteresis boundary. Neither state carries a shadow utility: Tailwind's
 * `shadow-none` computes to a stack of transparent shadows, not `none`.
 */
export function NavbarPill({
  isCompact,
  isPhone = false,
  prefersReducedMotion,
  children,
}: NavbarPillProps) {
  const dur = prefersReducedMotion ? "duration-0" : "duration-500"
  const ease = "ease-[var(--ease-premium)]"

  return (
    <div
      className={cn(
        "flex items-center box-border",
        isCompact && isPhone ? "w-[calc(100%-1rem)]" : "w-full",
        "transition-[transform,opacity]",
        dur,
        ease,
        isCompact
          ? [
              "relative mx-auto h-(--navbar-pill-h)",
              "max-w-(--navbar-pill-max-w) rounded-[var(--navbar-pill-radius)]",
              "bg-surface border border-border-subtle",
              isPhone ? "px-2" : "px-(--navbar-pill-px)",
            ]
          : [
              // Expanded: full width, full height, no decoration
              "h-full max-w-none rounded-none",
              "bg-transparent border border-transparent",
              "px-fluid-x",
            ]
      )}
    >
      <div className={cn("relative z-[1] flex w-full items-center", isCompact ? "gap-0" : "")}>
        {children}
      </div>
    </div>
  )
}
