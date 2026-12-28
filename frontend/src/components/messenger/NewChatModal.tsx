import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useId, useRef, useState } from "react"
import { m, AnimatePresence } from "framer-motion"
import { createPortal } from "react-dom"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useTranslation } from "react-i18next"
import { Check, RotateCcw, Search, TriangleAlert, Users, X } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import client from "@/api/client"
import type { User } from "@/types/User"
import SmartImage from "@/components/media/SmartImage"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import { TextField } from "@/components/ui/TextField"
import { useAppShell } from "@/contexts/AppShellContext"
// Debounce search to prevent API spam.
import { useDebounced } from "@/hooks/useDebounced"
import useFocusTrap from "@/hooks/useFocusTrap"
import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"
import {
  omitWhenReducedMotion,
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

interface NewChatModalProps {
  open: boolean
  onClose: () => void
  onSelect: (userId: string) => void
  /**
   * create a group (name + ≥2 selected members). When provided, a
   * DM/Group mode toggle appears; when absent, the modal stays DM-only (the
   * previous behavior — keeps existing consumers + tests/stories unchanged).
   */
  onCreateGroup?: (name: string, participantIds: string[]) => void
  /** Group-create mutation in-flight — disables the Create button + rows. */
  isCreatingGroup?: boolean
  /** The signed-in user, who is never offered as a participant of their own chat. */
  currentUserId?: string | null
  /** Why the last attempt to start a direct chat failed. */
  chatError?: string | null
  /** Why the last attempt to create a group failed. */
  groupError?: string | null
}

const USERS_PAGE_LIMIT = 10
const MIN_SEARCH_LENGTH = 2
// backend requires ≥3 total participants (creator + members); the
// creator is auto-included, so the user must select at least 2 others.
const MIN_GROUP_MEMBERS = 2
const MAX_GROUP_NAME_LENGTH = 128

export function NewChatModal({
  open,
  onClose,
  onSelect,
  onCreateGroup,
  isCreatingGroup = false,
  currentUserId = null,
  chatError = null,
  groupError = null,
}: NewChatModalProps) {
  const { t } = useTranslation(["messenger", "common"])
  const [search, setSearch] = useState("")
  // group-create mode. The toggle only appears when onCreateGroup
  // is provided (else DM-only, the previous behavior). selectedUsers holds full
  // User objects so the chips can show name/avatar without a re-lookup.
  const canCreateGroup = !!onCreateGroup
  const [mode, setMode] = useState<"dm" | "group">("dm")
  const [groupName, setGroupName] = useState("")
  const [selectedUsers, setSelectedUsers] = useState<User[]>([])
  const isGroupMode = canCreateGroup && mode === "group"
  // A typed group name or chosen members are lost with the modal; a search is not
  // worth asking about. While the group is created the modal waits for the answer.
  const { requestClose, confirmation, asking } = useDiscardConfirmation({
    open,
    dirty: groupName.trim() !== "" || selectedUsers.length > 0,
    saving: isCreatingGroup,
    onClose,
  })
  const trapPausedRef = useRef(false)
  const titleId = useId()
  const descriptionId = useId()
  // Debounce to prevent API call on every keystroke.
  const debouncedSearch = useDebounced(search, "search") //: search preset (200ms)
  // Explicit useReducedMotion guards on DRAMATIC animations
  // (dialog entrance scale:0.95+y:20 and per-row whileHover x:4). Subtle
  // scale-on-hover/tap motions are handled globally by AppProviders
  // MotionConfig reducedMotion="user".
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  // Focus trap + Escape handler.
  // initialFocus: false lets the TextField's auto-focus (line ~95) win without
  // focus-trap competing for the same target on mount.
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

  // Replaced ref-callback setTimeout antipattern with proper
  // useEffect-driven autofocus. Previously the TextField ref callback ran on
  // EVERY render with `setTimeout(() => input.focus(), 0)` which (a)
  // re-triggered focus on rerender (bad UX if user typed + caused re-render),
  // (b) competed with focus-trap initialization, (c) was SSR-unsafe (no
  // typeof window guard around setTimeout, though SSR doesn't reach this
  // branch — the `open` gate prevents render entirely when modal closed).
  // useEffect with [open] dep fires ONCE on modal open + RAF-defers to next
  // frame after the dialog is mounted in DOM.
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const userListRef = useRef<HTMLDivElement | null>(null)

  const handleUserSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "ArrowDown") return
    const options = userListRef.current?.querySelectorAll<HTMLButtonElement>(
      '[role="option"]:not(:disabled)'
    )
    if (!options?.length) return
    event.preventDefault()
    options[0]!.focus()
  }

  const handleUserOptionKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const options = userListRef.current?.querySelectorAll<HTMLButtonElement>(
      '[role="option"]:not(:disabled)'
    )
    if (!options?.length) return
    event.preventDefault()

    const currentIndex = Array.from(options).indexOf(event.currentTarget)
    if (event.key === "ArrowUp" && currentIndex === 0) {
      searchInputRef.current?.focus()
      return
    }

    const nextIndex =
      event.key === "ArrowDown"
        ? Math.min(currentIndex + 1, options.length - 1)
        : Math.max(currentIndex - 1, 0)
    options[nextIndex]!.focus()
  }

  useEffect(() => {
    if (!open) return
    const rafId = requestAnimationFrame(() => searchInputRef.current?.focus())
    return () => cancelAnimationFrame(rafId)
  }, [open])

  useEffect(() => {
    if (!open) return
    const handler = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        // Ignore Escape while another trap is above this modal. The modal's own discard
        // question is one, and it also closes on a key that comes from no other dialog.
        const from = (event.target as Partial<Element>).closest?.('[role="dialog"]')
        const elsewhere = Boolean(from) && !containerRef.current?.contains(from!)
        if (event.defaultPrevented || (trapPausedRef.current && (!asking || elsewhere))) return
        event.preventDefault()
        requestClose()
      }
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [open, asking, containerRef, requestClose])

  // reset group-create state when the modal closes so the next
  // open starts clean (DM mode, no name, no selection, no stale search).
  useEffect(() => {
    if (open) return
    trapPausedRef.current = false
    setMode("dm")
    setGroupName("")
    setSelectedUsers([])
    setSearch("")
  }, [open])

  // group-create derived state + helpers.
  const trimmedGroupName = groupName.trim()
  const selectedIds = new Set(selectedUsers.map((u) => String(u.id)))
  const canSubmitGroup =
    isGroupMode && trimmedGroupName.length > 0 && selectedUsers.length >= MIN_GROUP_MEMBERS

  const { setOverlayState } = useAppShell()
  const overlayStateId = `messenger-new-chat:${titleId}`

  useEffect(() => {
    if (!open) return
    setOverlayState(overlayStateId, { blurred: false, scrollLocked: true })
    return () => setOverlayState(overlayStateId, null)
  }, [open, overlayStateId, setOverlayState])

  const toggleUserSelection = (user: User) => {
    setSelectedUsers((prev) =>
      prev.some((u) => String(u.id) === String(user.id))
        ? prev.filter((u) => String(u.id) !== String(user.id))
        : [...prev, user]
    )
  }

  const handleSubmitGroup = () => {
    onCreateGroup!(
      trimmedGroupName,
      selectedUsers.map((u) => String(u.id))
    )
  }

  // additionally destructure `isError` + `refetch`
  // so the search dropdown can render a fetch-failure state with Retry
  // CTA. Previously a /users search failure rendered the
  // "noUsersFound" branch wrongly — user couldn't distinguish "no matches"
  // from "network error".
  const {
    data: users = [],
    isLoading,
    isError,
    refetch: refetchUsers,
  } = useQuery({
    queryKey: ["users", "search", debouncedSearch],
    queryFn: async () => {
      const response = await client.get<User[]>(
        `/users?limit=${USERS_PAGE_LIMIT}&full_name=${encodeURIComponent(debouncedSearch)}`
      )
      return response.data
    },
    enabled: open && Array.from(debouncedSearch.trim()).length >= MIN_SEARCH_LENGTH,
  })

  const hasSearchQuery = Array.from(search.trim()).length >= MIN_SEARCH_LENGTH
  const showCurrentSearch = hasSearchQuery && search === debouncedSearch
  const isSearchLoading = hasSearchQuery && (!showCurrentSearch || isLoading)
  // The server rejects a chat with yourself, so the search never offers you.
  const candidates = users.filter((candidate) => String(candidate.id) !== currentUserId)
  const createError = isGroupMode ? groupError : chatError

  // The overlay is portalled to <body>. MainLayout's <main> has a view-transition-name,
  // which makes it a stacking context: rendered inside it, even a z-modal overlay paints
  // under the sticky navbar, which then covers the dialog's top edge (its close button
  // on a short viewport) and stays clickable beside an aria-modal dialog. Nothing is
  // rendered on the server; the dialog opens only after a user action, so hydration
  // never meets portalled markup.
  if (typeof document === "undefined") return null

  const overlay = createPortal(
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
            onClick={requestClose}
            aria-hidden="true"
          />
          <m.div
            ref={containerRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
            initial={reducedMotionInitial(prefersReducedMotion, { scale: 0.95, opacity: 0, y: 20 })}
            animate={{ scale: 1, opacity: 1, y: 0 }}
            exit={reducedMotionExit(prefersReducedMotion, { scale: 0.95, opacity: 0, y: 20 })}
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
            // `relative` paints the panel above the absolutely positioned
            // backdrop. Without it the settled panel (transform: none) is an
            // unpositioned flex item, so every pointer hit lands on the
            // backdrop and closes the dialog instead of reaching its controls.
            className="relative flex max-h-[calc(100dvh-2rem)] w-full max-w-[28rem] flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-6 py-4">
              <h3 id={titleId} className="text-lg font-semibold tracking-tight text-text-primary">
                {isGroupMode ? t("messenger:newGroup") : t("messenger:newChat")}
              </h3>
              <p id={descriptionId} className="sr-only">
                {t("messenger:searchUsers")}
              </p>
              <button
                type="button"
                onClick={requestClose}
                disabled={isCreatingGroup}
                aria-label={t("common:buttons.close")}
                className="min-h-[44px] min-w-[44px] p-2 rounded-md flex items-center justify-center text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-medium disabled:cursor-not-allowed"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            <div className="min-h-0 overflow-y-auto p-6">
              {/* DM/Group mode toggle (only when group-create is
                  wired via onCreateGroup; else the modal stays DM-only). */}
              {canCreateGroup && (
                <div
                  className="mb-4 grid grid-cols-2 gap-1 rounded-lg border border-border-subtle bg-page p-1"
                  role="tablist"
                  aria-label={t("messenger:modeToggle")}
                >
                  {(["dm", "group"] as const).map((tabMode) => {
                    const selected = tabMode === "group" ? isGroupMode : !isGroupMode
                    return (
                      <button
                        key={tabMode}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        tabIndex={selected ? 0 : -1}
                        disabled={isCreatingGroup}
                        onClick={() => setMode(tabMode)}
                        onKeyDown={(event) => {
                          if (
                            event.key !== "ArrowLeft" &&
                            event.key !== "ArrowRight" &&
                            event.key !== "Home" &&
                            event.key !== "End"
                          ) {
                            return
                          }
                          event.preventDefault()
                          const tabs =
                            event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>(
                              '[role="tab"]'
                            )
                          const nextMode =
                            event.key === "Home"
                              ? "dm"
                              : event.key === "End"
                                ? "group"
                                : isGroupMode
                                  ? "dm"
                                  : "group"
                          setMode(nextMode)
                          tabs[nextMode === "dm" ? 0 : 1]!.focus()
                        }}
                        className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 rounded-md px-4 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed ${
                          selected
                            ? "bg-surface text-text-primary shadow-xs"
                            : "text-text-secondary hover:text-text-primary"
                        }`}
                      >
                        {tabMode === "group" ? (
                          <>
                            <Users className="size-4" strokeWidth={2.25} aria-hidden="true" />
                            {t("messenger:modeGroup")}
                          </>
                        ) : (
                          t("messenger:modeDirect")
                        )}
                      </button>
                    )
                  })}
                </div>
              )}

              {/* group name field + the selected-member chip row
                  (a chip tap removes that member). */}
              {isGroupMode && (
                <div className="mb-4 space-y-3">
                  <TextField
                    value={groupName}
                    onChange={(e) => setGroupName(e.target.value)}
                    placeholder={t("messenger:groupName")}
                    aria-label={t("messenger:groupName")}
                    maxLength={MAX_GROUP_NAME_LENGTH}
                    disabled={isCreatingGroup}
                    fullWidth
                  />
                  {selectedUsers.length > 0 && (
                    <div className="flex flex-wrap gap-2" aria-label={t("messenger:selectMembers")}>
                      {selectedUsers.map((u) => (
                        <button
                          key={u.id}
                          type="button"
                          onClick={() => toggleUserSelection(u)}
                          disabled={isCreatingGroup}
                          aria-label={t("messenger:removeMember", { name: u.full_name })}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-border-subtle bg-page py-1 pl-1 pr-2.5 text-sm font-medium text-text-primary transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-medium disabled:cursor-not-allowed"
                        >
                          <SmartImage
                            srcRaw={u.avatar_url || AVATAR_PLACEHOLDER_URL}
                            fallback={AVATAR_PLACEHOLDER_URL}
                            alt=""
                            className="size-6 rounded-full object-cover"
                          />
                          <span className="max-w-[8rem] truncate">{u.full_name}</span>
                          <X className="size-3.5 shrink-0" aria-hidden="true" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <TextField
                leadingIcon={<Search className="w-4.5 h-4.5" />}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("messenger:searchUsers")}
                aria-label={t("messenger:searchUsers")}
                // fullWidth widens the input itself to the width of the mode
                // switch above; a wrapper className left it at ~20ch.
                fullWidth
                onKeyDown={handleUserSearchKeyDown}
                ref={searchInputRef}
              />

              <div className="max-h-96 overflow-y-auto custom-scrollbar pr-1 -mr-1">
                {/* replaced spinner with skeleton
                    rows matching real user-row dimensions (h-[60px], size-11 avatar,
                    2-line text stack). Previously the centered spinner was a generic
                    loading visual that didn't telegraph the row count or layout
                    of the eventual results — skeleton rows give users a visual
                    preview of what's coming. a11y semantics preserved
                    (role=status + aria-live=polite + aria-label). */}
                {isSearchLoading && (
                  <div
                    className="space-y-1"
                    role="status"
                    aria-live="polite"
                    aria-label={t("messenger:loading.users")}
                  >
                    {Array.from({ length: 5 }).map((_, idx) => (
                      <div
                        key={`user-skeleton-${idx}`}
                        className="flex items-center gap-4 p-3.5 rounded-lg min-h-[60px]"
                        aria-hidden="true"
                      >
                        <div className="w-11 h-11 shrink-0 animate-pulse rounded-full bg-surface-hover motion-reduce:animate-none" />
                        <div className="flex flex-1 flex-col gap-2 min-w-0">
                          <div
                            className="h-4 animate-pulse rounded-md bg-surface-hover motion-reduce:animate-none"
                            style={{ width: `${55 + ((idx * 13) % 30)}%` }}
                          />
                          <div
                            className="h-3 animate-pulse rounded-md bg-surface-hover motion-reduce:animate-none"
                            style={{ width: `${35 + ((idx * 7) % 30)}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* fetch-failure branch. Renders
                    when the /users search query errored AND not currently
                    loading (so refetch-in-flight shows the spinner, not
                    the stale error). TriangleAlert + icon container +
                    Retry button matches ContactList isError pattern. */}
                {showCurrentSearch && !isLoading && isError && (
                  <div
                    className="flex flex-col items-center py-10 px-4 text-center"
                    role="alert"
                    aria-live="assertive"
                  >
                    <div className="mb-5 flex size-16 items-center justify-center rounded-full bg-surface-hover text-brand">
                      <TriangleAlert className="size-8" strokeWidth={1.5} aria-hidden="true" />
                    </div>
                    <h4 className="mb-2 text-base font-semibold leading-tight text-text-primary">
                      {t("messenger:error.failedToLoadUsers")}
                    </h4>
                    <p className="mb-5 text-sm leading-relaxed text-(--text-secondary)">
                      {t("messenger:error.failedToLoadUsersHint")}
                    </p>
                    <m.button
                      type="button"
                      whileHover={omitWhenReducedMotion(prefersReducedMotion, { scale: 1.04 })}
                      whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.96 })}
                      onClick={() => {
                        void refetchUsers()
                      }}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-brand-solid px-5 text-sm font-medium text-on-brand transition-colors hover:bg-brand-solid-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                    >
                      <RotateCcw className="size-4" strokeWidth={2.5} aria-hidden="true" />
                      <span>{t("messenger:error.retry")}</span>
                    </m.button>
                  </div>
                )}

                {showCurrentSearch && !isLoading && !isError && candidates.length === 0 && (
                  <div
                    className="text-center py-12 px-4 space-y-2"
                    role="status"
                    aria-live="polite"
                  >
                    <div
                      className="w-16 h-16 rounded-full bg-surface-hover mx-auto flex items-center justify-center text-text-secondary"
                      aria-hidden="true"
                    >
                      <Search className="w-8 h-8" />
                    </div>
                    <p className="text-sm font-medium text-text-secondary">
                      {t("messenger:noUsersFound")}
                    </p>
                  </div>
                )}

                {/* Added role=listbox on container + role=option on
                    each user row so screen readers announce "list of N options"
                    and let users navigate with arrow keys (WCAG 4.1.2 Name, Role,
                    Value + ARIA APG combobox/listbox pattern). aria-label on
                    container declares the list purpose; aria-busy hides children
                    during async load to suppress "X options" announcement during
                    fetch. */}
                <div
                  ref={userListRef}
                  className="space-y-1"
                  role="listbox"
                  aria-label={t("messenger:searchUsers")}
                  aria-busy={isSearchLoading}
                  aria-multiselectable={isGroupMode}
                >
                  {(showCurrentSearch ? candidates : []).map((user) => {
                    // Group mode: a row tap toggles selection (the
                    // Check indicator + accent tint reflect it); DM mode keeps the
                    // single-select onSelect.
                    const isSelected = selectedIds.has(String(user.id))
                    return (
                      <m.button
                        key={user.id}
                        type="button"
                        role="option"
                        aria-selected={isGroupMode ? isSelected : false}
                        disabled={isGroupMode && isCreatingGroup}
                        onKeyDown={handleUserOptionKeyDown}
                        whileHover={omitWhenReducedMotion(prefersReducedMotion, {
                          x: 4,
                          backgroundColor: "var(--bg-surface-hover)",
                        })}
                        whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.98 })}
                        onClick={() =>
                          isGroupMode ? toggleUserSelection(user) : onSelect(String(user.id))
                        }
                        className={`w-full min-h-[60px] flex items-center gap-4 p-3.5 rounded-lg transition-colors text-left group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand disabled:opacity-medium disabled:cursor-not-allowed ${
                          isSelected ? "bg-brand-subtle-bg" : ""
                        }`}
                      >
                        <div className="relative shrink-0">
                          <SmartImage
                            srcRaw={user.avatar_url || AVATAR_PLACEHOLDER_URL}
                            fallback={AVATAR_PLACEHOLDER_URL}
                            alt=""
                            className="w-11 h-11 rounded-full border border-border-subtle object-cover"
                          />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-base font-medium truncate leading-tight text-text-primary">
                            {user.full_name}
                          </p>
                          <p className="text-xs text-text-secondary truncate">{user.email}</p>
                        </div>
                        {isGroupMode && (
                          <span
                            className={`flex size-6 shrink-0 items-center justify-center rounded-full border-2 transition-colors ${
                              isSelected
                                ? "border-brand bg-brand text-inverse-text"
                                : "border-border-strong"
                            }`}
                            aria-hidden="true"
                          >
                            {isSelected && <Check className="size-3.5" strokeWidth={3} />}
                          </span>
                        )}
                      </m.button>
                    )
                  })}
                </div>
              </div>

              {createError ? (
                <p role="alert" className="mt-3 text-sm font-medium text-error-text">
                  {createError}
                </p>
              ) : null}

              {/* Group-create CTA + the min-members hint. Disabled
                  until a non-empty name + ≥2 selected (backend ≥3 total). */}
              {isGroupMode && (
                <div className="mt-4 border-t border-border-subtle pt-4">
                  {/* Busy, not disabled, during the creation: a disabled button
                      drops the focus. */}
                  <button
                    type="button"
                    onClick={isCreatingGroup ? undefined : handleSubmitGroup}
                    disabled={!canSubmitGroup && !isCreatingGroup}
                    aria-disabled={isCreatingGroup || undefined}
                    aria-busy={isCreatingGroup || undefined}
                    className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-brand-solid px-5 text-sm font-medium text-on-brand transition-colors hover:bg-brand-solid-hover disabled:opacity-medium disabled:cursor-not-allowed aria-disabled:opacity-medium aria-disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                  >
                    <Users className="size-4" strokeWidth={2.25} aria-hidden="true" />
                    <span>
                      {isCreatingGroup ? t("messenger:creatingGroup") : t("messenger:createGroup")}
                    </span>
                  </button>
                  {isCreatingGroup && (
                    <p role="status" className="sr-only">
                      {t("messenger:creatingGroup")}
                    </p>
                  )}
                  {selectedUsers.length < MIN_GROUP_MEMBERS && (
                    <p className="mt-2 text-center text-xs text-text-secondary">
                      {t("messenger:error.minMembers")}
                    </p>
                  )}
                </div>
              )}
            </div>
          </m.div>
        </m.div>
      )}
    </AnimatePresence>,
    document.body
  )

  // Beside the overlay, not inside it: its clicks must not reach the backdrop.
  return (
    <>
      {overlay}
      {confirmation}
    </>
  )
}
