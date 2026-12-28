import { memo, useEffect, useId, useRef, useState } from "react"
import { AnimatePresence, m } from "framer-motion"
import { Check, Crown, LogOut, Pencil, Search, Trash2, UserPlus, X } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import client from "@/api/client"
import type { Chat, PresenceStatus } from "@/api/chat"
import type { User } from "@/types/User"
import SmartImage from "@/components/media/SmartImage"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import { BodyPortal } from "@/components/ui/BodyPortal"
import { useDebounced } from "@/hooks/useDebounced"
import useFocusTrap from "@/hooks/useFocusTrap"
import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"
import useMediaQuery from "@/hooks/useMediaQuery"
import { GroupAvatar } from "./GroupAvatar"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

interface GroupInfoPanelProps {
  open: boolean
  onClose: () => void
  /** The active group chat (participants + created_by + name). */
  chat: Chat | null
  currentUserId?: string
  presenceMap: Record<string, PresenceStatus>
  /** Rename the group (any member — backend authz,). */
  /** `onRenamed` runs once the server has accepted the new name. */
  onRename: (name: string, onRenamed: () => void) => void
  /** Add a user as a member (any member). */
  onAddMember: (userId: string) => void
  /** Remove a member — kick (owner-only) OR self-leave (always). */
  onRemoveMember: (userId: string) => void
  isRenaming?: boolean
  isAddingMember?: boolean
  /** Why the last rename, add or removal failed. */
  error?: string | null
}

const USERS_PAGE_LIMIT = 10
const MIN_SEARCH_LENGTH = 2

/** Keep the user-search gate explicit and independently contract-testable. */
export const shouldSearchGroupUsers = (
  open: boolean,
  showAddSearch: boolean,
  query: string
): boolean => open && showAddSearch && Array.from(query.trim()).length >= MIN_SEARCH_LENGTH

/**
 * group info / member-management panel. Mirrors
 * ProfileModal's a11y shell (focus trap, role=dialog + aria-modal, Escape, flat
 * surface, reduced-motion guards, 44px close). Authz mirrors the backend:
 * rename + add = any member; KICK (remove someone else) = owner only
 * (created_by === currentUserId); LEAVE (remove self) = always.
 */
export const GroupInfoPanel = memo(function GroupInfoPanel({
  open,
  onClose,
  chat,
  currentUserId,
  presenceMap,
  onRename,
  onAddMember,
  onRemoveMember,
  isRenaming = false,
  isAddingMember = false,
  error = null,
}: GroupInfoPanelProps) {
  const { t } = useTranslation(["messenger", "common"])
  const titleId = useId()
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  // The name being typed; null while the rename editor is closed.
  const [nameDraft, setNameDraft] = useState<string | null>(null)
  // The name the editor opened with: another member may rename the group
  // meanwhile, and that is not something typed here.
  const [openedName, setOpenedName] = useState("")
  const [showAddSearch, setShowAddSearch] = useState(false)
  const [search, setSearch] = useState("")
  const debouncedSearch = useDebounced(search, "search")
  // A close asked for while the new name is saved happens once the server has it.
  const [closeRequested, setCloseRequested] = useState(false)
  // A name being typed is lost with the panel.
  const { requestClose, confirmation, asking } = useDiscardConfirmation({
    open,
    dirty:
      nameDraft !== null &&
      nameDraft.trim() !== openedName.trim() &&
      nameDraft.trim() !== (chat?.name ?? "").trim(),
    saving: isRenaming,
    onCloseWhileSaving: () => setCloseRequested(true),
    onClose,
  })
  const trapPausedRef = useRef(false)

  useEffect(() => {
    if (!closeRequested || isRenaming) return
    setCloseRequested(false)
    // The name editor is gone only once the name is saved: a failed rename, or a
    // newer name typed since, keeps the panel.
    if (nameDraft === null) onClose()
  }, [closeRequested, isRenaming, nameDraft, onClose])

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
    returnFocus: true,
    escapeDeactivates: false,
  })

  useEffect(() => {
    if (!open) return
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Ignore Escape while another trap is above this panel. The panel's own discard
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

  // Reset transient sub-state when the panel closes.
  useEffect(() => {
    if (!open) {
      trapPausedRef.current = false
      setNameDraft(null)
      setShowAddSearch(false)
      setSearch("")
      setCloseRequested(false)
    }
  }, [open])

  const members = chat?.participants ?? []
  const ownerId = chat?.created_by ?? null
  const isOwner = !!currentUserId && ownerId === currentUserId
  const memberIds = new Set(members.map((m) => String(m.id)))

  // Add-member search — exclude existing members from the results.
  const {
    data: searchResults = [],
    isLoading: searchLoading,
    isError: searchError,
  } = useQuery({
    queryKey: ["users", "search", debouncedSearch],
    queryFn: async () => {
      const response = await client.get<User[]>(
        `/users?limit=${USERS_PAGE_LIMIT}&full_name=${encodeURIComponent(debouncedSearch)}`
      )
      // TanStack Query requires query functions to resolve a defined value;
      // treat a malformed/empty API payload as an empty result set instead of
      // emitting a runtime warning and leaving the search state ambiguous.
      return response.data ?? []
    },
    enabled: shouldSearchGroupUsers(open, showAddSearch, debouncedSearch),
  })
  const isCurrentSearch =
    search === debouncedSearch && shouldSearchGroupUsers(open, showAddSearch, search)
  const addableResults = isCurrentSearch
    ? searchResults.filter((u) => !memberIds.has(String(u.id)))
    : []

  const startRename = (currentChat: Chat) => {
    setOpenedName(currentChat.name ?? "")
    setNameDraft(currentChat.name ?? "")
  }
  const saveRename = (draft: string) => {
    if (isRenaming) return
    const trimmed = draft.trim()
    if (!trimmed) {
      setNameDraft(null)
      return
    }
    // The editor stays until the server has the name, so a failed rename keeps
    // what was typed. A name typed since then is not closed away either.
    onRename(trimmed, () =>
      setNameDraft((current) => (current?.trim() === trimmed ? null : current))
    )
  }

  return (
    <>
      <BodyPortal className="messenger-theme">
        <AnimatePresence>
          {open && chat && (
            <m.div
              key="group-info-panel"
              initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0 })}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={reducedMotionTransition(prefersReducedMotion, undefined)}
              className="fixed inset-0 z-overlay flex items-center justify-center bg-drawer-overlay p-4"
              role="presentation"
              onClick={requestClose}
            >
              <m.div
                ref={containerRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-describedby={`${titleId}-desc`}
                initial={reducedMotionInitial(prefersReducedMotion, {
                  opacity: 0,
                  scale: 0.92,
                  y: 20,
                })}
                animate={{ scale: 1, opacity: 1, y: 0 }}
                exit={reducedMotionExit(prefersReducedMotion, { scale: 0.92, opacity: 0, y: 20 })}
                transition={reducedMotionTransition(prefersReducedMotion, undefined)}
                className="z-modal flex max-h-[85vh] w-full max-w-[28rem] flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary md:max-w-[32rem]"
                onClick={(event) => event.stopPropagation()}
              >
                {/* Header — group identity + rename + close */}
                <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-6 py-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <GroupAvatar className="size-11" iconSize={20} />
                    <div className="min-w-0">
                      <h3 id={titleId} className="truncate text-lg font-semibold tracking-tight">
                        {chat.name?.trim() || t("messenger:group.untitled")}
                      </h3>
                      <p id={`${titleId}-desc`} className="text-xs text-text-secondary">
                        {t("messenger:group.members", { count: members.length })}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={requestClose}
                    aria-label={t("common:buttons.close")}
                    className="min-h-[44px] min-w-[44px] shrink-0 rounded-md p-2 flex items-center justify-center text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                  >
                    <X className="h-5 w-5" aria-hidden="true" />
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto custom-scrollbar p-6">
                  {error ? (
                    <p role="alert" className="mb-4 text-sm font-medium text-error-text">
                      {error}
                    </p>
                  ) : null}
                  {/* Rename (any member) */}
                  <div className="mb-5">
                    {nameDraft !== null ? (
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={nameDraft}
                          onChange={(e) => setNameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") saveRename(nameDraft)
                            if (e.key === "Escape") {
                              e.stopPropagation()
                              // A name being saved stays until the server answers.
                              if (!isRenaming) setNameDraft(null)
                            }
                          }}
                          maxLength={128}
                          aria-label={t("messenger:groupName")}
                          // eslint-disable-next-line jsx-a11y/no-autofocus
                          autoFocus
                          className="matte-input flex-1 min-h-[44px] rounded-lg px-4 text-sm"
                        />
                        <button
                          type="button"
                          onClick={() => saveRename(nameDraft)}
                          disabled={isRenaming || !nameDraft.trim()}
                          aria-label={t("common:buttons.save")}
                          className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-brand-solid text-on-brand transition-colors hover:bg-brand-solid-hover disabled:opacity-medium disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                        >
                          <Check className="size-5" strokeWidth={2.5} aria-hidden="true" />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => startRename(chat)}
                        className="inline-flex min-h-[44px] items-center gap-2 rounded-lg px-3 text-sm font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                      >
                        <Pencil className="size-4" strokeWidth={2} aria-hidden="true" />
                        {t("messenger:renameGroup")}
                      </button>
                    )}
                    {isRenaming ? (
                      <p role="status" className="mt-2 text-sm text-text-secondary">
                        {t("common:statuses.saving")}
                      </p>
                    ) : null}
                  </div>

                  {/* Add members (any member) */}
                  <div className="mb-4">
                    {showAddSearch ? (
                      <div className="space-y-2">
                        <div className="flex items-center gap-2">
                          <div className="relative flex-1">
                            <Search
                              className="pointer-events-none absolute inset-y-0 left-3.5 my-auto size-4 text-text-secondary"
                              aria-hidden="true"
                            />
                            <input
                              type="text"
                              value={search}
                              onChange={(e) => setSearch(e.target.value)}
                              placeholder={t("messenger:searchUsers")}
                              aria-label={t("messenger:searchUsers")}
                              // eslint-disable-next-line jsx-a11y/no-autofocus
                              autoFocus
                              className="matte-input w-full min-h-[44px] rounded-lg pl-10 pr-4 text-sm"
                            />
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setShowAddSearch(false)
                              setSearch("")
                            }}
                            aria-label={t("common:buttons.cancel")}
                            className="flex size-11 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                          >
                            <X className="size-5" aria-hidden="true" />
                          </button>
                        </div>
                        {isCurrentSearch && searchError && (
                          <p
                            role="alert"
                            className="px-2 py-3 text-center text-xs font-medium text-error-text"
                          >
                            {t("messenger:error.failedToLoadUsers")}
                          </p>
                        )}
                        {isCurrentSearch &&
                          !searchError &&
                          !searchLoading &&
                          addableResults.length === 0 && (
                            <p className="px-2 py-3 text-center text-xs text-text-secondary">
                              {t("messenger:noUsersFound")}
                            </p>
                          )}
                        {addableResults.map((u) => (
                          <button
                            key={u.id}
                            type="button"
                            disabled={isAddingMember}
                            onClick={() => onAddMember(String(u.id))}
                            className="flex w-full min-h-[52px] items-center gap-3 rounded-lg p-2.5 text-left transition-colors hover:bg-surface-hover disabled:opacity-medium disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
                          >
                            <SmartImage
                              srcRaw={u.avatar_url || AVATAR_PLACEHOLDER_URL}
                              fallback={AVATAR_PLACEHOLDER_URL}
                              alt=""
                              className="size-9 rounded-full border border-border-subtle object-cover"
                            />
                            <span className="flex-1 truncate text-sm font-medium text-text-primary">
                              {u.full_name}
                            </span>
                            <UserPlus
                              className="size-4 shrink-0 text-brand"
                              strokeWidth={2}
                              aria-hidden="true"
                            />
                          </button>
                        ))}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setShowAddSearch(true)}
                        className="inline-flex min-h-[44px] items-center gap-2 rounded-lg px-4 text-sm font-medium text-brand transition-colors hover:bg-brand-subtle-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                      >
                        <UserPlus className="size-4" strokeWidth={2.25} aria-hidden="true" />
                        {t("messenger:addMember")}
                      </button>
                    )}
                  </div>

                  {/* Member list */}
                  <ul
                    className="space-y-1"
                    aria-label={t("messenger:group.members", { count: members.length })}
                  >
                    {members.map((member) => {
                      const id = String(member.id)
                      const isSelf = id === currentUserId
                      const isMemberOwner = ownerId === id
                      const online = Object.hasOwn(presenceMap, id)
                        ? presenceMap[id]?.active
                        : false
                      // Owner can kick anyone but themselves; everyone can leave (self).
                      const canRemove = isSelf || (isOwner && !isMemberOwner)
                      return (
                        <li
                          key={id}
                          className="flex items-center gap-3 rounded-lg p-2.5 transition-colors hover:bg-surface-hover"
                        >
                          <div className="relative shrink-0">
                            <SmartImage
                              srcRaw={member.avatar_url || AVATAR_PLACEHOLDER_URL}
                              fallback={AVATAR_PLACEHOLDER_URL}
                              alt=""
                              className="size-10 rounded-full border border-border-subtle object-cover"
                            />
                            {online && (
                              <span
                                className="absolute bottom-0 right-0 size-3 rounded-full border-2 border-surface bg-msg-online"
                                aria-hidden="true"
                              />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-text-primary">
                              {member.full_name}
                              {isSelf && (
                                <span className="ml-1.5 text-xs text-text-secondary">
                                  {t("messenger:memberYou")}
                                </span>
                              )}
                            </p>
                            {isMemberOwner && (
                              <span className="inline-flex items-center gap-1 text-xs font-medium text-brand">
                                <Crown className="size-3" strokeWidth={2.25} aria-hidden="true" />
                                {t("messenger:groupOwner")}
                              </span>
                            )}
                          </div>
                          {canRemove && (
                            <button
                              type="button"
                              onClick={() => onRemoveMember(id)}
                              aria-label={
                                isSelf
                                  ? t("messenger:leaveGroup")
                                  : t("messenger:removeMember", { name: member.full_name })
                              }
                              className="flex size-9 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-error-bg hover:text-error-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error-text"
                            >
                              {isSelf ? (
                                <LogOut className="size-4" strokeWidth={2} aria-hidden="true" />
                              ) : (
                                <Trash2 className="size-4" strokeWidth={2} aria-hidden="true" />
                              )}
                            </button>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </div>

                {/* Leave group (always) */}
                <div className="border-t border-border-subtle px-6 py-4">
                  <button
                    type="button"
                    onClick={() => currentUserId && onRemoveMember(currentUserId)}
                    className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg border border-border-subtle px-5 text-sm font-medium text-error-text transition-colors hover:bg-error-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error-text"
                  >
                    <LogOut className="size-4" strokeWidth={2.25} aria-hidden="true" />
                    {t("messenger:leaveGroup")}
                  </button>
                </div>
              </m.div>
            </m.div>
          )}
        </AnimatePresence>
      </BodyPortal>
      {confirmation}
    </>
  )
})
