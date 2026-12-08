import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"
import useFocusTrap, { type UseFocusTrapOptions } from "@/hooks/useFocusTrap"
import { X } from "lucide-react"
import { cn } from "@/utils/cn"

type DialogSize = "sm" | "md" | "lg"

const getDialogSizeClass = (size: DialogSize): string => {
  switch (size) {
    case "sm":
      return "sm:max-w-[24rem]"
    case "lg":
      return "sm:max-w-[42rem]"
    case "md":
      return "sm:max-w-[32rem]"
  }
}

export function shouldRenderDialog(
  open: boolean,
  portalNode: HTMLElement | null
): portalNode is HTMLElement {
  return open && portalNode !== null
}

export type DialogProps = {
  open: boolean
  onClose: () => void
  title?: ReactNode
  subtitle?: ReactNode
  children: ReactNode
  footer?: ReactNode
  /** Defaults to `md`. */
  size?: DialogSize
  /** When true, the dialog takes the full screen height on narrow viewports. */
  fullScreenOnMobile?: boolean
  className?: string
  bodyClassName?: string
  footerClassName?: string
  closeLabel?: string
  /** Accessible name used when the dialog intentionally has no visible title. */
  ariaLabel?: string
  initialFocus?: UseFocusTrapOptions["initialFocus"]
}

export function Dialog({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  size = "md",
  fullScreenOnMobile = false,
  className,
  bodyClassName,
  footerClassName,
  closeLabel,
  ariaLabel,
  initialFocus,
}: DialogProps) {
  const { t } = useTranslation("common")
  const resolvedCloseLabel = closeLabel ?? (t("buttons.close") || "Close")
  const [portalNode, setPortalNode] = useState<HTMLElement | null>(null)
  const dialogTitleId = useId()
  const dialogSubtitleId = useId()
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open) return
    const node = document.createElement("div")
    node.dataset.dialogRoot = "true"
    document.body.appendChild(node)
    setPortalNode(node)
    return () => {
      document.body.removeChild(node)
      setPortalNode(null)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [open])

  const dialogRef = useFocusTrap<HTMLDivElement>({
    // The portal is created lazily when the dialog opens. Delay trap
    // activation until its container exists so an open-on-mount dialog does
    // not miss the focus-trap effect's first commit.
    active: shouldRenderDialog(open, portalNode),
    onDeactivate: onClose,
    // The callback is only invoked for an open, committed dialog, whose close
    // button is always present in the same portal subtree.
    initialFocus: initialFocus ?? (() => closeButtonRef.current!),
    allowOutsideClick: true,
  })

  const labelledBy = title ? dialogTitleId : undefined
  const describedBy = subtitle ? dialogSubtitleId : undefined

  if (!shouldRenderDialog(open, portalNode)) {
    return null
  }

  return createPortal(
    <div
      className={cn(
        "fixed inset-0 z-overlay flex items-center justify-center overflow-y-auto",
        fullScreenOnMobile ? "p-0 sm:px-fluid-x sm:py-fluid-y" : "px-fluid-x py-fluid-y"
      )}
      role="presentation"
    >
      <div className="absolute inset-0 bg-drawer-overlay" aria-hidden="true" onClick={onClose} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-label={labelledBy ? undefined : (ariaLabel ?? resolvedCloseLabel)}
        aria-describedby={describedBy}
        className={cn(
          "relative z-surface w-full max-w-(--dialog-max-w)",
          getDialogSizeClass(size),
          fullScreenOnMobile
            ? "h-dvh max-h-dvh overflow-y-auto rounded-none border-border-subtle bg-surface px-4 pb-6 pt-5 text-text-primary sm:h-auto sm:rounded-xl sm:border sm:px-6 sm:pb-7 sm:shadow-md"
            : "max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border border-border-subtle bg-surface px-4 pb-6 pt-5 text-text-primary shadow-md sm:px-6 sm:pb-7",
          "focus:outline-none",
          className
        )}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            {title ? (
              <h2 id={dialogTitleId} className="text-detail-title font-semibold text-text-primary">
                {title}
              </h2>
            ) : null}
            {subtitle ? (
              <p id={dialogSubtitleId} className="text-sm text-text-secondary">
                {subtitle}
              </p>
            ) : null}
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-ring-premium"
          >
            <span className="sr-only">{resolvedCloseLabel}</span>
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <div className={cn("mt-5 space-y-5", bodyClassName)}>{children}</div>
        {footer ? (
          <div
            className={cn("mt-6 flex flex-col gap-3 sm:flex-row sm:justify-end", footerClassName)}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    portalNode
  )
}
