import { act, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enMessenger from "@/i18n/locales/en/messenger.json"
import { createLazyI18n, createStrictI18n } from "@/tests/helpers/lazyI18n"

const { mockController, mockUseMessenger } = vi.hoisted(() => ({
  mockController: vi.fn(),
  mockUseMessenger: vi.fn(() => ({ isConnected: true })),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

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

vi.mock("@/components/messenger", () => ({
  ChatArea: ({ canManageChat }: { canManageChat: boolean }) => (
    <section aria-label="Chat area">
      {canManageChat ? <button type="button">Manage chat</button> : null}
    </section>
  ),
  MessengerSidebar: () => <aside aria-label="Conversation sidebar" />,
  NewChatModal: () => null,
  ForwardModal: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Forward message dialog" /> : null,
  GroupInfoPanel: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Group info dialog" /> : null,
}))

vi.mock("@/components/messenger/ProfileModal", () => ({
  ProfileModal: () => null,
}))

import MessengerFeature from "@/features/messenger/MessengerFeature"
import { createMediaQueryList } from "@/tests/helpers/matchMedia"

interface ConfirmDialogState {
  open: boolean
  title: string
  message: string
  confirmText?: string
  cancelText?: string
  variant?: "danger" | "warning" | "default"
  onConfirm: () => void
}

interface ControllerFixture {
  selectedChatId: string | null
  activeChat: null
  activeChatDisplay: { isGroup: boolean } | null
  isNewChatModalOpen: boolean
  setIsNewChatModalOpen: () => void
  showSearchInChat: boolean
  setShowSearchInChat: () => void
  searchQuery: string
  setSearchQuery: () => void
  showChatMenu: boolean
  setShowChatMenu: () => void
  contacts: unknown[]
  messages: unknown[]
  firstUnreadMessageId: null
  unreadDividerPending: boolean
  chatsLoading: boolean
  chatsFetching: boolean
  hasMoreChats: boolean
  isLoadingMoreChats: boolean
  moreChatsError: boolean
  handleLoadMoreChats: () => void
  messagesLoading: boolean
  chatsError: boolean
  refetchChats: () => Promise<void>
  messagesError: boolean
  refetchMessages: () => Promise<void>
  hasMoreMessages: boolean
  isLoadingOlderMessages: boolean
  olderMessagesError: boolean
  handleLoadOlderMessages: () => void
  profileUser: null
  handleViewProfile: () => void
  handleCloseProfile: () => void
  getOtherParticipant: () => null
  presenceMap: Record<string, unknown>
  confirmDialog: ConfirmDialogState | null
  setConfirmDialog: (next: ConfirmDialogState | null) => void
  handleSendMessage: () => void
  handleCreateChat: () => void
  handleCreateGroup: () => void
  isCreatingGroup: boolean
  chatError: string | null
  groupError: string | null
  groupActionError: string | null
  currentUserId: string | undefined
  showGroupInfo: boolean
  setShowGroupInfo: (open: boolean) => void
  handleRenameGroup: () => void
  handleAddMember: () => void
  handleRemoveMember: () => void
  isRenamingGroup: boolean
  isAddingMember: boolean
  canManageChat: boolean
  handleClearChat: () => void
  handleDeleteChat: () => void
  editingMessageId: string | null
  editingMessageContent: string
  setEditingMessageContent: () => void
  handleEditMessage: () => void
  handleSaveEdit: () => void
  handleCancelEdit: () => void
  handleDeleteMessage: () => void
  handleToggleReaction: () => void
  replyingTo: null
  handleStartReply: () => void
  handleCancelReply: () => void
  forwardSourceMessageId: string | null
  handleStartForward: () => void
  handleCancelForward: () => void
  handleForwardToChat: () => void
  isForwarding: boolean
  forwardError: string | null
}

function makeController(overrides: Partial<ControllerFixture> = {}): ControllerFixture {
  return {
    selectedChatId: null,
    activeChat: null,
    activeChatDisplay: null,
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
    firstUnreadMessageId: null,
    unreadDividerPending: false,
    chatsLoading: false,
    chatsFetching: false,
    hasMoreChats: false,
    isLoadingMoreChats: false,
    moreChatsError: false,
    handleLoadMoreChats: vi.fn(),
    messagesLoading: false,
    chatsError: false,
    refetchChats: vi.fn(() => Promise.resolve()),
    messagesError: false,
    refetchMessages: vi.fn(() => Promise.resolve()),
    hasMoreMessages: false,
    isLoadingOlderMessages: false,
    olderMessagesError: false,
    handleLoadOlderMessages: vi.fn(),
    profileUser: null,
    handleViewProfile: vi.fn(),
    handleCloseProfile: vi.fn(),
    getOtherParticipant: vi.fn(() => null),
    presenceMap: {},
    confirmDialog: null,
    setConfirmDialog: vi.fn(),
    handleSendMessage: vi.fn(),
    handleCreateChat: vi.fn(),
    handleCreateGroup: vi.fn(),
    isCreatingGroup: false,
    chatError: null,
    groupError: null,
    groupActionError: null,
    currentUserId: "user-1",
    showGroupInfo: false,
    setShowGroupInfo: vi.fn(),
    handleRenameGroup: vi.fn(),
    handleAddMember: vi.fn(),
    handleRemoveMember: vi.fn(),
    isRenamingGroup: false,
    isAddingMember: false,
    canManageChat: false,
    handleClearChat: vi.fn(),
    handleDeleteChat: vi.fn(),
    editingMessageId: null,
    editingMessageContent: "",
    setEditingMessageContent: vi.fn(),
    handleEditMessage: vi.fn(),
    handleSaveEdit: vi.fn(),
    handleCancelEdit: vi.fn(),
    handleDeleteMessage: vi.fn(),
    handleToggleReaction: vi.fn(),
    replyingTo: null,
    handleStartReply: vi.fn(),
    handleCancelReply: vi.fn(),
    forwardSourceMessageId: null,
    handleStartForward: vi.fn(),
    handleCancelForward: vi.fn(),
    handleForwardToChat: vi.fn(),
    isForwarding: false,
    forwardError: null,
    ...overrides,
  }
}

function stubMatchMedia({
  viewportWidth = 1024,
  reducedMotion = false,
}: {
  viewportWidth?: number
  reducedMotion?: boolean
} = {}) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => {
      let matches = false
      if (query.includes("prefers-reduced-motion: reduce")) {
        matches = reducedMotion
      } else {
        const below = /\(width < (\d+)px\)/u.exec(query)
        if (below) matches = viewportWidth < Number(below[1])
      }
      return createMediaQueryList(query, matches)
    },
  })
}

const originalMatchMedia = window.matchMedia

function renderMessenger() {
  const i18n = createLazyI18n({ messenger: enMessenger, common: enCommon })
  return {
    i18n,
    ...render(
      <I18nextProvider i18n={i18n}>
        <MessengerFeature />
      </I18nextProvider>
    ),
  }
}

beforeEach(() => {
  mockController.mockReturnValue(makeController())
  mockUseMessenger.mockReturnValue({ isConnected: true })
  stubMatchMedia()
})

afterEach(() => {
  vi.useRealTimers()
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: originalMatchMedia,
  })
})

describe("MessengerFeature edge behaviors", () => {
  it("keeps the status region empty while connected and during brief disconnects before the outage delay", () => {
    vi.useFakeTimers()
    mockUseMessenger.mockReturnValue({ isConnected: true })
    const { i18n, rerender } = renderMessenger()

    const status = screen.getByRole("status", { name: enMessenger.aria.connectionStatus })
    expect(status).toBeEmptyDOMElement()

    act(() => {
      vi.advanceTimersByTime(2_500)
    })
    expect(status).toBeEmptyDOMElement()

    mockUseMessenger.mockReturnValue({ isConnected: false })
    rerender(
      <I18nextProvider i18n={i18n}>
        <MessengerFeature />
      </I18nextProvider>
    )
    expect(status).toBeEmptyDOMElement()

    act(() => {
      vi.advanceTimersByTime(1_500)
    })
    expect(status).toBeEmptyDOMElement()

    mockUseMessenger.mockReturnValue({ isConnected: true })
    rerender(
      <I18nextProvider i18n={i18n}>
        <MessengerFeature />
      </I18nextProvider>
    )
    act(() => {
      vi.advanceTimersByTime(2_500)
    })
    expect(status).toBeEmptyDOMElement()
  })

  it("does not flash the banner when the first disconnect follows a long healthy connection", () => {
    vi.useFakeTimers()
    mockUseMessenger.mockReturnValue({ isConnected: true })
    const { i18n, rerender } = renderMessenger()
    const status = screen.getByRole("status", { name: enMessenger.aria.connectionStatus })
    act(() => {
      vi.advanceTimersByTime(5_000)
    })

    const appeared: string[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => appeared.push(node.textContent ?? ""))
      }
    })
    observer.observe(status, { childList: true, subtree: true })
    mockUseMessenger.mockReturnValue({ isConnected: false })
    rerender(
      <I18nextProvider i18n={i18n}>
        <MessengerFeature />
      </I18nextProvider>
    )
    appeared.push(
      ...observer
        .takeRecords()
        .flatMap((record) => [...record.addedNodes].map((node) => node.textContent ?? ""))
    )
    observer.disconnect()

    expect(appeared).toEqual([])
    expect(status).toBeEmptyDOMElement()
  })

  it("asks only for translation namespaces that exist", () => {
    mockUseMessenger.mockReturnValue({ isConnected: false })
    const { i18n, failedNamespaces } = createStrictI18n({
      en: { messenger: enMessenger, common: enCommon },
    })

    render(
      <I18nextProvider i18n={i18n}>
        <MessengerFeature />
      </I18nextProvider>
    )

    expect(
      screen.getByRole("status", { name: enMessenger.aria.connectionStatus })
    ).toBeInTheDocument()
    expect(failedNamespaces).toEqual([])
  })

  it("loads the messenger namespace lazily and announces sustained disconnects in the status region", () => {
    vi.useFakeTimers()
    mockUseMessenger.mockReturnValue({ isConnected: false })

    renderMessenger()

    const status = screen.getByRole("status", { name: enMessenger.aria.connectionStatus })
    expect(status).toBeEmptyDOMElement()

    act(() => {
      vi.advanceTimersByTime(2_000)
    })

    expect(status).toHaveTextContent(enMessenger.connectionStatus.lost)
    expect(status).toHaveTextContent(enMessenger.connectionStatus.reconnecting)
  })

  it("opens the forward dialog only when a source message id is selected", () => {
    mockController.mockReturnValue(makeController({ forwardSourceMessageId: null }))
    const { i18n, rerender } = renderMessenger()

    expect(screen.queryByRole("dialog", { name: "Forward message dialog" })).not.toBeInTheDocument()

    mockController.mockReturnValue(makeController({ forwardSourceMessageId: "message-42" }))
    rerender(
      <I18nextProvider i18n={i18n}>
        <MessengerFeature />
      </I18nextProvider>
    )

    expect(screen.getByRole("dialog", { name: "Forward message dialog" })).toBeInTheDocument()
  })

  it.each([
    {
      label: "open requested for a group chat",
      showGroupInfo: true,
      activeChatDisplay: { isGroup: true },
      expectedOpen: true,
    },
    {
      label: "panel closed for a group chat",
      showGroupInfo: false,
      activeChatDisplay: { isGroup: true },
      expectedOpen: false,
    },
    {
      label: "open requested for a direct chat",
      showGroupInfo: true,
      activeChatDisplay: { isGroup: false },
      expectedOpen: false,
    },
    {
      label: "open requested with no active chat",
      showGroupInfo: true,
      activeChatDisplay: null,
      expectedOpen: false,
    },
  ])(
    "gates the group info dialog accurately when $label",
    ({ showGroupInfo, activeChatDisplay, expectedOpen }) => {
      mockController.mockReturnValue(makeController({ showGroupInfo, activeChatDisplay }))

      renderMessenger()

      const dialog = screen.queryByRole("dialog", { name: "Group info dialog" })
      if (expectedOpen) {
        expect(dialog).toBeInTheDocument()
      } else {
        expect(dialog).not.toBeInTheDocument()
      }
    }
  )

  it("renders lazily loaded common confirm and cancel labels when confirmDialog omits custom text", () => {
    mockController.mockReturnValue(
      makeController({
        confirmDialog: {
          open: true,
          title: "Clear chat",
          message: "Clear chat history for everyone?",
          onConfirm: vi.fn(),
        },
      })
    )

    renderMessenger()

    const alertDialog = screen.getByRole("alertdialog")
    expect(alertDialog).toHaveTextContent("Clear chat")
    expect(screen.getByRole("button", { name: enCommon.buttons.confirm })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.buttons.cancel })).toBeInTheDocument()
  })

  it("forwards canManageChat permission to ChatArea without elevating regular members", () => {
    mockController.mockReturnValue(makeController({ canManageChat: false }))
    const { i18n, rerender } = renderMessenger()

    expect(screen.queryByRole("button", { name: "Manage chat" })).not.toBeInTheDocument()

    mockController.mockReturnValue(makeController({ canManageChat: true }))
    rerender(
      <I18nextProvider i18n={i18n}>
        <MessengerFeature />
      </I18nextProvider>
    )

    expect(screen.getByRole("button", { name: "Manage chat" })).toBeInTheDocument()
  })
})
