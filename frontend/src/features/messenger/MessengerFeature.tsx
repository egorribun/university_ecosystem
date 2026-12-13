import {
  ChatArea,
  ForwardModal,
  GroupInfoPanel,
  MessengerSidebar,
  NewChatModal,
} from "@/components/messenger"
import { ProfileModal } from "@/components/messenger/ProfileModal"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import { MessengerProvider, useMessenger } from "@/contexts/MessengerContext"
import { WebSocketProvider } from "@/hooks/useChatWebSocket"
import { useMessengerController } from "@/hooks/features/useMessengerController"
import useMediaQuery from "@/hooks/useMediaQuery"
import { breakpoints } from "@/theme/tokens"
import { AnimatePresence, m } from "framer-motion"
import { WifiOff } from "lucide-react"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"

/**
 * How long the socket must stay down before the connection banner appears.
 * The first connect and an ordinary reconnect (backoff under 1 s plus the
 * ticket round trip) finish sooner, so they neither shift the in-flow layout
 * nor announce the status again.
 */
const CONNECTION_BANNER_DELAY_MS = 2_000

/**
 * MessengerFeature — Wave 145 SW2 orchestrator.
 *
 * Mirror of `features/activity/ActivityFeature.tsx` + `features/events/EventsFeature.tsx`
 * convention (W112 SW2). Owns content + state; page wrapper (pages/Messenger.tsx)
 * owns FeatureErrorBoundary chrome.
 *
 * Routes `messenger.tsx` (list) + `messenger.$chatId.tsx` (detail) both lazy-import
 * the same `pages/Messenger.tsx` thin wrapper which delegates here. `selectedChatId`
 * is URL-derived via `useMessengerController` (`useParams({ strict: false })`) so
 * both routes render the same component with different `chatId` param.
 */
/**
 * The realtime providers live at the route boundary rather than in the global
 * shell.  This keeps chat's WebSocket/API graph out of every other route's
 * critical bundle while preserving the same provider order for this feature.
 */
export default function MessengerFeature() {
  return (
    <WebSocketProvider>
      <MessengerProvider>
        <MessengerFeatureContent />
      </MessengerProvider>
    </WebSocketProvider>
  )
}

/** True once the socket has been disconnected for the whole banner delay. */
function useSustainedDisconnect(isConnected: boolean) {
  const [delayElapsed, setDelayElapsed] = useState(false)
  useEffect(() => {
    if (isConnected) return
    const timer = setTimeout(() => setDelayElapsed(true), CONNECTION_BANNER_DELAY_MS)
    return () => {
      clearTimeout(timer)
      setDelayElapsed(false)
    }
  }, [isConnected])
  return !isConnected && delayElapsed
}

/**
 * WebSocket connection banner. It is a strip in the normal flow above both
 * panes, so it pushes the page header down instead of covering it at any
 * width. The polite live region stays mounted and only its content changes:
 * the status is announced once per sustained outage, not per reconnect attempt.
 */
function ConnectionStatusBanner({ isConnected }: { isConnected: boolean }) {
  const { t } = useTranslation("messenger")
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const showBanner = useSustainedDisconnect(isConnected)

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      aria-label={t("messenger:aria.connectionStatus")}
      className="shrink-0"
    >
      <AnimatePresence>
        {showBanner && (
          <m.div
            key="ws-disconnect-banner"
            initial={prefersReducedMotion ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={
              prefersReducedMotion
                ? { duration: 0 }
                : { duration: 0.2, ease: [0.22, 1, 0.36, 1] as const }
            }
            className="flex items-center justify-center gap-3 border-b border-border-subtle bg-surface px-4 py-2 text-warning-text"
          >
            <WifiOff className="size-4 shrink-0" strokeWidth={2.5} aria-hidden="true" />
            <div className="flex flex-col leading-tight">
              <span className="text-sm font-semibold">{t("messenger:connectionStatus.lost")}</span>
              <span className="text-xs">{t("messenger:connectionStatus.reconnecting")}</span>
            </div>
          </m.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function MessengerFeatureContent() {
  const { t } = useTranslation(["messenger", "common"])
  const {
    // State
    selectedChatId,
    activeChat,
    activeChatDisplay,
    isNewChatModalOpen,
    setIsNewChatModalOpen,
    showSearchInChat,
    setShowSearchInChat,
    searchQuery,
    setSearchQuery,
    showChatMenu,
    setShowChatMenu,

    // Data
    contacts,
    messages,
    firstUnreadMessageId,
    unreadDividerPending,
    // Wave 184 SW2 (Path B) — lifted query loading flags from useMessengerController
    // return value (chatsLoading + messagesLoading already exposed at lines 451-452
    // pre-W184 but never consumed by orchestrator). Now threaded through
    // MessengerSidebar → ContactList and ChatArea → ChatWindow so skeleton rows
    // can render while async fetches are in-flight. Defensive UX for low-bandwidth
    // users + first-paint feedback.
    chatsLoading,
    chatsFetching,
    hasMoreChats,
    isLoadingMoreChats,
    moreChatsError,
    handleLoadMoreChats,
    messagesLoading,
    // Wave 184 SW3 (Path B) — lifted query error flags + refetch handles
    // for ContactList + ChatWindow fetch-failure empty-state branches with
    // retry CTA. Pre-W184 fetch failures flashed the "No conversations
    // yet" / "Say hi" empty states wrongly — user had no way to distinguish
    // "empty" from "network error" + no path to retry without page reload.
    chatsError,
    refetchChats,
    messagesError,
    refetchMessages,
    hasMoreMessages,
    isLoadingOlderMessages,
    olderMessagesError,
    handleLoadOlderMessages,

    // Profile
    profileUser,
    isProfileLoading,
    profileError,
    handleViewProfile,
    handleCloseProfile,
    getOtherParticipant,
    presenceMap,

    // Dialogs
    confirmDialog,
    setConfirmDialog,

    // Actions
    handleSendMessage,
    handleCreateChat,
    handleCreateGroup,
    isCreatingGroup,
    chatError,
    groupError,
    groupActionError,
    currentUserId,
    showGroupInfo,
    setShowGroupInfo,
    handleRenameGroup,
    handleAddMember,
    handleRemoveMember,
    isRenamingGroup,
    isAddingMember,
    canManageChat,
    handleClearChat,
    handleDeleteChat,

    // Wave 205 SW6 — inline message edit + soft-delete. editingMessageId/
    // editingMessageContent drive the inline editor in ChatWindow; the four
    // handlers open/save/cancel the editor + open the delete confirm dialog.
    editingMessageId,
    editingMessageContent,
    setEditingMessageContent,
    handleEditMessage,
    handleSaveEdit,
    handleCancelEdit,
    handleDeleteMessage,

    // Wave 206 — emoji reaction toggle (optimistic + live).
    handleToggleReaction,

    // Wave 207 — reply/quote compose state + handlers.
    replyingTo,
    handleStartReply,
    handleCancelReply,

    // Wave 211 — forward compose state + handlers. forwardSourceMessageId !== null
    // opens the ForwardModal; handleStartForward wires each bubble's forward
    // button; handleForwardToChat dispatches the snapshot-copy forward to the
    // chosen destination; isForwarding disables the picker rows in-flight.
    forwardSourceMessageId,
    handleStartForward,
    handleCancelForward,
    handleForwardToChat,
    isForwarding,
    forwardError,
  } = useMessengerController()

  // Wave 183 SW6 — surface WS connection status. useMessenger().isConnected
  // flips false when ws-hub disconnects (e.g., backend down, network blip,
  // or W183 SW3 MAX_RECONNECT_ATTEMPTS cap reached). Banner gives user
  // visual feedback that messages may be delayed; ARIA live region
  // announces status change to screen-reader users.
  const { isConnected } = useMessenger()

  // `width <` (not `max-width:`) so exactly 768 px gets the two-pane layout,
  // matching the bottom nav, which `md:hidden` already hides at 768 px.
  const isMobile = useMediaQuery(`(width < ${breakpoints.mobile})`)

  const isBottomNavVisible = isMobile

  // Wave 203 SW1 — extract the two panes (props written once) so the
  // mobile/desktop branch below doesn't duplicate the prop lists. Both panes
  // are keyed so AnimatePresence (mobile) tracks the single-pane swap cleanly
  // and the desktop fragment reconciles them by stable key. `key="chat-area"`
  // is on the ChatArea instance (stable across chat switches); the W202
  // polish-v1 `key={selectedChatId}` lives on <ChatWindow> INSIDE ChatArea —
  // different level, unaffected.
  const sidebarPane = (
    <MessengerSidebar
      key="sidebar"
      isMobile={isMobile}
      contacts={contacts}
      selectedChatId={selectedChatId}
      setIsNewChatModalOpen={setIsNewChatModalOpen}
      isLoading={chatsLoading}
      isError={chatsError}
      hasMoreChats={hasMoreChats}
      isLoadingMoreChats={isLoadingMoreChats}
      isRefreshingChats={chatsFetching}
      moreChatsError={moreChatsError}
      onLoadMoreChats={handleLoadMoreChats}
      onRetry={() => {
        void refetchChats()
      }}
    />
  )

  const chatPane = (
    <ChatArea
      key="chat-area"
      isMobile={isMobile}
      selectedChatId={selectedChatId}
      activeChat={activeChat}
      activeChatDisplay={activeChatDisplay}
      onOpenGroupInfo={() => setShowGroupInfo(true)}
      messages={messages}
      firstUnreadMessageId={firstUnreadMessageId}
      unreadDividerPending={unreadDividerPending}
      messagesLoading={messagesLoading}
      messagesError={messagesError}
      onRetryMessages={() => {
        void refetchMessages()
      }}
      hasMoreMessages={hasMoreMessages}
      isLoadingOlderMessages={isLoadingOlderMessages}
      olderMessagesError={olderMessagesError}
      onLoadOlderMessages={handleLoadOlderMessages}
      showSearchInChat={showSearchInChat}
      setShowSearchInChat={setShowSearchInChat}
      searchQuery={searchQuery}
      setSearchQuery={setSearchQuery}
      showChatMenu={showChatMenu}
      setShowChatMenu={setShowChatMenu}
      handleSendMessage={handleSendMessage}
      handleViewProfile={handleViewProfile}
      handleClearChat={handleClearChat}
      handleDeleteChat={handleDeleteChat}
      canManageChat={canManageChat}
      getOtherParticipant={getOtherParticipant}
      presenceMap={presenceMap}
      editingMessageId={editingMessageId}
      editingMessageContent={editingMessageContent}
      onEditingContentChange={setEditingMessageContent}
      onEditMessage={handleEditMessage}
      onSaveEdit={handleSaveEdit}
      onCancelEdit={handleCancelEdit}
      onDeleteMessage={handleDeleteMessage}
      onToggleReaction={handleToggleReaction}
      replyingTo={replyingTo}
      onStartReply={handleStartReply}
      onCancelReply={handleCancelReply}
      onForward={handleStartForward}
    />
  )

  return (
    <div
      className="messenger-theme relative flex h-full flex-col overflow-hidden bg-page font-sans text-text-primary"
      style={{
        paddingBottom: isBottomNavVisible
          ? "calc(var(--bn-h, 4rem) + env(safe-area-inset-bottom, 0px) + var(--space-2))"
          : 0,
      }}
    >
      <ConnectionStatusBanner isConnected={isConnected} />

      {/* Wave 203 SW1 — mobile: one keyed pane at a time inside
          AnimatePresence mode="wait" (sidebar XOR chat-area, swap on
          selectedChatId). Desktop: both panes render side-by-side in a plain
          fragment (no AnimatePresence). Fixes the W202 §Honesty "multiple
          children with the same key" console warning that fired when both
          unkeyed panes rendered together inside mode="wait" on desktop. */}
      <div className="flex min-h-0 flex-1">
        {isMobile ? (
          <AnimatePresence mode="wait">{selectedChatId ? chatPane : sidebarPane}</AnimatePresence>
        ) : (
          <>
            {sidebarPane}
            {chatPane}
          </>
        )}
      </div>

      <NewChatModal
        open={isNewChatModalOpen}
        onClose={() => setIsNewChatModalOpen(false)}
        onSelect={(userId) => handleCreateChat(userId)}
        onCreateGroup={handleCreateGroup}
        isCreatingGroup={isCreatingGroup}
        currentUserId={currentUserId ?? null}
        chatError={chatError}
        groupError={groupError}
      />

      {/* Wave 211 — forward destination picker. Open when a message is selected
          for forwarding; lists the user's chats; a row tap dispatches the
          single-message snapshot-copy forward (the controller navigates to the
          destination on success, which closes this modal). */}
      <ForwardModal
        open={forwardSourceMessageId !== null}
        onClose={handleCancelForward}
        contacts={contacts}
        currentChatId={selectedChatId}
        onSelect={handleForwardToChat}
        isForwarding={isForwarding}
        error={forwardError}
        hasMoreChats={hasMoreChats}
        isLoadingMoreChats={isLoadingMoreChats}
        moreChatsError={moreChatsError}
        onLoadMoreChats={handleLoadMoreChats}
      />

      <ProfileModal
        user={profileUser}
        loading={isProfileLoading}
        error={profileError}
        onClose={handleCloseProfile}
      />

      {/* Wave 211 G4 (SW10) — group info / member-management panel. Opened from
          the group header (onOpenGroupInfo); rename + add/remove members + leave. */}
      <GroupInfoPanel
        open={showGroupInfo && activeChatDisplay?.isGroup === true}
        onClose={() => setShowGroupInfo(false)}
        chat={activeChat}
        currentUserId={currentUserId}
        presenceMap={presenceMap}
        onRename={handleRenameGroup}
        onAddMember={handleAddMember}
        onRemoveMember={handleRemoveMember}
        isRenaming={isRenamingGroup}
        isAddingMember={isAddingMember}
        error={groupActionError}
      />

      {confirmDialog && (
        <ConfirmDialog
          open={confirmDialog.open}
          title={confirmDialog.title}
          message={confirmDialog.message}
          confirmText={confirmDialog.confirmText || t("common:buttons.confirm")}
          cancelText={confirmDialog.cancelText || t("common:buttons.cancel")}
          variant={confirmDialog.variant}
          onConfirm={confirmDialog.onConfirm}
          onCancel={() => setConfirmDialog(null)}
        />
      )}
    </div>
  )
}
