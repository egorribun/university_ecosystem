import React, { useEffect } from "react"
import ReactDOM from "react-dom"
import { m } from "framer-motion"
import { cn } from "@/utils/cn"
import useFocusTrap from "@/hooks/useFocusTrap"

/**
 * Width caps by `maxWidth`; every dialog is centred and never wider than its
 * cap. The steps follow MUI's xs-xl intent at calmer sizes: `xs` for a short
 * detail (achievement, QR), `sm`/`md` for small forms and pickers, `lg` for
 * the two-column create/edit forms (news, events).
 */
export const DIALOG_MAX_WIDTH: Readonly<Record<string, string>> = {
  xs: "max-w-[22rem]",
  sm: "max-w-[30rem]",
  md: "max-w-[40rem]",
  lg: "max-w-[52rem]",
  xl: "max-w-[64rem]",
}

// A11Y-65-01: Added useFocusTrap — traps Tab inside dialog, Escape calls onClose
// Wave 175 SW5: Added optional ariaLabelledBy + ariaDescribedBy for proper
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
  fullWidth: _fullWidth = false,
  children,
  ariaLabelledBy,
  ariaDescribedBy,
}: {
  open: boolean
  onClose: () => void
  maxWidth?: string
  /** Kept for MUI-style callers: the dialog always fills up to `maxWidth`. */
  fullWidth?: boolean
  children: React.ReactNode
  ariaLabelledBy?: string
  ariaDescribedBy?: string
}) {
  useEffect(() => {
    if (open) {
      document.body.style.overflow = "hidden"
    } else {
      document.body.style.overflow = ""
    }
    return () => {
      document.body.style.overflow = ""
    }
  }, [open])

  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open,
    onDeactivate: onClose,
  })

  if (!open) return null

  const maxWidthClasses = DIALOG_MAX_WIDTH[maxWidth] ?? DIALOG_MAX_WIDTH.md

  // Check if document is available (SSR check)
  if (typeof document === "undefined") return null

  // The modal layer sits above the navbar, the bottom nav and the floating
  // scroll-to-top button (`z-modal` > `--z-navbar` > the button's layer).
  return ReactDOM.createPortal(
    <div role="presentation" className="fixed inset-0 z-modal flex items-center justify-center p-4">
      <m.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 bg-drawer-overlay"
        onClick={onClose}
      />
      <m.div
        ref={dialogRef}
        initial={{ opacity: 0, scale: 0.95, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 10 }}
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
  className = "",
  id,
}: {
  children: React.ReactNode
  className?: string
  // Wave 175 SW5: Optional id for aria-labelledby wiring from parent Dialog.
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
  className = "",
  id,
}: {
  children: React.ReactNode
  className?: string
  // Wave 175 SW5: Optional id for aria-describedby wiring from parent Dialog.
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
  className = "",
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
