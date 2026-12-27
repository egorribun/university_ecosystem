import React, { useEffect, useSyncExternalStore } from "react"
import ReactDOM from "react-dom"
import { m } from "framer-motion"
import { cn } from "@/utils/cn"
import useFocusTrap from "@/hooks/useFocusTrap"
import useMediaQuery from "@/hooks/useMediaQuery"
import {
  omitWhenReducedMotion,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

const subscribeToNothing = () => () => {}
const getClientSnapshot = () => true
const getServerSnapshot = () => false

/**
 * Width caps by `maxWidth`; every dialog is centred and never wider than its
 * cap. The steps follow MUI's xs-xl intent at calmer sizes: `xs` for a short
 * detail (achievement, QR), `sm`/`md` for small forms and pickers, `lg` for
 * the two-column create/edit forms (news, events).
 */
const DIALOG_MAX_WIDTH: Readonly<Record<string, string>> = {
  xs: "max-w-[22rem]",
  sm: "max-w-[30rem]",
  md: "max-w-[40rem]",
  lg: "max-w-[52rem]",
  xl: "max-w-[64rem]",
}

// A11Y-65-01: Added useFocusTrap — traps Tab inside dialog, Escape calls onClose
// Added optional ariaLabelledBy + ariaDescribedBy for proper
// screen-reader announcements (parent supplies DialogTitle/Content IDs via
// useId() — see the Settings → Account QR (ProfileSection.tsx) and
// achievement (SettingsAccount.tsx) dialogs). Both props are
// OPTIONAL — existing consumers (Settings sections) continue working without
// labelledby/describedby; the dialog still has role="dialog" + aria-modal
// so the focused element identifies the modal context.
export function Dialog({
  open,
  onClose,
  maxWidth = "md",
  children,
  ariaLabelledBy,
  ariaDescribedBy,
  keepTrapOnEscape = false,
}: {
  open: boolean
  onClose: () => void
  /** For a form that may stay open after Escape, to ask about unsaved text. */
  keepTrapOnEscape?: boolean
  maxWidth?: string
  /** Kept for MUI-style callers: the dialog always fills up to `maxWidth`. */
  fullWidth?: boolean
  children: React.ReactNode
  ariaLabelledBy?: string
  ariaDescribedBy?: string
}) {
  const isClient = useSyncExternalStore(subscribeToNothing, getClientSnapshot, getServerSnapshot)
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  useEffect(() => {
    if (!open) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [open])

  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open && isClient,
    onDeactivate: onClose,
    onEscape: keepTrapOnEscape ? onClose : undefined,
  })

  if (!open || !isClient) return null

  const maxWidthClasses = DIALOG_MAX_WIDTH[maxWidth] ?? DIALOG_MAX_WIDTH.md

  // The modal layer sits above the navbar, the bottom nav and the floating
  // scroll-to-top button (`z-modal` > `--z-navbar` > the button's layer).
  return ReactDOM.createPortal(
    <div role="presentation" className="fixed inset-0 z-modal flex items-center justify-center p-4">
      <m.div
        initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0 })}
        animate={{ opacity: 1 }}
        exit={omitWhenReducedMotion(prefersReducedMotion, { opacity: 0 })}
        transition={reducedMotionTransition(prefersReducedMotion, undefined)}
        className="fixed inset-0 bg-drawer-overlay"
        onClick={onClose}
      />
      <m.div
        ref={dialogRef}
        initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0, scale: 0.95, y: 10 })}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={omitWhenReducedMotion(prefersReducedMotion, { opacity: 0, scale: 0.95, y: 10 })}
        transition={reducedMotionTransition(prefersReducedMotion, undefined)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        // Every dialog fills the width up to its `maxWidth` cap. `fullWidth`
        // used to drop the cap, so `maxWidth="xs" fullWidth` dialogs spanned
        // the page. A tall dialog scrolls inside the viewport.
        className={cn(
          "relative z-surface max-h-[calc(100dvh-2rem)] w-full overflow-y-auto rounded-xl border border-border-subtle bg-surface",
          maxWidthClasses
        )}
      >
        {children}
      </m.div>
    </div>,
    document.body
  )
}

export function DialogTitle({
  children,
  className,
  id,
}: {
  children: React.ReactNode
  className?: string
  // Optional id for aria-labelledby wiring from parent Dialog.
  id?: string
}) {
  return (
    <h2
      id={id}
      className={cn(
        "px-6 pt-6 pb-3 text-lg font-semibold tracking-tight text-text-primary border-b border-border-subtle",
        className
      )}
    >
      {children}
    </h2>
  )
}

export function DialogContent({
  children,
  className,
  id,
}: {
  children: React.ReactNode
  className?: string
  // Optional id for aria-describedby wiring from parent Dialog.
  id?: string
}) {
  return (
    <div id={id} className={cn("px-6 py-4 text-text-secondary leading-relaxed", className)}>
      {children}
    </div>
  )
}

export function DialogActions({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        "flex items-center justify-end gap-3 border-t border-border-subtle px-6 py-4",
        className
      )}
    >
      {children}
    </div>
  )
}
