import { useEffect, useId, useRef } from "react"
import { cn } from "@/utils/cn"
import { BodyPortal } from "@/components/ui/BodyPortal"
import useFocusTrap from "@/hooks/useFocusTrap"
import { useIsClient } from "@/hooks/useIsClient"
import useMediaQuery from "@/hooks/useMediaQuery"
import { AnimatePresence, m } from "framer-motion"
import {
  omitWhenReducedMotion,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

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
  fallbackReturnFocus?: () => HTMLElement | null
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
  fallbackReturnFocus,
}: ConfirmDialogProps) {
  const titleId = useId()
  const messageId = useId()
  const isClient = useIsClient()
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open && isClient,
    allowOutsideClick: false,
    fallbackReturnFocus,
    // Handle Escape without releasing containment until the owner closes the dialog.
    onEscape: () => {
      if (!isLoading) onCancel()
    },
  })
  const wasLoadingRef = useRef(isLoading)
  useEffect(() => {
    const wasLoading = wasLoadingRef.current
    wasLoadingRef.current = open ? isLoading : false
    if (!open || !isClient) return
    const dialog = dialogRef.current!
    if (isLoading) {
      if (document.activeElement !== dialog) {
        dialog.focus({ preventScroll: true })
      }
      return
    }
    if (wasLoading && !dialog.contains(document.activeElement)) {
      dialog.focus({ preventScroll: true })
    }
  }, [isLoading, open, isClient, dialogRef])

  return (
    <BodyPortal>
      <AnimatePresence>
        {open && (
          <m.div
            key="confirm-dialog"
            initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0 })}
            animate={{ opacity: 1 }}
            exit={omitWhenReducedMotion(prefersReducedMotion, { opacity: 0 })}
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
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
              initial={reducedMotionInitial(prefersReducedMotion, {
                scale: 0.9,
                opacity: 0,
                y: 20,
              })}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.9, opacity: 0, y: 20 })}
              transition={reducedMotionTransition(prefersReducedMotion, undefined)}
              className="w-full max-w-[28rem] max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border border-border-subtle bg-surface text-text-primary shadow-md"
            >
              <div className="flex flex-col gap-4 p-6 sm:p-8">
                <h3 id={titleId} className="text-xl font-semibold tracking-tight">
                  {title}
                </h3>
                <p id={messageId} className="text-base leading-relaxed text-text-secondary">
                  {message}
                </p>
                <div className="flex flex-wrap justify-end gap-3 pt-4">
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
                        className="h-4 w-4 animate-spin motion-reduce:animate-none rounded-full border-2 border-current/30 border-t-current"
                        aria-hidden="true"
                      />
                    )}
                    {confirmText}
                  </button>
                </div>
              </div>
            </m.div>
          </m.div>
        )}
      </AnimatePresence>
    </BodyPortal>
  )
}
