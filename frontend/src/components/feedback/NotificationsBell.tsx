import { lazy, Suspense, useState, useRef, useEffect } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"
import { AnimatePresence, m, Variants } from "framer-motion"
import {
  Bell,
  CheckCheck,
  Trash2,
  Loader2,
  Info,
  ChevronDown,
  MessageCircle,
  Calendar,
} from "lucide-react"
import { useIsClient } from "@/hooks/useIsClient"
import { useNotifications, type NotificationMutationFailure } from "@/hooks/useNotifications"
import { cn } from "@/utils/cn"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useScheduleClock } from "@/hooks/useScheduleClock"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { getNotificationTime } from "./notificationTime"

// The question is rarely asked: its dialog is loaded the first time it is.
const ConfirmDialog = lazy(() =>
  import("@/components/ui/ConfirmDialog").then((module) => ({ default: module.ConfirmDialog }))
)

/** @internal Positioning starts only for an open panel with a live trigger. */
export function canUpdateNotificationPosition(
  isOpen: boolean,
  button: HTMLButtonElement | null
): button is HTMLButtonElement {
  return isOpen && button !== null
}

/** @internal Focus restoration is a no-op when the trigger was removed. */
export const focusNotificationTrigger = (button: HTMLButtonElement | null): void => {
  if (button !== null) button.focus()
}

/** @internal Move focus to the item link when present, else the open panel. */
export const focusNotificationItemOrPanel = (
  button: HTMLElement,
  panel: HTMLElement | null
): void => {
  const target = button.parentElement?.querySelector<HTMLAnchorElement>("a") ?? panel
  if (target !== null) target.focus({ preventScroll: true })
}

/** @internal Outside-click policy kept pure for exhaustive interaction tests. */
export const shouldCloseNotificationDropdown = (
  isOpen: boolean,
  button: Node | null,
  dropdown: Node | null,
  target: Node
): boolean => {
  if (!isOpen || button === null || dropdown === null) return false
  return !button.contains(target) && !dropdown.contains(target)
}

/** @internal A failed mark-read request must leave the user on this alert. */
export const navigateAfterNotificationRead = async (
  markRead: (notificationId: string) => Promise<void> | void,
  notificationId: string,
  link: string,
  navigate: (path: string) => void = (path) => window.location.assign(path)
): Promise<void> => {
  await markRead(notificationId)
  navigate(link)
}

/** Relative arrival time; the full date and time stay available as a tooltip. */
function NotificationTimestamp({
  createdAt,
  now,
  locale,
  timeZone,
  justNow,
}: {
  createdAt: string
  now: Date
  locale: string
  timeZone: string | null
  justNow: string
}) {
  const time = getNotificationTime(createdAt, now, locale, timeZone, justNow)
  if (time === null) return null
  return (
    <time
      dateTime={time.iso}
      title={time.absolute}
      className="block text-micro font-medium tabular-nums text-(--text-secondary)"
    >
      {time.relative}
    </time>
  )
}

export default function NotificationsBell() {
  const { t, i18n } = useTranslation(["system"])
  const {
    data,
    unreadCount,
    hasMore,
    nextCursor,
    isLoading,
    markRead,
    markAll,
    clearAll,
    mutationFailures,
    retryMutationFailure,
    isMarkingAll,
    isClearing,
    isError,
    isRefetching,
    refetch,
    fetchMore,
    isFetchingMore,
    isFetchMoreError,
  } = useNotifications()

  const [isOpen, setIsOpen] = useState(false)
  const isOpenRef = useRef(isOpen)
  useEffect(() => {
    isOpenRef.current = isOpen
  }, [isOpen])
  // Deleting every notification asks first. While the question is open the panel
  // stays where it is, even though focus and clicks are in the dialog. `null`
  // until the first question: the dialog stays mounted afterwards to close.
  const [confirmingClear, setConfirmingClear] = useState<boolean | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  // Coordinates are populated only while the panel is open. Keeping the
  // closed state empty avoids carrying an object that can never be observed
  // by users or assistive technology before the positioning effect runs.
  const [coords, setCoords] = useState<{ top: number; right: number | null }>()
  const isClient = useIsClient()
  // A phone centres the panel, so it has no right edge to align with.
  const isMobile = coords?.right === null
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  // Relative times ("5 minutes ago") advance only while the panel is open.
  const now = useScheduleClock(isOpen)
  const displayTimeZone = useCampusDisplayTimezone()
  const dateLocale = i18n.language.toLowerCase().startsWith("ru") ? "ru-RU" : "en-US"

  // Update position when opening
  useEffect(() => {
    const button = buttonRef.current
    if (!canUpdateNotificationPosition(isOpen, button)) return
    const updatePosition = () => {
      const mobile = window.innerWidth < 640
      const rect = button.getBoundingClientRect()
      setCoords({
        top: rect.bottom + 12,
        right: mobile ? null : window.innerWidth - rect.right,
      })
    }
    updatePosition()
    window.addEventListener("resize", updatePosition)
    return () => window.removeEventListener("resize", updatePosition)
  }, [isOpen])

  // Opening moves focus into the panel: it is portalled to the end of the
  // document, so without this a keyboard user tabbing on from the bell lands
  // in the header and never reaches the notifications.
  useEffect(() => {
    if (isOpen) dropdownRef.current?.focus({ preventScroll: true })
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || confirmingClear) return
      setIsOpen(false)
      focusNotificationTrigger(buttonRef.current)
    }
    document.addEventListener("keydown", handleEscape)
    return () => document.removeEventListener("keydown", handleEscape)
  }, [isOpen, confirmingClear])

  // Close when clicking outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      const button = buttonRef.current
      const dropdown = dropdownRef.current
      const target = event.target as Node
      if (shouldCloseNotificationDropdown(isOpen && !confirmingClear, button, dropdown, target))
        setIsOpen(false)
    }
    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [isOpen, confirmingClear])

  const hasNotifications = data.length > 0
  const actionsDisabled = Boolean(
    isLoading || isError || isRefetching || !hasNotifications || isMarkingAll || isClearing
  )

  const listVariants: Variants = {
    hidden: {
      opacity: 0,
      y: prefersReducedMotion ? 0 : -10,
      scale: prefersReducedMotion ? 1 : 0.95,
    },
    visible: {
      opacity: 1,
      y: 0,
      scale: 1,
      transition: {
        duration: prefersReducedMotion ? 0 : 0.2,
        ease: "easeOut",
        staggerChildren: prefersReducedMotion ? 0 : 0.05,
      },
    },
    exit: {
      opacity: 0,
      y: prefersReducedMotion ? 0 : -10,
      scale: prefersReducedMotion ? 1 : 0.95,
      transition: { duration: prefersReducedMotion ? 0 : 0.15, ease: "easeIn" },
    },
  }

  const itemVariants: Variants = {
    hidden: { opacity: 0, x: prefersReducedMotion ? 0 : -10 },
    visible: { opacity: 1, x: 0 },
  }

  return (
    <>
      <button
        type="button"
        ref={buttonRef}
        id="global-notifications-btn"
        onClick={() => setIsOpen(!isOpen)}
        className={cn(
          "relative nav-action-btn group",
          isOpen
            ? "bg-(--primary-main)/[calc(var(--opacity-subtle)*100%)] !border-(--primary-main)/[calc(var(--opacity-soft)*100%)] text-(--primary-main)"
            : "text-text-primary hover:text-(--primary-main)"
        )}
        data-unread={unreadCount ? "" : undefined}
        aria-label={
          unreadCount
            ? t("system:notificationsBell.openUnread", { count: unreadCount })
            : t("system:notificationsBell.open")
        }
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? "notifications-center" : undefined}
      >
        <Bell
          className={cn("nav-action-icon bell-wiggle", isOpen && "rotate-[-10deg]")}
          strokeWidth={2}
          aria-hidden="true"
        />
        {unreadCount ? (
          <span className="absolute -top-0.5 -right-0.5 flex items-center justify-center">
            <span className="animate-ping motion-reduce:animate-none absolute inline-flex h-2.5 w-2.5 rounded-full bg-error-text opacity-strong" />
            <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-(--error-text) border-2 border-(--bg-surface) dark:border-(--bg-page)" />
          </span>
        ) : null}
      </button>

      {isClient
        ? createPortal(
            <AnimatePresence>
              {isOpen && (
                <m.div
                  id="notifications-center"
                  role="dialog"
                  aria-modal="false"
                  aria-labelledby="notifications-center-title"
                  tabIndex={-1}
                  // The panel reads as if it followed the bell: tabbing past
                  // either end closes it and puts focus back on the bell.
                  onKeyDown={(event) => {
                    if (event.key !== "Tab") return
                    const panel = event.currentTarget
                    const tabbable = Array.from(
                      panel.querySelectorAll<HTMLElement>("a[href], button, [tabindex]")
                    ).filter(
                      (element) =>
                        element.tabIndex >= 0 &&
                        !(element instanceof HTMLButtonElement && element.disabled)
                    )
                    const active = document.activeElement
                    const leaving = event.shiftKey
                      ? active === panel || active === tabbable[0]
                      : tabbable.length === 0 || active === tabbable[tabbable.length - 1]
                    if (!leaving) return
                    event.preventDefault()
                    setIsOpen(false)
                    focusNotificationTrigger(buttonRef.current)
                  }}
                  // Focus moved elsewhere (a click, assistive technology):
                  // close, so the panel never stays open over that control.
                  onBlur={(event) => {
                    const next = event.relatedTarget
                    if (
                      !confirmingClear &&
                      next instanceof Node &&
                      !event.currentTarget.contains(next) &&
                      !buttonRef.current?.contains(next)
                    )
                      setIsOpen(false)
                  }}
                  initial="hidden"
                  animate="visible"
                  exit="exit"
                  variants={listVariants}
                  className={cn(
                    "fixed z-popover origin-top-right",
                    // A column, so the list (not the panel) gives way when the
                    // viewport is too short; programmatic focus draws no ring.
                    "flex flex-col outline-none",
                    // Mobile styles: the -50% translation is a motion style to avoid conflicts
                    "max-sm:left-1/2",
                    // Desktop styles
                    "sm:w-96",
                    // The raised popover surface the account menu uses, so the
                    // two header panels read as the same layer.
                    "overflow-hidden rounded-xl border border-(--border-popover) bg-(--bg-popover) text-text-primary shadow-md dark:shadow-lg"
                  )}
                  style={{
                    // The centring offset lives in style, not in the variants:
                    // variants keep the value from the first open, so a later
                    // breakpoint read would leave the phone panel half off-screen.
                    x: isMobile ? "-50%" : 0,
                    top: coords?.top ?? 0,
                    right: coords?.right ?? undefined,
                    width: isMobile ? "calc(100vw - 2rem)" : undefined,
                    // A short or landscape phone cannot fit the list's own
                    // max height below the header; the list scrolls instead.
                    maxHeight: coords ? `calc(100dvh - ${coords.top}px - 1rem)` : undefined,
                  }}
                  ref={dropdownRef}
                >
                  {/* Header */}
                  <div className="flex shrink-0 items-center justify-between border-b border-(--border-popover) px-4 py-3">
                    <div className="flex items-center gap-2">
                      <h3
                        id="notifications-center-title"
                        className="font-semibold text-text-primary tracking-tight"
                      >
                        {t("system:notificationsBell.title")}
                      </h3>
                      {unreadCount > 0 && (
                        <span className="rounded-full bg-brand-subtle px-2 py-0.5 text-xs font-medium text-brand">
                          {t("system:notificationsBell.newCount", { count: unreadCount })}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={(e) => {
                          focusNotificationItemOrPanel(e.currentTarget, dropdownRef.current)
                          void Promise.resolve(markAll()).catch(() => undefined)
                        }}
                        disabled={actionsDisabled}
                        className="min-h-11 min-w-11 p-2 text-(--text-secondary) hover:text-text-primary hover:bg-(--bg-popover-hover) rounded-lg transition-colors focus-ring-premium disabled:opacity-soft disabled:hover:bg-transparent"
                        aria-label={t("system:notificationsBell.markAll")}
                        title={t("system:notificationsBell.markAll")}
                      >
                        <CheckCheck className="w-4 h-4" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmingClear(true)}
                        disabled={actionsDisabled}
                        className="min-h-11 min-w-11 p-2 text-(--text-secondary) hover:text-error-text hover:bg-error-bg rounded-lg transition-colors focus-ring-premium disabled:opacity-soft disabled:hover:bg-transparent"
                        aria-label={t("system:notificationsBell.clear")}
                        title={t("system:notificationsBell.clear")}
                      >
                        <Trash2 className="w-4 h-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {mutationFailures.map((failure: NotificationMutationFailure) => {
                    const actionLabel =
                      failure.operation === "mark-read"
                        ? t("system:notificationsBell.markRead")
                        : failure.operation === "mark-all"
                          ? t("system:notificationsBell.markAll")
                          : t("system:notificationsBell.clear")
                    const targetLabel =
                      failure.operation === "mark-read"
                        ? (data.find((item) => item.id === failure.notificationId)?.title ?? null)
                        : null
                    const actionDetail = targetLabel
                      ? `${actionLabel}: ${targetLabel}`
                      : actionLabel
                    const retryLabel = `${t("system:errorBoundary.retry")}: ${actionDetail}`

                    return (
                      <div
                        key={failure.failureKey}
                        role="alert"
                        className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-(--border-popover) bg-error-bg px-4 py-3"
                      >
                        <p className="min-w-0 break-words text-sm text-error-text">
                          {t("system:errorBoundary.title")}: {actionDetail}
                        </p>
                        <button
                          type="button"
                          aria-label={retryLabel}
                          onClick={(e) => {
                            focusNotificationItemOrPanel(e.currentTarget, dropdownRef.current)
                            void retryMutationFailure(failure)
                              .then(() => {
                                if (failure.operation === "clear") {
                                  setIsOpen(false)
                                  focusNotificationTrigger(buttonRef.current)
                                }
                              })
                              .catch(() => undefined)
                          }}
                          className="min-h-11 min-w-0 max-w-full whitespace-normal break-words rounded-lg border border-(--border-popover) bg-(--bg-popover) px-3 py-1.5 text-left text-xs font-medium text-text-primary transition-colors hover:bg-(--bg-popover-hover)"
                        >
                          {retryLabel}
                        </button>
                      </div>
                    )
                  })}

                  {/* Content */}
                  <div className="min-h-0 max-h-(--h-hero-lg) sm:max-h-(--h-hero-md) overflow-y-auto custom-scrollbar">
                    {isError && !isRefetching ? (
                      <div
                        role="alert"
                        className="p-8 text-center flex flex-col items-center gap-3"
                      >
                        <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-full bg-error-bg text-error-text">
                          <Info className="h-5 w-5" aria-hidden="true" />
                        </div>
                        <p className="text-sm text-error-text">
                          {t("system:notificationsBell.error")}
                        </p>
                        <button
                          type="button"
                          onClick={(e) => {
                            focusNotificationItemOrPanel(e.currentTarget, dropdownRef.current)
                            void refetch()
                          }}
                          className="min-h-11 rounded-lg border border-(--border-popover) bg-(--bg-popover) px-3 py-1.5 text-xs font-medium text-text-primary transition-colors hover:bg-(--bg-popover-hover)"
                        >
                          {t("system:errorBoundary.retry")}
                        </button>
                      </div>
                    ) : isLoading && !hasNotifications ? (
                      <div aria-busy="true" className="p-12 flex justify-center">
                        <Loader2
                          className="w-8 h-8 text-brand animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      </div>
                    ) : data.length === 0 ? (
                      <div className="p-12 text-center text-(--text-secondary) flex flex-col items-center gap-3">
                        <div className="mb-1 flex h-12 w-12 items-center justify-center rounded-full bg-(--bg-popover-hover)">
                          <Bell className="h-6 w-6" aria-hidden="true" />
                        </div>
                        <p className="text-sm font-medium">{t("system:notificationsBell.empty")}</p>
                      </div>
                    ) : (
                      <div className="flex flex-col">
                        {data.map((n) => (
                          <m.div
                            key={n.id}
                            variants={itemVariants}
                            className={cn(
                              "relative group border-b border-(--border-popover) last:border-0 p-4 transition-colors hover:bg-(--bg-popover-hover)",
                              !n.read ? "bg-brand/[calc(var(--opacity-faint)*100%)]" : ""
                            )}
                          >
                            <a
                              tabIndex={!n.link ? (n.read ? -1 : 0) : undefined}
                              href={n.link || (n.read ? undefined : "#")}
                              aria-disabled={!n.read && isLoading}
                              onClick={(e) => {
                                if (!n.read && isLoading) {
                                  e.preventDefault()
                                  return
                                }
                                if (!n.link) {
                                  e.preventDefault()
                                  if (!n.read) {
                                    void Promise.resolve(markRead(n.id)).catch(() => undefined)
                                  }
                                  return
                                }
                                if (n.read) return

                                const modifiedClick =
                                  e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey
                                if (modifiedClick) {
                                  void Promise.resolve(markRead(n.id)).catch(() => undefined)
                                  return
                                }

                                e.preventDefault()
                                void navigateAfterNotificationRead(markRead, n.id, n.link).catch(
                                  () => undefined
                                )
                              }}
                              className={cn(
                                "flex gap-3",
                                !n.read && "[@media(hover:none)]:pr-10",
                                n.link ? "cursor-pointer" : "cursor-default"
                              )}
                            >
                              <div
                                className={cn(
                                  "w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-opacity",
                                  !n.read
                                    ? "bg-brand-subtle text-brand"
                                    : "bg-(--bg-popover-hover) text-(--text-secondary)"
                                )}
                              >
                                {n.type === "chat.message" ? (
                                  <MessageCircle className="w-4 h-4" aria-hidden="true" />
                                ) : n.type === "schedule.reminder" ? (
                                  <Calendar className="w-4 h-4" aria-hidden="true" />
                                ) : (
                                  <Bell className="w-4 h-4" aria-hidden="true" />
                                )}
                              </div>

                              <div className="flex-1 min-w-0 space-y-1">
                                <p
                                  className={cn(
                                    "break-words text-sm font-medium leading-tight",
                                    !n.read ? "text-text-primary" : "text-(--text-secondary)"
                                  )}
                                >
                                  {n.title}
                                </p>
                                <p className="break-words text-xs text-(--text-secondary) leading-relaxed text-pretty">
                                  {n.body}
                                </p>
                                <NotificationTimestamp
                                  createdAt={n.created_at}
                                  now={now}
                                  locale={dateLocale}
                                  timeZone={displayTimeZone}
                                  justNow={t("system:notificationsBell.justNow")}
                                />
                              </div>
                            </a>

                            {/* Mark read button (always visible without hover) */}
                            {!n.read && (
                              <button
                                type="button"
                                disabled={isLoading}
                                onClick={(e) => {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  focusNotificationItemOrPanel(e.currentTarget, dropdownRef.current)
                                  void Promise.resolve(markRead(n.id)).catch(() => undefined)
                                }}
                                className="absolute top-2 right-2 min-h-11 min-w-11 opacity-0 [@media(hover:none)]:opacity-100 group-hover:opacity-100 focus:opacity-100 transition-opacity p-1.5 rounded-lg text-(--text-secondary) hover:text-text-primary hover:bg-(--bg-popover-hover) bg-(--bg-popover)"
                                title={t("system:notificationsBell.markRead")}
                                aria-label={t("system:notificationsBell.markReadItem", {
                                  title: n.title,
                                })}
                              >
                                <CheckCheck className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            )}
                          </m.div>
                        ))}

                        {hasMore && (
                          <div className="border-t border-(--border-popover) p-3">
                            {isFetchMoreError && (
                              <p role="alert" className="text-xs text-error-text text-center mb-2">
                                {t("system:notificationsBell.loadMoreError")}
                              </p>
                            )}
                            <button
                              type="button"
                              onClick={() => fetchMore(nextCursor)}
                              disabled={!nextCursor || isFetchingMore}
                              className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg py-2 text-xs font-medium text-(--text-secondary) transition-colors hover:bg-(--bg-popover-hover) hover:text-text-primary disabled:opacity-medium"
                            >
                              {isFetchingMore ? (
                                <>
                                  <Loader2
                                    className="w-3 h-3 animate-spin motion-reduce:animate-none"
                                    aria-hidden="true"
                                  />
                                  {t("system:notificationsBell.loadingMore")}
                                </>
                              ) : (
                                <>
                                  <ChevronDown className="w-3 h-3" aria-hidden="true" />
                                  {t("system:notificationsBell.loadMore")}
                                </>
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </m.div>
              )}
            </AnimatePresence>,
            document.body
          )
        : null}

      {/* Cancelling returns focus to the Clear button that opened the question. */}
      {confirmingClear !== null && (
        <Suspense fallback={null}>
          <ConfirmDialog
            open={confirmingClear}
            title={t("system:notificationsBell.clearConfirmTitle")}
            message={t("system:notificationsBell.clearConfirm")}
            confirmText={t("common:buttons.delete")}
            cancelText={t("common:buttons.cancel")}
            variant="danger"
            fallbackReturnFocus={() =>
              (isOpenRef.current ? dropdownRef.current : null) ?? buttonRef.current
            }
            onCancel={() => setConfirmingClear(false)}
            onConfirm={() => {
              setConfirmingClear(false)
              void Promise.resolve(clearAll())
                .then(() => {
                  isOpenRef.current = false
                  setIsOpen(false)
                  focusNotificationTrigger(buttonRef.current)
                })
                .catch(() => undefined)
            }}
          />
        </Suspense>
      )}
    </>
  )
}
