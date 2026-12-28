import SmartImage from "@/components/media/SmartImage"
import { ChatWindow, MessageInput, TypingIndicator } from "@/components/messenger"
import { GroupAvatar } from "./GroupAvatar"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import { useMessenger } from "@/contexts/MessengerContext"
import { useMessengerController } from "@/hooks/features/useMessengerController"
import useMediaQuery from "@/hooks/useMediaQuery"
import { motion as motionTokens } from "@/theme/tokens"
import { cn } from "@/utils/cn"
import { AnimatePresence, m } from "framer-motion"
import {
  ChevronLeft,
  Loader2,
  MessageCircleOff,
  MessageSquare,
  MoreVertical,
  RotateCcw,
  Search,
  Trash2,
  TriangleAlert,
  User,
  Users,
  X,
} from "lucide-react"
import { memo, Dispatch, SetStateAction, useCallback, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router"
import {
  omitWhenReducedMotion,
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

/** Search focus is only scheduled while the search control is mounted. */
export function shouldFocusSearchInput(
  showSearchInChat: boolean,
  input: HTMLInputElement | null
): input is HTMLInputElement {
  return showSearchInChat && input !== null
}

const NOOP_CHAT_ACTION = () => undefined

interface ChatAreaProps {
  isMobile: boolean
  selectedChatId: string | null
  activeChat: ReturnType<typeof useMessengerController>["activeChat"]
  /**
   * the active chat's resolved display identity (group name +
   * member count vs the DM peer's name + presence), from useMessengerController.
   * Optional so ChatArea stays mountable in tests without the full wiring; the
   * header falls back to the DM path (getOtherParticipant) when absent.
   */
  activeChatDisplay?: ReturnType<typeof useMessengerController>["activeChatDisplay"]
  /** Loading, error, or unavailable state for a direct chat missing from the list. */
  singleChatStatus?: "loading" | "error" | "unavailable" | null
  /** Retry callback for a failed direct chat lookup. */
  onRetrySingleChat?: () => void
  /**
   * open the group info / member-management panel (the group
   * header's avatar+title button). Undefined for a DM (the header opens the peer
   * profile via handleViewProfile instead). Wired.
   */
  onOpenGroupInfo?: () => void
  messages: ReturnType<typeof useMessengerController>["messages"]
  /** The message the "unread messages" divider precedes; see ChatWindowProps. */
  firstUnreadMessageId?: string | null
  /** Whether the divider may still appear; see ChatWindowProps. */
  unreadDividerPending?: boolean
  /**
   * messages query loading flag lifted from
   * useMessengerController (`messagesLoading` at hook line 452). Passed
   * through to ChatWindow which renders skeleton message bubbles BEFORE
   * the no-messages-yet empty state. Defensive UX for low-bandwidth
   * users during message history fetch.
   */
  messagesLoading?: boolean
  /**
   * messages query error flag lifted from
   * useMessengerController. ChatWindow renders a fetch-failure empty
   * state with Retry CTA BEFORE the no-messages-yet branch. Distinguishes
   * "new chat" from "network error" so users have an actionable retry
   * path without page reload.
   */
  messagesError?: boolean
  /**
   * retry callback wired to React Query's
   * `refetch()` for the messages query (via MessengerFeature →
   * useMessengerController). Invoked by the Retry button inside the
   * error empty state.
   */
  onRetryMessages?: () => void
  hasMoreMessages?: boolean
  isLoadingOlderMessages?: boolean
  olderMessagesError?: boolean
  onLoadOlderMessages?: () => void | Promise<void>
  showSearchInChat: boolean
  setShowSearchInChat: Dispatch<SetStateAction<boolean>>
  searchQuery: string
  setSearchQuery: Dispatch<SetStateAction<string>>
  showChatMenu: boolean
  setShowChatMenu: Dispatch<SetStateAction<boolean>>
  handleSendMessage: (text: string, files: File[]) => void | Promise<boolean | string>
  handleViewProfile: () => void
  handleClearChat: () => void
  handleDeleteChat: () => void
  /** Capability resolved from the authenticated user's canonical role. */
  canManageChat?: boolean
  getOtherParticipant: ReturnType<typeof useMessengerController>["getOtherParticipant"]
  presenceMap: ReturnType<typeof useMessengerController>["presenceMap"]
  /**
   * Inline message edit + soft-delete, threaded from
   * useMessengerController through MessengerFeature into ChatWindow. See
   * ChatWindowProps for the per-field contract. All optional so ChatArea
   * stays mountable in tests without the full messenger wiring.
   */
  editingMessageId?: string | null
  editingMessageContent?: string
  onEditingContentChange?: (content: string) => void
  onEditMessage?: (messageId: string, currentText: string) => void
  onSaveEdit?: (messageId: string) => void
  onCancelEdit?: () => void
  onDeleteMessage?: (messageId: string) => void
  /**
   * Toggle an emoji reaction on a message, threaded from
   * useMessengerController through MessengerFeature into ChatWindow.
   */
  onToggleReaction?: (messageId: string, emoji: string) => void
  /**
   * Reply/quote, threaded from useMessengerController through
   * MessengerFeature. `replyingTo` drives the MessageInput compose chip;
   * `onStartReply` wires each ChatWindow bubble's reply button; `onCancelReply`
   * clears the reply context.
   */
  replyingTo?: { senderName: string | null; isMe: boolean; text: string } | null
  onStartReply?: (messageId: string) => void
  onCancelReply?: () => void
  /**
   * Forward, threaded from useMessengerController through
   * MessengerFeature. Wires each ChatWindow bubble's forward button → opens the
   * ForwardModal destination picker (mounted in MessengerFeature).
   */
  onForward?: (messageId: string) => void
}

export const ChatArea = memo(function ChatArea({
  isMobile,
  selectedChatId,
  activeChat,
  activeChatDisplay,
  singleChatStatus = null,
  onRetrySingleChat,
  onOpenGroupInfo,
  messages,
  firstUnreadMessageId = null,
  unreadDividerPending = false,
  messagesLoading = false,
  messagesError = false,
  onRetryMessages,
  hasMoreMessages = false,
  isLoadingOlderMessages = false,
  olderMessagesError = false,
  onLoadOlderMessages,
  showSearchInChat,
  setShowSearchInChat,
  searchQuery,
  setSearchQuery,
  showChatMenu,
  setShowChatMenu,
  handleSendMessage,
  handleViewProfile,
  handleClearChat,
  handleDeleteChat,
  canManageChat = false,
  getOtherParticipant,
  presenceMap,
  editingMessageId,
  editingMessageContent,
  onEditingContentChange,
  onEditMessage,
  onSaveEdit,
  onCancelEdit,
  onDeleteMessage,
  onToggleReaction,
  replyingTo,
  onStartReply,
  onCancelReply,
  onForward,
}: ChatAreaProps) {
  const { t } = useTranslation(["messenger", "common"])
  const navigate = useNavigate()
  const router = useRouter()
  const openedFromList = useRouterState({
    select: (state) => state.location.state.messengerOpenedFromList === true,
  })
  // A chat pushed from the list pops back to it; a deep-linked chat replaces
  // itself with the list so history never holds the list twice.
  const handleBackToChats = () => {
    if (openedFromList) router.history.back()
    else navigate({ to: "/messenger", replace: true })
  }
  const [searchInput, setSearchInput] = useState<HTMLInputElement | null>(null)
  const restoreSearchFocusRef = useRef<string | null>(null)
  const closeSearchInChat = () => {
    restoreSearchFocusRef.current = selectedChatId
    setShowSearchInChat(false)
    setSearchQuery("")
  }
  const setSearchToggle = useCallback(
    (node: HTMLButtonElement | null) => {
      if (node !== null && restoreSearchFocusRef.current === selectedChatId) {
        restoreSearchFocusRef.current = null
        node.focus()
      }
    },
    [selectedChatId]
  )
  // TypingIndicator wired to existing WebSocket presence channel
  // via useMessenger().getTypingUsersForChat (MessengerContext). No backend
  // changes needed; typing events flow through ws-hub presence subscription
  // already (infra).
  const { getTypingUsersForChat, sendTyping } = useMessenger()
  const openGroupInfo = onOpenGroupInfo ?? NOOP_CHAT_ACTION
  // The indicator is only mounted for an active chat, so there is no need to
  // allocate a placeholder array while the empty state is visible. The null
  // inactive value is never rendered and keeps the branch allocation-free.
  const typingUsers = selectedChatId ? getTypingUsersForChat(selectedChatId) : null
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const otherParticipant = activeChat ? getOtherParticipant(activeChat) : undefined
  const chatTitle = activeChat
    ? (activeChatDisplay?.name ?? otherParticipant?.full_name ?? undefined)
    : undefined
  const otherPresenceKey = otherParticipant?.id ?? ""
  const otherPresence = Object.hasOwn(presenceMap, otherPresenceKey)
    ? presenceMap[otherPresenceKey]
    : undefined
  const chatMenuRef = useRef<HTMLDivElement>(null)
  const chatMenuToggleRef = useRef<HTMLButtonElement>(null)
  const chatMenuItems = [
    activeChatDisplay?.isGroup
      ? {
          id: "group-info",
          icon: Users,
          label: t("messenger:groupInfo"),
          color: "text-brand",
          action: () => {
            setShowChatMenu(false)
            openGroupInfo()
          },
        }
      : {
          id: "view-profile",
          icon: User,
          label: t("messenger:viewProfile"),
          color: "text-brand",
          action: handleViewProfile,
        },
    ...(canManageChat
      ? [
          {
            id: "clear-chat",
            icon: MessageCircleOff,
            label: t("messenger:clearChat"),
            color: "text-warning-text",
            action: handleClearChat,
          },
          {
            id: "delete-chat",
            icon: Trash2,
            label: t("messenger:deleteChat"),
            color: "text-error-text",
            action: handleDeleteChat,
          },
        ]
      : []),
  ]

  // The open actions menu closes on Escape (focus returns to its toggle) and
  // on a press anywhere outside the toggle and the menu.
  useEffect(() => {
    if (!showChatMenu) return undefined
    const onPointerDown = (event: MouseEvent) => {
      if (event.target instanceof Node && chatMenuRef.current?.contains(event.target)) return
      setShowChatMenu(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      setShowChatMenu(false)
      chatMenuToggleRef.current?.focus()
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [showChatMenu, setShowChatMenu])

  // Wait-mode presence can attach the input after search opens. Track the
  // mounted node and cancel pending focus when search closes or it detaches.
  useEffect(() => {
    if (!shouldFocusSearchInput(showSearchInChat, searchInput)) return undefined

    const rafId = requestAnimationFrame(() => searchInput.focus())
    return () => cancelAnimationFrame(rafId)
  }, [showSearchInChat, searchInput])

  return (
    <m.div
      key="chat-area"
      initial={isMobile && !prefersReducedMotion ? { x: 300, opacity: 0 } : undefined}
      animate={{ x: 0, opacity: 1 }}
      exit={isMobile && !prefersReducedMotion ? { x: 300, opacity: 0 } : undefined}
      transition={reducedMotionTransition(prefersReducedMotion, {
        duration: motionTokens.durationMedium,
        ease: [0.22, 1, 0.36, 1],
      })}
      className="relative z-base flex h-full flex-1 flex-col overflow-hidden bg-page"
    >
      {selectedChatId && activeChat ? (
        <>
          <AnimatePresence mode="wait">
            {!showSearchInChat ? (
              <m.div
                key="header-normal"
                initial={reducedMotionInitial(prefersReducedMotion, { y: -20, opacity: 0 })}
                animate={{ y: 0, opacity: 1 }}
                exit={reducedMotionExit(prefersReducedMotion, { y: -20, opacity: 0 })}
                transition={reducedMotionTransition(prefersReducedMotion, undefined)}
                className="z-deep flex h-(--navbar-h-base) shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-surface px-(--spacing-4)"
              >
                {/* min-w-0 down to the title lets a long chat name truncate on
                    one line instead of wrapping out of the fixed-height bar. */}
                <div className="flex min-w-0 items-center gap-3">
                  {isMobile && (
                    <m.button
                      type="button"
                      whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.9 })}
                      onClick={handleBackToChats}
                      aria-label={t("messenger:backToChats")}
                      className="-ml-1 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                    >
                      <ChevronLeft className="h-5 w-5" strokeWidth={2.5} aria-hidden="true" />
                    </m.button>
                  )}
                  <m.button
                    type="button"
                    whileHover={omitWhenReducedMotion(prefersReducedMotion, { scale: 1.02 })}
                    whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.98 })}
                    className="flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border-none bg-transparent text-left outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                    onClick={() => {
                      if (activeChatDisplay?.isGroup) {
                        openGroupInfo()
                        return
                      }
                      handleViewProfile()
                    }}
                  >
                    <div className="relative shrink-0">
                      {/* group header: the GroupAvatar Users glyph +
                          "{n} members" (no per-user photo, no presence). DM header:
                          the peer photo + the pulsing presence ring
                          (ONE infinite animation, only on the open conversation
                          ContactList rows keep the static dot). */}
                      {activeChatDisplay?.isGroup ? (
                        <GroupAvatar className="size-11" iconSize={20} />
                      ) : (
                        <>
                          <SmartImage
                            srcRaw={otherParticipant?.avatar_url || AVATAR_PLACEHOLDER_URL}
                            fallback={AVATAR_PLACEHOLDER_URL}
                            // The name is the visible text right beside it; an
                            // alt repeating it made the button read the name twice.
                            alt=""
                            className="size-11 rounded-full border border-border-subtle object-cover"
                          />
                          {otherPresence?.active && (
                            <span
                              className="absolute bottom-0 right-0 size-3 rounded-full border-2 border-surface bg-msg-online"
                              aria-hidden="true"
                            />
                          )}
                        </>
                      )}
                    </div>
                    {/* The tooltip sits on the title block, not the button, so it
                        is not read again as the button's description. */}
                    <div className="min-w-0" title={chatTitle}>
                      <h2 className="truncate text-lg font-semibold leading-tight">
                        {activeChatDisplay?.name ?? otherParticipant?.full_name}
                      </h2>
                      {activeChatDisplay?.isGroup ? (
                        <p className="text-xs font-medium text-text-secondary">
                          {t("messenger:group.members", { count: activeChatDisplay.memberCount })}
                        </p>
                      ) : (
                        <AnimatePresence mode="wait">
                          {otherPresence?.active ? (
                            <m.p
                              key="online"
                              initial={reducedMotionInitial(prefersReducedMotion, {
                                opacity: 0,
                                y: 5,
                              })}
                              animate={{ opacity: 1, y: 0 }}
                              exit={reducedMotionExit(prefersReducedMotion, { opacity: 0, y: -5 })}
                              transition={reducedMotionTransition(prefersReducedMotion, undefined)}
                              className="text-xs font-medium text-success-text"
                            >
                              {t("messenger:online")}
                            </m.p>
                          ) : (
                            <m.p
                              key="offline"
                              initial={reducedMotionInitial(prefersReducedMotion, {
                                opacity: 0,
                                y: 5,
                              })}
                              animate={{ opacity: 1, y: 0 }}
                              exit={reducedMotionExit(prefersReducedMotion, { opacity: 0, y: -5 })}
                              transition={reducedMotionTransition(prefersReducedMotion, undefined)}
                              className="text-xs font-medium text-text-secondary"
                            >
                              {t("messenger:offline")}
                            </m.p>
                          )}
                        </AnimatePresence>
                      )}
                    </div>
                  </m.button>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <m.button
                    type="button"
                    id="chat-search-toggle"
                    ref={setSearchToggle}
                    aria-label={t("messenger:searchMessages")}
                    whileHover={omitWhenReducedMotion(prefersReducedMotion, { scale: 1.05 })}
                    whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.95 })}
                    onClick={() => setShowSearchInChat(true)}
                    className="min-h-[44px] min-w-[44px] rounded-lg p-2.5 transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                  >
                    <Search className="h-5 w-5 text-text-secondary" strokeWidth={2} />
                  </m.button>
                  <div ref={chatMenuRef} className="relative">
                    <m.button
                      ref={chatMenuToggleRef}
                      id="chat-menu-toggle"
                      type="button"
                      aria-label={t("messenger:chatActions")}
                      aria-expanded={showChatMenu}
                      aria-controls={showChatMenu ? "chat-actions-menu" : undefined}
                      whileHover={omitWhenReducedMotion(prefersReducedMotion, { scale: 1.05 })}
                      whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.95 })}
                      onClick={() => setShowChatMenu(!showChatMenu)}
                      className={cn(
                        "min-h-[44px] min-w-[44px] rounded-lg p-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand",
                        showChatMenu ? "bg-surface-hover" : "hover:bg-surface-hover"
                      )}
                    >
                      <MoreVertical className="h-5 w-5 text-text-secondary" strokeWidth={2} />
                    </m.button>
                    <AnimatePresence>
                      {showChatMenu && (
                        <m.div
                          id="chat-actions-menu"
                          initial={reducedMotionInitial(prefersReducedMotion, {
                            opacity: 0,
                            scale: 0.9,
                            y: 10,
                            x: 5,
                          })}
                          animate={{ opacity: 1, scale: 1, y: 0, x: 0 }}
                          exit={reducedMotionExit(prefersReducedMotion, {
                            opacity: 0,
                            scale: 0.9,
                            y: 10,
                          })}
                          transition={reducedMotionTransition(prefersReducedMotion, undefined)}
                          className="z-navbar absolute right-0 top-full mt-2 min-w-sidebar overflow-hidden rounded-lg border border-border-subtle bg-surface py-1 shadow-xs"
                        >
                          {chatMenuItems.map((item) => (
                            <button
                              id={`chat-action-${item.id}`}
                              key={item.id}
                              type="button"
                              onClick={item.action}
                              className="flex min-h-[44px] min-w-[44px] w-full items-center gap-3 px-4 py-2.5 text-left text-text-primary transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
                            >
                              <item.icon className={`h-5 w-5 ${item.color}`} aria-hidden="true" />
                              <span className="text-sm font-medium">{item.label}</span>
                            </button>
                          ))}
                        </m.div>
                      )}
                    </AnimatePresence>
                  </div>
                </div>
              </m.div>
            ) : (
              <m.div
                key="header-search"
                initial={reducedMotionInitial(prefersReducedMotion, { y: -20, opacity: 0 })}
                animate={{ y: 0, opacity: 1 }}
                exit={reducedMotionExit(prefersReducedMotion, { y: -20, opacity: 0 })}
                transition={reducedMotionTransition(prefersReducedMotion, undefined)}
                className="sticky top-0 z-deep flex h-(--navbar-h-base) shrink-0 items-center border-b border-border-subtle bg-surface px-(--spacing-4)"
              >
                <m.button
                  type="button"
                  whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.9 })}
                  onClick={closeSearchInChat}
                  className="mr-3 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                  aria-label={t("common:buttons.close")}
                >
                  <X className="h-6 w-6" strokeWidth={2} aria-hidden="true" />
                </m.button>
                <input
                  id="chat-search-input"
                  type="text"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") return
                    event.preventDefault()
                    event.stopPropagation()
                    closeSearchInChat()
                  }}
                  ref={setSearchInput}
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck="false"
                  placeholder={t("messenger:searchMessages")}
                  aria-label={t("messenger:searchMessages")}
                  className="min-h-11 flex-1 rounded-lg border border-border-subtle bg-surface px-4 py-2 text-base text-text-primary outline-none transition-colors placeholder:text-text-tertiary focus-visible:border-border-focus focus-visible:ring-2 focus-visible:ring-brand"
                />
              </m.div>
            )}
          </AnimatePresence>

          {/* searchQuery + onClearSearch threaded so
              ChatWindow can filter messages + render search-empty empty state.
              The raw `searchQuery` is passed through; ChatWindow applies
              `useDebounced(searchQuery, "search")` (200ms) internally so the
              per-keystroke render does NOT re-filter the message array.
              onClearSearch keeps search open and returns focus to the input
              so the user can type a new query immediately. */}
          <ChatWindow
            key={selectedChatId}
            chatId={selectedChatId}
            messages={messages}
            isGroupChat={activeChatDisplay?.isGroup ?? false}
            firstUnreadMessageId={firstUnreadMessageId}
            unreadDividerPending={unreadDividerPending}
            isLoading={messagesLoading}
            isError={messagesError}
            onRetry={onRetryMessages}
            hasMore={hasMoreMessages}
            isLoadingOlder={isLoadingOlderMessages}
            olderMessagesError={olderMessagesError}
            onLoadOlder={onLoadOlderMessages}
            searchQuery={showSearchInChat ? searchQuery : ""}
            onClearSearch={() => {
              setSearchQuery("")
              searchInput?.focus()
            }}
            editingMessageId={editingMessageId}
            editingMessageContent={editingMessageContent}
            onEditingContentChange={onEditingContentChange}
            onEditMessage={onEditMessage}
            onSaveEdit={onSaveEdit}
            onCancelEdit={onCancelEdit}
            onDeleteMessage={onDeleteMessage}
            onToggleReaction={onToggleReaction}
            onStartReply={onStartReply}
            onForward={onForward}
          />
          <TypingIndicator users={typingUsers!} prefersReducedMotion={prefersReducedMotion} />
          <MessageInput
            key={`message-input-${selectedChatId}`}
            onSend={handleSendMessage}
            replyingTo={replyingTo}
            onCancelReply={onCancelReply}
            onTyping={() => sendTyping(selectedChatId)}
          />
        </>
      ) : selectedChatId && singleChatStatus !== null ? (
        <>
          {isMobile && (
            <div className="z-deep flex h-(--navbar-h-base) shrink-0 items-center border-b border-border-subtle bg-surface px-(--spacing-4)">
              <m.button
                type="button"
                whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.9 })}
                onClick={handleBackToChats}
                aria-label={t("messenger:backToChats")}
                className="-ml-1 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <ChevronLeft className="h-5 w-5" strokeWidth={2.5} aria-hidden="true" />
              </m.button>
            </div>
          )}
          {singleChatStatus === "loading" ? (
            <div
              className="flex flex-1 flex-col items-center justify-center px-8 pt-12 pb-16 text-center"
              role="status"
              aria-busy="true"
              aria-label={t("messenger:loading.chat")}
            >
              <Loader2
                className="mb-4 size-8 animate-spin text-brand motion-reduce:animate-none"
                aria-hidden="true"
              />
              <p className="text-base font-medium text-text-secondary">
                {t("messenger:loading.chat")}
              </p>
            </div>
          ) : singleChatStatus === "error" ? (
            <div
              className="flex flex-1 flex-col items-center justify-center px-8 pt-12 pb-16 text-center"
              role="alert"
            >
              <div className="mb-5 flex size-16 items-center justify-center rounded-full bg-surface-hover text-brand">
                <TriangleAlert className="size-8" strokeWidth={1.5} aria-hidden="true" />
              </div>
              <h3 className="mb-2 text-base font-semibold leading-tight text-text-primary">
                {t("messenger:error.failedToLoadChat")}
              </h3>
              <p className="mb-6 max-w-[32rem] text-sm leading-relaxed text-text-secondary">
                {t("messenger:error.failedToLoadChatHint")}
              </p>
              {onRetrySingleChat && (
                <m.button
                  type="button"
                  whileHover={omitWhenReducedMotion(prefersReducedMotion, { scale: 1.04 })}
                  whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.96 })}
                  onClick={onRetrySingleChat}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-brand-solid px-5 text-sm font-medium text-on-brand transition-colors hover:bg-brand-solid-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
                >
                  <RotateCcw className="size-4" strokeWidth={2.5} aria-hidden="true" />
                  <span>{t("messenger:error.retry")}</span>
                </m.button>
              )}
            </div>
          ) : (
            <div
              className="flex flex-1 flex-col items-center justify-center px-8 pt-12 pb-16 text-center"
              role="status"
            >
              <div className="mb-5 flex size-16 items-center justify-center rounded-full bg-surface-hover text-brand">
                <MessageCircleOff className="size-8" strokeWidth={1.5} aria-hidden="true" />
              </div>
              <h3 className="mb-2 text-base font-semibold leading-tight text-text-primary">
                {t("messenger:error.chatUnavailable")}
              </h3>
              <p className="max-w-[32rem] text-sm leading-relaxed text-text-secondary">
                {t("messenger:error.chatUnavailableHint")}
              </p>
            </div>
          )}
        </>
      ) : (
        <div
          className="relative flex flex-1 flex-col items-center justify-center overflow-hidden px-8 pt-12 pb-16 text-center"
          role="status"
          aria-label={t("messenger:selectChat")}
        >
          <m.div
            initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0, y: 8 })}
            animate={{ opacity: 1, y: 0 }}
            transition={reducedMotionTransition(prefersReducedMotion, {
              duration: 0.6,
              ease: [0.22, 1, 0.36, 1] as const,
            })}
            className="mb-6 flex size-16 items-center justify-center rounded-full bg-surface-hover text-brand"
          >
            <MessageSquare className="size-8" strokeWidth={1.5} aria-hidden="true" />
          </m.div>
          {/* `self-stretch` lets the capped heading fill the cross axis of this
              centred flex column before `mx-auto` centres it. */}
          <h3 className="mx-auto max-w-[42rem] self-stretch text-center text-xl font-semibold text-text-primary">
            {t("messenger:selectChat")}
          </h3>
          <p className="mx-auto mt-2 max-w-[32rem] self-stretch text-center text-base text-text-secondary">
            {t("messenger:selectChatDesc")}
          </p>
        </div>
      )}
    </m.div>
  )
})
