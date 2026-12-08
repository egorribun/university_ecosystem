import React, { createContext, useContext, useEffect } from "react"
import { useTranslation } from "react-i18next"
import { Loader2 } from "lucide-react"
import { cn } from "@/utils/cn"
import SmartImage from "@/components/media/SmartImage"

export type AlertSeverity = "info" | "error" | "warning" | "success"

// True where a PoliteRegion already announces the status text an Alert shows.
const AnnouncedStatus = createContext(false)

// Screen readers hear a status message from this region, which is mounted before
// any message: some skip a live region that is inserted already holding its text.
// Pass an empty message to clear it, so the same message shown again is
// announced again. It has no status role, so LiveRegionProvider's region stays
// the page's only hidden polite status region.
function PoliteRegion({ message }: { message: string }) {
  return (
    <div aria-live="polite" aria-atomic="true" className="sr-only">
      {message}
    </div>
  )
}

export function Alert({
  severity = "info",
  children,
  onClose,
  className = "",
}: {
  severity?: AlertSeverity
  children: React.ReactNode
  onClose?: () => void
  className?: string
}) {
  const { t } = useTranslation("common")
  const announced = useContext(AnnouncedStatus)
  const isError = severity === "error"
  // The status pairs the token contrast suite holds at 4.5:1 in both themes.
  // A 20% wash of the text colour itself left the copy near 3.9:1 in light,
  // and the success alert drew its text in the pale fill colour.
  const palette = {
    info: "bg-brand-subtle text-brand-subtle-text border-(--brand-main)/[calc(var(--opacity-dim)*100%)]",
    error: "bg-error-bg text-error-text border-(--error-text)/[calc(var(--opacity-dim)*100%)]",
    warning:
      "bg-warning-bg text-warning-text border-(--warning-text)/[calc(var(--opacity-dim)*100%)]",
    success:
      "bg-success-bg text-success-text border-(--success-text)/[calc(var(--opacity-dim)*100%)]",
  }

  return (
    <div
      // An error interrupts, and screen readers announce an inserted alert. Any
      // other severity is a polite status; where a PoliteRegion announces it,
      // the alert is not live itself, so the message is heard once.
      role={isError ? "alert" : "status"}
      aria-live={!isError && announced ? "off" : undefined}
      className={cn(
        "flex items-center gap-3 rounded-lg border px-4 py-3",
        palette[severity],
        className
      )}
    >
      <span className="flex-1 text-sm font-medium leading-relaxed">{children}</span>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common:buttons.close")}
          className="-my-3 -mr-2 inline-flex size-11 shrink-0 items-center justify-center rounded-xs transition hover:bg-black/[calc(var(--opacity-faint)*100%)] dark:hover:bg-white/[calc(var(--opacity-faint)*100%)]"
        >
          ×
        </button>
      )}
    </div>
  )
}

/**
 * An inline success, info or warning message that screen readers hear: keep it
 * mounted and pass the message while it should show. Render errors as an Alert,
 * which announces itself.
 */
export function StatusMessage({
  message,
  severity = "info",
  className,
}: {
  message: string | null | undefined
  severity?: Exclude<AlertSeverity, "error">
  className?: string
}) {
  return (
    <>
      <PoliteRegion message={message ?? ""} />
      {message ? (
        <AnnouncedStatus.Provider value>
          <Alert severity={severity} className={className}>
            {message}
          </Alert>
        </AnnouncedStatus.Provider>
      ) : null}
    </>
  )
}

export function Chip({
  label,
  color = "default",
  className = "",
  ...props
}: {
  label: string
  color?: "default" | "success" | "primary"
  className?: string
} & React.HTMLAttributes<HTMLSpanElement>) {
  // Each tone is a status pair the token contrast suite holds at 4.5:1 in both
  // themes. The former primary tint (accent text on a 10% accent wash) gave
  // 4.39:1 at this 12px size, and the success tone used the pale fill colour
  // as its text.
  const colorMap = {
    default: "text-text-secondary bg-surface-hover border-border-subtle",
    success:
      "text-success-text bg-success-bg border-(--success-text)/[calc(var(--opacity-dim)*100%)]",
    primary:
      "text-brand-subtle-text bg-brand-subtle border-(--brand-main)/[calc(var(--opacity-dim)*100%)]",
  }

  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium",
        colorMap[color],
        className
      )}
      {...props}
    >
      {label}
    </span>
  )
}

export function Avatar({
  src,
  alt,
  imgProps,
  className = "",
}: {
  src: string
  alt: string
  imgProps?: React.ImgHTMLAttributes<HTMLImageElement>
  className?: string
}) {
  return (
    <div
      className={cn("relative overflow-hidden rounded-full border border-border-subtle", className)}
    >
      <div className="relative h-full w-full overflow-hidden rounded-full bg-surface-hover">
        <SmartImage
          srcRaw={src}
          alt={alt}
          className="h-full w-full object-cover"
          responsiveWidths={[64, 96, 128, 196]}
          sizes="(max-width: 40rem) 6rem, 9rem"
          {...imgProps}
        />
      </div>
    </div>
  )
}

export function Skeleton({
  variant,
  width,
  height,
  className = "",
  style,
}: {
  variant?: "circular" | "rectangular" | "rounded" | "text"
  width?: string | number
  height?: string | number
  className?: string
  style?: React.CSSProperties
}) {
  return (
    <div
      aria-busy="true"
      className={cn(
        "animate-pulse motion-reduce:animate-none bg-surface-hover",
        variant === "circular"
          ? "rounded-full"
          : variant === "rounded"
            ? "rounded-xl"
            : "rounded-none",
        className
      )}
      style={{
        width: typeof width === "number" ? `${width * 0.0625}rem` : width,
        height: typeof height === "number" ? `${height * 0.0625}rem` : height,
        ...style,
      }}
    />
  )
}

export function CircularProgress({
  size = 24,
  color,
  className = "",
}: {
  size?: number
  color?: string
  className?: string
}) {
  return (
    <Loader2
      className={cn(
        "animate-spin motion-reduce:animate-none",
        color === "inherit" ? "text-current" : "text-brand",
        className
      )}
      width={size}
      height={size}
      aria-hidden="true"
    />
  )
}

export function Snackbar({
  open,
  onClose,
  autoHideDuration,
  anchorOrigin,
  message,
  severity = "info",
  children,
  className = "",
}: {
  open: boolean
  onClose: () => void
  autoHideDuration?: number
  anchorOrigin?: { vertical: string; horizontal: string }
  /** The text the toast shows, which screen readers hear. */
  message: string
  severity?: AlertSeverity
  children: React.ReactNode
  className?: string
}) {
  useEffect(() => {
    if (open && autoHideDuration) {
      const timer = setTimeout(onClose, autoHideDuration)
      return () => clearTimeout(timer)
    }
  }, [open, autoHideDuration, onClose])

  // Edge-anchored toasts clear the shell chrome instead of overlapping it: a page's
  // content renders inside MainLayout's <main>, a stacking context (its
  // view-transition-name), so a toast there paints under the sticky navbar and the
  // phone's bottom navigation whatever its z-index. Below `md` the bottom offset
  // adds the bottom navigation and the safe area, as the shared ui Snackbar does.
  const positionClasses =
    anchorOrigin?.vertical === "bottom"
      ? "bottom-[calc(var(--bottom-nav-h)+var(--safe-area-bottom)+1rem)] md:bottom-8"
      : anchorOrigin?.vertical === "top"
        ? "top-[calc(var(--navbar-height)+1rem)]"
        : "top-1/2 -translate-y-1/2"
  const horizontalClasses =
    anchorOrigin?.horizontal === "center"
      ? "left-1/2 -translate-x-1/2"
      : anchorOrigin?.horizontal === "right"
        ? "right-8"
        : "left-8"
  const isError = severity === "error"

  return (
    <>
      {/* The region announces every severity but an error, whose toast is an
          alert that announces itself. It empties when the snackbar closes. */}
      <PoliteRegion message={open && !isError ? message : ""} />
      {open && (
        <div
          // A new severity mounts a new toast: an alert inserted in place of a
          // status is announced, where a role changed in place may not be.
          key={severity}
          className={cn(
            "fixed pointer-events-none [&>*]:pointer-events-auto z-toast",
            positionClasses,
            horizontalClasses,
            className
          )}
        >
          <AnnouncedStatus.Provider value={!isError}>{children}</AnnouncedStatus.Provider>
        </div>
      )}
    </>
  )
}
