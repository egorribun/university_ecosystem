import { useId, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { cn } from "@/utils/cn"
import useFocusTrap from "@/hooks/useFocusTrap"
import { AnimatePresence, m } from "framer-motion"

export interface ConfirmDialogProps {
  open: boolean
  title: string
  message: string
  confirmText: string
  cancelText: string
  variant?: "danger" | "warning" | "default"
  onConfirm: () => void
  onCancel: () => void
  isLoading?: boolean
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmText,
  cancelText,
  variant,
  onConfirm,
  onCancel,
  isLoading = false,
}: ConfirmDialogProps) {
  const titleId = useId()
  const messageId = useId()
  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open,
    allowOutsideClick: false,
    // Handle Escape without releasing containment until the owner closes the dialog.
    escapeDeactivates: false,
  })

  return (
    <AnimatePresence>
      {open && (
        <BodyPortal key="confirm-dialog">
          <m.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-modal flex items-center justify-center bg-drawer-overlay p-4"
            role="presentation"
          >
            <m.div
              ref={dialogRef}
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return
                event.preventDefault()
                event.stopPropagation()
                if (!isLoading) onCancel()
              }}
              role="alertdialog"
              aria-modal="true"
              aria-labelledby={titleId}
              aria-describedby={messageId}
              initial={{ scale: 0.9, opacity: 0, y: 20 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.9, opacity: 0, y: 20 }}
              className="w-full max-w-[28rem] overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary shadow-md"
            >
              <div className="flex flex-col gap-4 p-6 sm:p-8">
                <h3 id={titleId} className="text-xl font-semibold tracking-tight">
                  {title}
                </h3>
                <p id={messageId} className="text-base leading-relaxed text-text-secondary">
                  {message}
                </p>
                <div className="flex justify-end gap-3 pt-4">
                  <button
                    type="button"
                    onClick={onCancel}
                    disabled={isLoading}
                    className="min-h-11 rounded-lg border border-border-subtle bg-surface px-5 py-2.5 text-sm font-medium text-text-primary transition-colors hover:bg-surface-hover focus-ring-premium disabled:opacity-50 disabled:pointer-events-none"
                  >
                    {cancelText}
                  </button>
                  <button
                    type="button"
                    onClick={onConfirm}
                    disabled={isLoading}
                    aria-busy={isLoading}
                    className={cn(
                      "flex min-h-11 items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-medium transition-colors focus-ring-premium disabled:opacity-50 disabled:pointer-events-none",
                      variant === "danger"
                        ? "bg-error-text text-inverse-text"
                        : variant === "warning"
                          ? "bg-warning-text text-inverse-text"
                          : "bg-brand-solid text-on-brand hover:bg-brand-solid-hover"
                    )}
                  >
                    {isLoading && (
                      <div
                        className="h-4 w-4 animate-spin rounded-full border-2 border-current/30 border-t-current"
                        aria-hidden="true"
                      />
                    )}
                    {confirmText}
                  </button>
                </div>
              </div>
            </m.div>
          </m.div>
        </BodyPortal>
      )}
    </AnimatePresence>
  )
}

/**
 * Renders the open dialog at the end of <body>. Pages render inside MainLayout's
 * <main>, whose view-transition-name makes it a stacking context: there even a
 * z-modal overlay paints under the sticky navbar and the bottom navigation, which
 * stay bright and clickable beside an aria-modal dialog. The portal exists only
 * while the dialog is open or exiting (AnimatePresence keeps this child mounted for
 * the exit animation), so a closed dialog renders nothing on the server or the
 * client, and the server never renders a portal.
 */
function BodyPortal({ children }: { children: ReactNode }) {
  if (typeof document === "undefined") return null
  return createPortal(children, document.body)
}
