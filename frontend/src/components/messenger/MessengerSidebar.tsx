import { ContactList } from "@/components/messenger"
import { PageHeader } from "@/components/ui/PageHeader"
import { TextField } from "@/components/ui/TextField"
import { useMessengerController } from "@/hooks/features/useMessengerController"
import useMediaQuery from "@/hooks/useMediaQuery"
import { m } from "framer-motion"
import { MessageSquare, Search, SquarePen } from "lucide-react"
import { Dispatch, SetStateAction, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate } from "@tanstack/react-router"

interface MessengerSidebarProps {
  isMobile: boolean
  contacts: ReturnType<typeof useMessengerController>["contacts"]
  selectedChatId: string | null
  setIsNewChatModalOpen: Dispatch<SetStateAction<boolean>>
  /**
   * Wave 184 SW2 (Path B) — chats list query loading flag lifted from
   * useMessengerController (`chatsLoading` at hook line 451). When true,
   * ContactList renders skeleton rows BEFORE checking contacts.length === 0
   * so the user sees first-paint feedback during async fetch rather than
   * the W183 SW1 "No conversations yet" empty state flashing briefly.
   */
  isLoading?: boolean
  /**
   * Wave 184 SW3 (Path B) — chats list query error flag lifted from
   * useMessengerController. When true, ContactList renders a fetch-failure
   * error empty state with Retry CTA BEFORE the contacts-empty branch.
   * Distinguishes "no chats" (W183 SW1 empty state) from "network error"
   * (this branch) so users have an actionable retry path.
   */
  isError?: boolean
  /**
   * Wave 184 SW3 (Path B) — retry callback wired to React Query's
   * `refetch()` (typically `() => { void refetchChats() }`). Invoked
   * when the user clicks the Retry button inside the error empty state.
   */
  onRetry?: () => void
  hasMoreChats?: boolean
  isLoadingMoreChats?: boolean
  isRefreshingChats?: boolean
  moreChatsError?: boolean
  onLoadMoreChats?: () => Promise<void>
}

const MOBILE_MENU_WIDTH = 300

export function MessengerSidebar({
  isMobile,
  contacts,
  selectedChatId,
  setIsNewChatModalOpen,
  isLoading = false,
  isError = false,
  onRetry,
  hasMoreChats = false,
  isLoadingMoreChats = false,
  isRefreshingChats = false,
  moreChatsError = false,
  onLoadMoreChats,
}: MessengerSidebarProps) {
  const { t } = useTranslation(["messenger", "common"])
  const navigate = useNavigate()
  const [searchQuery, setSearchQuery] = useState("")
  const searchInputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null)
  // Wave 181 SW3 — useReducedMotion guards new-chat button micro-interactions
  // + sidebar slide-in/out transitions (Framer Motion already provides motion
  // reduction at MotionConfig level via W127 hoist, but framer-motion docs
  // recommend explicit per-component guards for prop-level control).
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const newChatHoverAnim = prefersReducedMotion ? undefined : { scale: 1.08 }
  const newChatTapAnim = prefersReducedMotion ? undefined : { scale: 0.94 }
  const sidebarInitial =
    isMobile && !prefersReducedMotion ? { x: -MOBILE_MENU_WIDTH, opacity: 0 } : undefined
  const sidebarExit =
    isMobile && !prefersReducedMotion ? { x: -MOBILE_MENU_WIDTH, opacity: 0 } : undefined

  // Wave 183 SW1 — Filter contacts by search query. Search input previously
  // had no effect on the rendered list (the search query was local state
  // disconnected from ContactList). Now matches user expectation that typing
  // narrows the contact list by name + last-message preview. Search empty
  // state is rendered by ContactList itself (isSearchActive prop + dedicated
  // "no results found" variant).
  const normalisedSearch = searchQuery.trim().toLowerCase()
  const isSearchActive = normalisedSearch.length > 0
  const filteredContacts = useMemo(() => {
    if (!isSearchActive) return contacts
    return contacts.filter((contact) => {
      const name = contact.name.toLowerCase()
      const lastMessage = contact.lastMessage.toLowerCase()
      return name.includes(normalisedSearch) || lastMessage.includes(normalisedSearch)
    })
  }, [contacts, isSearchActive, normalisedSearch])

  const handleStartNewChat = () => setIsNewChatModalOpen(true)
  const handleClearSearch = () => {
    setSearchQuery("")
    searchInputRef.current?.focus()
  }

  return (
    <m.div
      key="sidebar"
      initial={sidebarInitial}
      animate={{ x: 0, opacity: 1 }}
      exit={sidebarExit}
      transition={
        prefersReducedMotion ? { duration: 0 } : { duration: 0.4, ease: [0.22, 1, 0.36, 1] }
      }
      className="relative z-deep flex h-full w-full flex-col border-r border-border-subtle bg-surface md:w-(--layout-max-sidebar) lg:w-(--layout-max-sidebar)"
    >
      {/* Header + search share the flat sidebar surface; a 1px subtle border
          under the search separates the controls from the chat list. */}
      <div className="sticky top-0 z-deep bg-surface px-5 pt-5 pb-4">
        <PageHeader
          icon={MessageSquare}
          title={t("messenger:title")}
          actions={
            // The icon is the brand colour on the flat surface (>= 3:1 in both
            // themes); the msg-active token is a row background, not a
            // foreground, and left the icon at ~1.15:1.
            <m.button
              id="messenger-new-chat-btn"
              type="button"
              whileHover={newChatHoverAnim}
              whileTap={newChatTapAnim}
              onClick={handleStartNewChat}
              className="rounded-lg border border-border-subtle bg-surface p-2 text-brand min-h-[44px] min-w-[44px] flex items-center justify-center transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
              aria-label={t("messenger:newChat")}
            >
              <SquarePen className="h-5 w-5" strokeWidth={2.5} />
            </m.button>
          }
        />
      </div>

      <div className="border-b border-border-subtle px-5 pb-4">
        <TextField
          id="messenger-sidebar-search"
          ref={searchInputRef}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          inputClassName="min-h-11 py-2.5"
          leadingIcon={<Search className="h-4 w-4" />}
          placeholder={t("messenger:search")}
          // fullWidth widens the input itself. A wrapper className alone left
          // TextField's default `w-auto` input at its intrinsic ~20ch width.
          fullWidth
        />
      </div>

      <ContactList
        contacts={filteredContacts}
        selectedId={selectedChatId}
        onSelect={(id: string) =>
          navigate({
            to: "/messenger/$chatId",
            params: { chatId: id },
            // Switching between chats replaces the open one, so mobile back
            // always returns to the list rather than a previous chat.
            replace: selectedChatId != null,
            state: { messengerOpenedFromList: true },
          })
        }
        isSearchActive={isSearchActive}
        searchQuery={searchQuery.trim()}
        onStartNewChat={handleStartNewChat}
        onClearSearch={handleClearSearch}
        isLoading={isLoading}
        isError={isError}
        onRetry={onRetry}
      />

      {hasMoreChats && !isLoading && !isError && onLoadMoreChats && (
        <div className="shrink-0 px-4 pb-4 pt-2">
          {moreChatsError && (
            <p role="alert" className="mb-2 text-sm text-(--text-secondary)">
              {t("messenger:pagination.loadMoreError")}
            </p>
          )}
          <m.button
            type="button"
            disabled={isLoadingMoreChats || isRefreshingChats}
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
          </m.button>
        </div>
      )}
    </m.div>
  )
}
