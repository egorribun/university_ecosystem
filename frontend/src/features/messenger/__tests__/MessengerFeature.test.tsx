import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"

import MessengerFeature from "@/features/messenger/MessengerFeature"
import { expectInlineStyle, expectInlineStyleAbsent } from "@/tests/helpers/expectInlineStyle"

/**
 * MessengerFeature orchestrator unit tests (the last of the 3
 * previously untested messenger wrappers). The orchestrator owns the
 * sidebar/chat-area pane logic + the WebSocket-disconnect banner and
 * mounts the modals. Its data hook (useMessengerController, ~30 fields) +
 * useMessenger context + useMediaQuery are mocked via vi.hoisted (canonical
 * vitest pattern — factories may reference hoisted holders); child components
 * are stubbed so the test asserts orchestration, not child internals.
 */

const { mockController, mockUseMessenger, mockMediaQuery } = vi.hoisted(() => ({
  mockController: vi.fn(),
  mockUseMessenger: vi.fn((): { isConnected: boolean; tooManyTabs?: boolean } => ({
    isConnected: true,
  })),
  mockMediaQuery: vi.fn((_q: string) => false),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/hooks/features/useMessengerController", () => ({
  useMessengerController: () => mockController(),
}))

vi.mock("@/contexts/MessengerContext", () => ({
  MessengerProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useMessenger: () => mockUseMessenger(),
}))

vi.mock("@/hooks/useChatWebSocket", () => ({
  WebSocketProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (q: string) => mockMediaQuery(q),
}))

vi.mock("@/components/messenger", async () => {
  const actual =
    await vi.importActual<typeof import("@/components/messenger")>("@/components/messenger")
  return {
    ...actual,
    ChatArea: (props: {
      onOpenGroupInfo?: () => void
      onRetryMessages?: () => void
      singleChatStatus?: "loading" | "error" | "unavailable" | null
      onRetrySingleChat?: () => void
      hasMoreMessages?: boolean
      isLoadingOlderMessages?: boolean
      olderMessagesError?: boolean
      onLoadOlderMessages?: () => void
    }) => (
      <div
        data-testid="mock-chat-area"
        data-single-chat-status={props.singleChatStatus ?? ""}
        data-has-more={String(!!props.hasMoreMessages)}
        data-loading-older={String(!!props.isLoadingOlderMessages)}
        data-older-error={String(!!props.olderMessagesError)}
      >
        <button data-testid="mock-open-group-info" onClick={props.onOpenGroupInfo} />
        <button data-testid="mock-retry-messages" onClick={props.onRetryMessages} />
        <button data-testid="mock-retry-single-chat" onClick={props.onRetrySingleChat} />
        <button data-testid="mock-load-older" onClick={props.onLoadOlderMessages} />
      </div>
    ),
    MessengerSidebar: (props: { onRetry?: () => void }) => (
      <div data-testid="mock-sidebar">
        <button data-testid="mock-retry-chats" onClick={props.onRetry} />
      </div>
    ),
    NewChatModal: (props: {
      open?: boolean
      onClose?: () => void
      onSelect?: (userId: string) => void
      currentUserId?: string | null
      chatError?: string | null
      groupError?: string | null
    }) => (
      <div
        data-testid="mock-new-chat-modal"
        data-open={String(!!props.open)}
        data-current-user={String(props.currentUserId)}
        data-chat-error={props.chatError ?? ""}
        data-group-error={props.groupError ?? ""}
      >
        <button data-testid="mock-new-chat-close" onClick={props.onClose} />
        <button data-testid="mock-new-chat-select" onClick={() => props.onSelect?.("user-1")} />
      </div>
    ),
    // ForwardModal + GroupInfoPanel mocked (GroupInfoPanel uses
    // useQuery for the add-member search → would need a QueryClientProvider).
    ForwardModal: (props: {
      open?: boolean
      onClose?: () => void
      error?: string | null
      hasMoreChats?: boolean
      onLoadMoreChats?: () => void
    }) => (
      <div
        data-testid="mock-forward-modal"
        data-open={String(!!props.open)}
        data-error={props.error ?? ""}
        data-has-more={String(!!props.hasMoreChats)}
      >
        <button data-testid="mock-forward-load-more" onClick={props.onLoadMoreChats} />
        <button data-testid="mock-forward-close" onClick={props.onClose} />
      </div>
    ),
    GroupInfoPanel: (props: { open?: boolean; onClose?: () => void; error?: string | null }) => (
      <div
        data-testid="mock-group-info-panel"
        data-open={String(!!props.open)}
        data-error={props.error ?? ""}
      >
        <button data-testid="mock-group-info-close" onClick={props.onClose} />
      </div>
    ),
  }
})

vi.mock("@/components/messenger/ProfileModal", () => ({
  ProfileModal: (props: { onClose?: () => void }) => (
    <div data-testid="mock-profile-modal">
      <button data-testid="mock-profile-close" onClick={props.onClose} />
    </div>
  ),
}))

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: (props: { open?: boolean; onConfirm?: () => void; onCancel?: () => void }) => (
    <div data-testid="mock-confirm-dialog" data-open={String(!!props.open)}>
      <button data-testid="mock-confirm" onClick={props.onConfirm} />
      <button data-testid="mock-cancel" onClick={props.onCancel} />
    </div>
  ),
}))

// Controller fixture — provides every field MessengerFeature destructures.
// vi.fn() handlers; null/empty data by default. Override per test.
const makeController = (overrides: Record<string, unknown> = {}) => ({
  selectedChatId: null,
  activeChat: null,
  isNewChatModalOpen: false,
  setIsNewChatModalOpen: vi.fn(),
  showSearchInChat: false,
  setShowSearchInChat: vi.fn(),
  searchQuery: "",
  setSearchQuery: vi.fn(),
  showChatMenu: false,
  setShowChatMenu: vi.fn(),
  contacts: [],
  messages: [],
  chatsLoading: false,
  messagesLoading: false,
  chatsError: false,
  refetchChats: vi.fn(),
  singleChatStatus: null,
  refetchSingleChat: vi.fn(),
  messagesError: false,
  refetchMessages: vi.fn(),
  hasMoreMessages: false,
  isLoadingOlderMessages: false,
  olderMessagesError: false,
  handleLoadOlderMessages: vi.fn(),
  profileUser: null,
  isProfileLoading: false,
  profileError: false,
  handleViewProfile: vi.fn(),
  handleCloseProfile: vi.fn(),
  getOtherParticipant: vi.fn(() => null),
  presenceMap: {},
  confirmDialog: null,
  setConfirmDialog: vi.fn(),
  handleSendMessage: vi.fn(),
  handleCreateChat: vi.fn(),
  handleClearChat: vi.fn(),
  handleDeleteChat: vi.fn(),
  // Forward
  forwardSourceMessageId: null,
  handleStartForward: vi.fn(),
  handleCancelForward: vi.fn(),
  handleForwardToChat: vi.fn(),
  isForwarding: false,
  // group display + create + member mgmt
  activeChatDisplay: null,
  handleCreateGroup: vi.fn(),
  isCreatingGroup: false,
  currentUserId: "current-user-id",
  showGroupInfo: false,
  setShowGroupInfo: vi.fn(),
  handleRenameGroup: vi.fn(),
  handleAddMember: vi.fn(),
  handleRemoveMember: vi.fn(),
  isRenamingGroup: false,
  isAddingMember: false,
  isRemovingMember: false,
  actionError: null,
  dismissActionError: vi.fn(),
  ...overrides,
})

beforeEach(() => {
  mockController.mockReturnValue(makeController())
  mockUseMessenger.mockReturnValue({ isConnected: true })
  mockMediaQuery.mockReturnValue(false)
})

// Answers width media queries the way a browser at this viewport width would,
// in both the `max-width:` and the range (`width <`) syntax.
const viewportOf = (width: number) => (query: string) => {
  const below = /\(width < (\d+)px\)/u.exec(query)
  if (below) return width < Number(below[1])
  const atMost = /\(max-width: (\d+)px\)/u.exec(query)
  if (atMost) return width <= Number(atMost[1])
  return false
}

describe("MessengerFeature", () => {
  it("renders sidebar + chat area on a flat page surface on desktop", () => {
    const { container } = render(<MessengerFeature />)
    expect(screen.getByTestId("mock-sidebar")).toBeTruthy()
    expect(screen.getByTestId("mock-chat-area")).toBeTruthy()
    const root = container.firstElementChild!
    expect(root).toHaveClass("messenger-theme", "bg-page", "text-text-primary", "flex-col")
    // Only the empty connection live region precedes the panes; no decorative
    // backdrop layer sits between them.
    const [statusRegion, panes] = Array.from(root.children)
    expect(statusRegion).toBe(screen.getByRole("status"))
    expect(statusRegion).toBeEmptyDOMElement()
    expect(panes).toHaveClass("flex", "min-h-0", "flex-1")
    expect(panes!.firstElementChild).toBe(screen.getByTestId("mock-sidebar"))
  })

  it("mounts persistent modals and omits the confirm dialog until it is needed", () => {
    render(<MessengerFeature />)
    expect(screen.getByTestId("mock-new-chat-modal")).toBeTruthy()
    expect(screen.getByTestId("mock-profile-modal")).toBeTruthy()
    expect(screen.queryByTestId("mock-confirm-dialog")).toBeNull()
  })

  describe("WS connection banner", () => {
    // Mirrors CONNECTION_BANNER_DELAY_MS in MessengerFeature.
    const BANNER_DELAY_MS = 2_000

    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms)
      })

    it("shows an in-flow strip above the panes once the socket stays disconnected", () => {
      mockUseMessenger.mockReturnValue({ isConnected: false })
      const { container } = render(<MessengerFeature />)
      const status = screen.getByRole("status", { name: "messenger:aria.connectionStatus" })
      expect(status).toHaveAttribute("aria-live", "polite")
      expect(status).toHaveAttribute("aria-atomic", "true")
      expect(status).toBeEmptyDOMElement()

      advance(BANNER_DELAY_MS - 1)
      expect(status).toBeEmptyDOMElement()
      advance(1)
      expect(status).toHaveTextContent(
        "messenger:connectionStatus.lostmessenger:connectionStatus.reconnecting"
      )
      expect(status.querySelector("svg")).toHaveClass("lucide-wifi-off")

      // The strip is the first flow child, so the panes (and the page header
      // inside the sidebar) start below it instead of underneath it.
      const root = container.firstElementChild!
      expect(root.firstElementChild).toBe(status)
      expect(status.nextElementSibling).toContainElement(screen.getByTestId("mock-sidebar"))
      expect(status).toHaveClass("shrink-0")
      const strip = status.firstElementChild!
      // A flat full-width strip with the warning foreground, not an overlay.
      expect(strip).toHaveClass(
        "border-b",
        "border-border-subtle",
        "bg-surface",
        "text-warning-text"
      )
      expect(strip.className).not.toMatch(/\b(absolute|fixed|z-overlay|shadow-\w+)\b/u)
    })

    it("keeps the live region empty while connected", () => {
      mockUseMessenger.mockReturnValue({ isConnected: true })
      render(<MessengerFeature />)
      advance(BANNER_DELAY_MS * 2)
      expect(screen.getByRole("status")).toBeEmptyDOMElement()
      expect(screen.queryByText("messenger:connectionStatus.lost")).toBeNull()
    })

    it("does not announce a reconnect that finishes within the delay", () => {
      mockUseMessenger.mockReturnValue({ isConnected: false })
      const { rerender } = render(<MessengerFeature />)
      const status = screen.getByRole("status")

      advance(BANNER_DELAY_MS - 500)
      mockUseMessenger.mockReturnValue({ isConnected: true })
      rerender(<MessengerFeature />)
      advance(BANNER_DELAY_MS)
      expect(status).toBeEmptyDOMElement()

      // A later outage waits for the full delay again, in the same live region.
      mockUseMessenger.mockReturnValue({ isConnected: false })
      rerender(<MessengerFeature />)
      advance(BANNER_DELAY_MS - 1)
      expect(status).toBeEmptyDOMElement()
      advance(1)
      expect(screen.getByRole("status")).toBe(status)
      expect(status).toHaveTextContent("messenger:connectionStatus.lost")
    })

    it("says at once that there are too many tabs, also while a retry is open", () => {
      mockUseMessenger.mockReturnValue({ isConnected: false, tooManyTabs: true })
      const { rerender } = render(<MessengerFeature />)
      const status = screen.getByRole("status")
      expect(status).toHaveTextContent(
        "messenger:connectionStatus.tooManyTabsmessenger:connectionStatus.closeSomeTabs"
      )
      expect(status).not.toHaveTextContent("messenger:connectionStatus.lost")
      // Not the icon of a lost network: the network is fine.
      expect(status.querySelector("svg")).toHaveClass("lucide-triangle-alert")

      mockUseMessenger.mockReturnValue({ isConnected: true, tooManyTabs: true })
      rerender(<MessengerFeature />)
      expect(status).toHaveTextContent("messenger:connectionStatus.tooManyTabs")
    })

    it("uses the reduced-motion disconnect transition", () => {
      mockUseMessenger.mockReturnValue({ isConnected: false })
      mockMediaQuery.mockImplementation((q: string) => q.includes("prefers-reduced-motion"))
      render(<MessengerFeature />)
      advance(BANNER_DELAY_MS)
      const strip = screen.getByRole("status").firstElementChild as HTMLElement
      // No entrance keyframe: the strip renders at its final opacity at once.
      expect(strip.style.opacity).toBe("1")
      expect(strip).toHaveTextContent("messenger:connectionStatus.lost")
    })
  })

  it("reserves room for the bottom navigation on mobile only", () => {
    mockMediaQuery.mockImplementation(viewportOf(390))
    const { container, unmount } = render(<MessengerFeature />)
    expectInlineStyle(container.firstElementChild, {
      paddingBottom: "calc(var(--bn-h, 4rem) + env(safe-area-inset-bottom, 0px) + var(--space-2))",
    })
    unmount()

    mockMediaQuery.mockImplementation(viewportOf(1280))
    const desktop = render(<MessengerFeature />)
    expectInlineStyleAbsent(desktop.container.firstElementChild, {
      paddingBottom: "calc(var(--bn-h, 4rem) + env(safe-area-inset-bottom, 0px) + var(--space-2))",
    })
    expect((desktop.container.firstElementChild as HTMLElement).style.paddingBottom).toBe("0px")
  })

  it("announces why an action on a chat was refused and lets it be closed", () => {
    const dismissActionError = vi.fn()
    mockController.mockReturnValue(
      makeController({ actionError: "Вы не участник этого чата", dismissActionError })
    )
    render(<MessengerFeature />)

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("Вы не участник этого чата")
    fireEvent.click(within(alert).getByRole("button"))
    expect(dismissActionError).toHaveBeenCalledOnce()
  })

  it("mobile + no chat selected → sidebar only (chat area hidden)", () => {
    mockMediaQuery.mockImplementation(viewportOf(390))
    mockController.mockReturnValue(makeController({ selectedChatId: null }))
    render(<MessengerFeature />)
    expect(screen.getByTestId("mock-sidebar")).toBeTruthy()
    expect(screen.queryByTestId("mock-chat-area")).toBeFalsy()
  })

  it("mobile + chat selected → chat area only (sidebar hidden)", () => {
    mockMediaQuery.mockImplementation(viewportOf(390))
    mockController.mockReturnValue(makeController({ selectedChatId: "chat-1" }))
    render(<MessengerFeature />)
    expect(screen.getByTestId("mock-chat-area")).toBeTruthy()
    expect(screen.queryByTestId("mock-sidebar")).toBeFalsy()
  })

  it("switches to the two-pane layout at 768 px, where the bottom nav is hidden", () => {
    mockController.mockReturnValue(makeController({ selectedChatId: "chat-1" }))
    mockMediaQuery.mockImplementation(viewportOf(767))
    const { unmount } = render(<MessengerFeature />)
    expect(screen.queryByTestId("mock-sidebar")).toBeFalsy()
    unmount()

    // The bottom nav is `md:hidden` (width >= 768 px); the page must not keep
    // its single-pane layout and bottom-nav padding at exactly that width.
    mockMediaQuery.mockImplementation(viewportOf(768))
    render(<MessengerFeature />)
    expect(screen.getByTestId("mock-sidebar")).toBeTruthy()
    expect(screen.getByTestId("mock-chat-area")).toBeTruthy()
  })

  it("forwards single-chat status and retry callback to the chat area", () => {
    const refetchSingleChat = vi.fn()
    mockController.mockReturnValue(
      makeController({
        selectedChatId: "chat-500",
        singleChatStatus: "error",
        refetchSingleChat,
      })
    )

    render(<MessengerFeature />)
    expect(screen.getByTestId("mock-chat-area")).toHaveAttribute("data-single-chat-status", "error")
    fireEvent.click(screen.getByTestId("mock-retry-single-chat"))
    expect(refetchSingleChat).toHaveBeenCalledTimes(1)
  })

  it("threads cursor-history state and action into the active chat", () => {
    const handleLoadOlderMessages = vi.fn()
    mockController.mockReturnValue(
      makeController({
        hasMoreMessages: true,
        isLoadingOlderMessages: true,
        olderMessagesError: true,
        handleLoadOlderMessages,
      })
    )

    render(<MessengerFeature />)
    const chatArea = screen.getByTestId("mock-chat-area")
    expect(chatArea.getAttribute("data-has-more")).toBe("true")
    expect(chatArea.getAttribute("data-loading-older")).toBe("true")
    expect(chatArea.getAttribute("data-older-error")).toBe("true")
    fireEvent.click(screen.getByTestId("mock-load-older"))
    expect(handleLoadOlderMessages).toHaveBeenCalledTimes(1)
  })

  it("wires retry, modal, group-panel, and confirm callbacks", () => {
    const refetchChats = vi.fn()
    const refetchMessages = vi.fn()
    const setIsNewChatModalOpen = vi.fn()
    const handleCreateChat = vi.fn()
    const handleCloseProfile = vi.fn()
    const handleCancelForward = vi.fn()
    const setShowGroupInfo = vi.fn()
    const setConfirmDialog = vi.fn()
    const onConfirm = vi.fn()
    mockController.mockReturnValue(
      makeController({
        chatsError: true,
        refetchChats,
        messagesError: true,
        refetchMessages,
        isNewChatModalOpen: true,
        setIsNewChatModalOpen,
        handleCreateChat,
        profileUser: { id: "profile-1" },
        handleCloseProfile,
        forwardSourceMessageId: "message-1",
        handleCancelForward,
        showGroupInfo: true,
        activeChatDisplay: { isGroup: true },
        setShowGroupInfo,
        confirmDialog: { open: true, title: "Confirm", message: "Proceed", onConfirm },
        setConfirmDialog,
      })
    )

    render(<MessengerFeature />)
    fireEvent.click(screen.getByTestId("mock-retry-chats"))
    fireEvent.click(screen.getByTestId("mock-retry-messages"))
    fireEvent.click(screen.getByTestId("mock-new-chat-close"))
    fireEvent.click(screen.getByTestId("mock-new-chat-select"))
    fireEvent.click(screen.getByTestId("mock-profile-close"))
    fireEvent.click(screen.getByTestId("mock-forward-close"))
    fireEvent.click(screen.getByTestId("mock-open-group-info"))
    fireEvent.click(screen.getByTestId("mock-group-info-close"))
    fireEvent.click(screen.getByTestId("mock-confirm"))
    fireEvent.click(screen.getByTestId("mock-cancel"))

    expect(refetchChats).toHaveBeenCalledTimes(1)
    expect(refetchMessages).toHaveBeenCalledTimes(1)
    expect(setIsNewChatModalOpen).toHaveBeenCalledWith(false)
    expect(handleCreateChat).toHaveBeenCalledWith("user-1")
    expect(handleCloseProfile).toHaveBeenCalledTimes(1)
    expect(handleCancelForward).toHaveBeenCalledTimes(1)
    expect(setShowGroupInfo).toHaveBeenCalledWith(true)
    expect(setShowGroupInfo).toHaveBeenCalledWith(false)
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(setConfirmDialog).toHaveBeenCalledWith(null)
  })

  it("hands each dialog the failure and paging state of its action", () => {
    const handleLoadMoreChats = vi.fn()
    mockController.mockReturnValue(
      makeController({
        chatError: "chat failed",
        groupError: "group failed",
        forwardError: "forward failed",
        groupActionError: "group update failed",
        hasMoreChats: true,
        handleLoadMoreChats,
        forwardSourceMessageId: "message-1",
        activeChatDisplay: { isGroup: true },
      })
    )

    render(<MessengerFeature />)

    const newChat = screen.getByTestId("mock-new-chat-modal")
    expect(newChat).toHaveAttribute("data-current-user", "current-user-id")
    expect(newChat).toHaveAttribute("data-chat-error", "chat failed")
    expect(newChat).toHaveAttribute("data-group-error", "group failed")
    const forward = screen.getByTestId("mock-forward-modal")
    expect(forward).toHaveAttribute("data-error", "forward failed")
    expect(forward).toHaveAttribute("data-has-more", "true")
    fireEvent.click(screen.getByTestId("mock-forward-load-more"))
    expect(handleLoadMoreChats).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("mock-group-info-panel")).toHaveAttribute(
      "data-error",
      "group update failed"
    )
  })

  it("offers no excluded user to the new-chat dialog before the account is known", () => {
    mockController.mockReturnValue(makeController({ currentUserId: undefined }))

    render(<MessengerFeature />)

    expect(screen.getByTestId("mock-new-chat-modal")).toHaveAttribute("data-current-user", "null")
  })
})
