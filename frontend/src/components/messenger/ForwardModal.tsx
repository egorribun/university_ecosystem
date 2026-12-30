import { useEffect, useId, useRef, useState } from "react"
import { m, AnimatePresence } from "framer-motion"
import { createPortal } from "react-dom"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useTranslation } from "react-i18next"
import { Forward, Search, X } from "lucide-react"
import SmartImage from "@/components/media/SmartImage"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import { TextField } from "@/components/ui/TextField"
import useFocusTrap from "@/hooks/useFocusTrap"
import { GroupAvatar } from "./GroupAvatar"
import type { Contact } from "./types"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

interface ForwardModalProps {
  /** Open when a message is selected for forwarding (forwardSourceMessageId !== null). */
  open: boolean
  onClose: () => void
  /** The chat list (same UI Contact shape ContactList renders) — the forward destinations. */
  contacts: Contact[]
  /** The chat the message is being forwarded FROM — marked "(current)" in the list. */
  currentChatId?: string | null
  /** Dispatch the forward to the chosen destination chat id. */
  onSelect: (chatId: string) => void
  /** Forward mutation in-flight — disables the destination rows. */
  isForwarding?: boolean
  /** Why the last forward failed. */
  error?: string | null
  /** More of the user's chats can be loaded than the list holds. */
  hasMoreChats?: boolean
  isLoadingMoreChats?: boolean
  moreChatsError?: boolean
  onLoadMoreChats?: () => Promise<void> | void
}

/**
 * Forward destination picker. Mirrors NewChatModal's a11y + flat
 * shell (focus trap, Escape, role=dialog, reduced-motion guards) but lists CHATS
 * (the user's conversations) as forward destinations instead of users to start a
 * DM with. A row tap dispatches the single-message snapshot-copy forward to that
 * chat; the controller navigates to the destination on success (Telegram-style
 * confirmation), which closes this modal.
 */
export function ForwardModal({
  open,
  onClose,
  contacts,
  currentChatId,
  onSelect,
  isForwarding = false,
  error = null,
  hasMoreChats = false,
  isLoadingMoreChats = false,
  moreChatsError = false,
  onLoadMoreChats,
}: ForwardModalProps) {
  const { t } = useTranslation(["messenger", "common"])
  const titleId = useId()
  // The list holds only the chats loaded so far, so the search narrows those and
  // "load more" brings in older ones.
  const [search, setSearch] = useState("")
  const needle = search.trim().toLocaleLowerCase()
  const visibleContacts = needle
    ? contacts.filter((contact) => contact.name.toLocaleLowerCase().includes(needle))
    : contacts
  // Explicit reduced-motion guard on the dialog
  // entrance scale+y and the per-row whileHover x; subtle scale-on-tap is
  // handled globally by AppProviders MotionConfig reducedMotion="user".
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  const trapPausedRef = useRef(false)
  // Focus trap + Escape. initialFocus: false avoids auto-scrolling into a long chat list.
  const containerRef = useFocusTrap<HTMLDivElement>({
    active: open,
    onDeactivate: onClose,
    onPause: () => {
      trapPausedRef.current = true
    },
    onUnpause: () => {
      trapPausedRef.current = false
    },
    initialFocus: false,
    escapeDeactivates: false,
    returnFocus: true,
  })

  useEffect(() => {
    if (!open) {
      trapPausedRef.current = false
      setSearch("")
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !trapPausedRef.current) {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [open, onClose])

  // The overlay is portalled to <body>. MainLayout's <main> has a view-transition-name,
  // which makes it a stacking context: rendered inside it, even a z-modal overlay paints
  // under the sticky navbar, which then covers the dialog's top edge (its close button
  // on a short viewport) and stays clickable beside an aria-modal dialog. Nothing is
  // rendered on the server; the dialog opens only after a user action, so hydration
  // never meets portalled markup.
  if (typeof document === "undefined") return null

  const hasFocusableDestination = visibleContacts.length > 0 && !isForwarding
  const hasFocusableLoadMore = Boolean(hasMoreChats && onLoadMoreChats && !isLoadingMoreChats)
  const needsScrollTabStop = !hasFocusableDestination && !hasFocusableLoadMore

  return createPortal(
    <AnimatePresence>
      {open && (
        <m.div
          initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0 })}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={reducedMotionTransition(prefersReducedMotion, undefined)}
          className="fixed inset-0 flex items-center justify-center z-modal p-4"
          role="presentation"
        >
          <div
            className="absolute inset-0 bg-drawer-overlay cursor-default"
            onClick={onClose}
            aria-hidden="true"
          />
          <m.div
            ref={containerRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={`${titleId}-desc`}
            initial={reducedMotionInitial(prefersReducedMotion, { scale: 0.95, opacity: 0, y: 20 })}
            animate={{ scale: 1, opacity: 1, y: 0 }}
            exit={reducedMotionExit(prefersReducedMotion, { scale: 0.95, opacity: 0, y: 20 })}
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
            // `relative` paints the panel above the absolutely positioned
            // backdrop, so pointer hits reach the destinations (see NewChatModal).
            className="relative flex max-h-[calc(100dvh-2rem)] w-full max-w-[28rem] flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary"
          >
            <p id={`${titleId}-desc`} className="sr-only">
              {t("messenger:forwardTo")}
            </p>
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-6 py-4">
              <h3 id={titleId} className="text-lg font-semibold tracking-tight text-text-primary">
                {t("messenger:forwardTo")}
              </h3>
              <button
                type="button"
                onClick={onClose}
                aria-label={t("common:buttons.close")}
                className="min-h-[44px] min-w-[44px] p-2 rounded-md flex items-center justify-center text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-6">
              {contacts.length > 0 ? (
                <div className="mb-3 shrink-0">
                  <TextField
                    leadingIcon={<Search className="w-4.5 h-4.5" />}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={t("messenger:search")}
                    aria-label={t("messenger:search")}
                    fullWidth
                  />
                </div>
              ) : null}
              <div
                tabIndex={needsScrollTabStop ? 0 : undefined}
                role={needsScrollTabStop ? "region" : undefined}
                aria-labelledby={needsScrollTabStop ? titleId : undefined}
                className="min-h-0 flex-1 max-h-96 overflow-y-auto custom-scrollbar pr-1 -mr-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
              >
                {contacts.length === 0 ? (
                  <div
                    className="text-center py-12 px-4 space-y-2"
                    role="status"
                    aria-live="polite"
                  >
                    <div className="mb-5 mx-auto flex size-16 items-center justify-center rounded-full bg-surface-hover text-brand">
                      <Forward className="size-8" strokeWidth={1.5} aria-hidden="true" />
                    </div>
                    <p className="text-sm font-medium text-text-secondary">
                      {t("messenger:forwardNoChats")}
                    </p>
                  </div>
                ) : visibleContacts.length === 0 ? (
                  <p
                    className="py-6 text-center text-sm font-medium text-text-secondary"
                    role="status"
                    aria-live="polite"
                  >
                    {t("messenger:forwardNoMatch")}
                  </p>
                ) : (
                  <div
                    className="space-y-1"
                    role="group"
                    aria-label={t("messenger:forwardTo")}
                    aria-busy={isForwarding}
                  >
                    {visibleContacts.map((contact) => (
                      <m.button
                        key={contact.id}
                        type="button"
                        disabled={isForwarding}
                        whileHover={
                          prefersReducedMotion || isForwarding
                            ? undefined
                            : { x: 4, backgroundColor: "var(--bg-surface-hover)" }
                        }
                        whileTap={
                          prefersReducedMotion || isForwarding ? undefined : { scale: 0.98 }
                        }
                        onClick={() => onSelect(contact.id)}
                        className="w-full min-h-[60px] flex items-center gap-4 p-3.5 rounded-lg transition-colors text-left group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand disabled:opacity-medium disabled:cursor-not-allowed"
                      >
                        <div className="relative shrink-0">
                          {/* A group has no photo: the same glyph as its chat list row. */}
                          {contact.isGroup ? (
                            <GroupAvatar className="w-11 h-11" iconSize={20} />
                          ) : (
                            <SmartImage
                              srcRaw={contact.avatar || AVATAR_PLACEHOLDER_URL}
                              fallback={AVATAR_PLACEHOLDER_URL}
                              alt=""
                              className="w-11 h-11 rounded-full border border-border-subtle object-cover"
                            />
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-base font-medium truncate leading-tight text-text-primary">
                            {contact.name}
                            {contact.id === currentChatId ? (
                              <span className="ml-2 text-micro font-medium text-text-secondary">
                                {t("messenger:forwardCurrentChat")}
                              </span>
                            ) : null}
                          </p>
                          {contact.lastMessage ? (
                            <p className="text-xs text-text-secondary truncate">
                              {contact.lastMessage}
                            </p>
                          ) : null}
                        </div>
                        <Forward
                          className="size-4 shrink-0 text-(--text-secondary) opacity-medium transition-colors group-hover:text-brand"
                          strokeWidth={2}
                          aria-hidden="true"
                        />
                      </m.button>
                    ))}
                  </div>
                )}
                {hasMoreChats && onLoadMoreChats ? (
                  <div className="pt-2">
                    {moreChatsError ? (
                      <p role="alert" className="mb-2 text-sm text-(--text-secondary)">
                        {t("messenger:pagination.loadMoreError")}
                      </p>
                    ) : null}
                    <button
                      type="button"
                      disabled={isLoadingMoreChats}
                      onClick={() => {
                        void onLoadMoreChats()
                      }}
                      className="w-full min-h-[44px] rounded-lg px-4 py-2 text-sm font-medium text-brand transition-colors hover:bg-surface-hover disabled:opacity-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                    >
                      {isLoadingMoreChats
                        ? t("messenger:pagination.loadingMoreChats")
                        : moreChatsError
                          ? t("messenger:error.retry")
                          : t("messenger:pagination.loadMoreChats")}
                    </button>
                  </div>
                ) : null}
              </div>
              {error ? (
                <p role="alert" className="mt-3 shrink-0 text-sm font-medium text-error-text">
                  {error}
                </p>
              ) : null}
            </div>
          </m.div>
        </m.div>
      )}
    </AnimatePresence>,
    document.body
  )
}
