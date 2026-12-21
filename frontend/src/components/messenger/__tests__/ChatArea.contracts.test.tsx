import type { ComponentProps, ReactNode } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat } from "@/api/chat"
import type { ChatParticipant } from "@/api/generated"
import type { Message } from "@/components/messenger/types"
import i18n from "@/i18n/config"

interface RecordedChatWindowProps {
  isGroupChat?: boolean
  unreadDividerPending?: boolean
}

const mocks = vi.hoisted(() => ({
  chatWindowProps: [] as RecordedChatWindowProps[],
  navigate: vi.fn(),
  historyBack: vi.fn(),
  sendTyping: vi.fn(),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => false,
}))

vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    getTypingUsersForChat: () => [],
    sendTyping: mocks.sendTyping,
  }),
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useRouter: () => ({ history: { back: mocks.historyBack } }),
  useRouterState: ({
    select,
  }: {
    select: (state: { location: { state: { messengerOpenedFromList?: boolean } } }) => unknown
  }) => select({ location: { state: {} } }),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => (
    <img alt={alt ?? ""} src={srcRaw} />
  ),
}))

vi.mock("@/components/messenger", () => ({
  ChatWindow: (props: RecordedChatWindowProps) => {
    mocks.chatWindowProps.push({
      isGroupChat: props.isGroupChat,
      unreadDividerPending: props.unreadDividerPending,
    })
    return <div role="log" aria-label="Chat messages" />
  },
  MessageInput: () => null,
  TypingIndicator: () => null,
}))

import { ChatArea } from "@/components/messenger/ChatArea"

type ChatAreaProps = ComponentProps<typeof ChatArea>

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
)

const createParticipant = (id: string, fullName: string): ChatParticipant => ({
  id,
  full_name: fullName,
  avatar_url: "",
  email: "",
  is_active: true,
})

const createChat = (overrides: Partial<Chat> = {}): Chat => ({
  id: "chat-1",
  participants: [createParticipant("user-me", "Me"), createParticipant("user-peer", "Alice")],
  unread_count: 0,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  ...overrides,
})

const sampleMessages: Message[] = [
  {
    id: "msg-1",
    senderId: "user-peer",
    senderName: "Alice",
    senderAvatar: "",
    text: "Hello from Alice",
    timestamp: "12:00",
    isMe: false,
  },
]

const createBaseProps = (overrides: Partial<ChatAreaProps> = {}): ChatAreaProps => {
  const activeChat = overrides.activeChat === undefined ? createChat() : overrides.activeChat
  return {
    isMobile: false,
    selectedChatId: activeChat ? activeChat.id : null,
    activeChat,
    messages: sampleMessages,
    showSearchInChat: false,
    setShowSearchInChat: vi.fn(),
    searchQuery: "",
    setSearchQuery: vi.fn(),
    showChatMenu: false,
    setShowChatMenu: vi.fn(),
    handleSendMessage: vi.fn(),
    handleViewProfile: vi.fn(),
    handleClearChat: vi.fn(),
    handleDeleteChat: vi.fn(),
    getOtherParticipant: (chat) => chat.participants.find((member) => member.id !== "user-me"),
    presenceMap: {},
    ...overrides,
  }
}

beforeEach(() => {
  mocks.chatWindowProps.length = 0
  mocks.navigate.mockReset()
  mocks.historyBack.mockReset()
  mocks.sendTyping.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ChatArea behavioral contracts", () => {
  it("forwards group-chat identity and default unread-divider pending state to ChatWindow", () => {
    const chat = createChat()
    const { rerender } = render(
      <ChatArea {...createBaseProps({ activeChat: chat, activeChatDisplay: undefined })} />,
      { wrapper }
    )

    expect(mocks.chatWindowProps.at(-1)).toEqual({
      isGroupChat: false,
      unreadDividerPending: false,
    })

    rerender(
      <ChatArea
        {...createBaseProps({
          activeChat: chat,
          activeChatDisplay: {
            isGroup: true,
            name: "Study group",
            avatar: "",
            memberCount: 4,
          },
        })}
      />
    )

    expect(screen.getByRole("heading", { name: "Study group", level: 2 })).toBeInTheDocument()
    expect(mocks.chatWindowProps.at(-1)).toEqual({
      isGroupChat: true,
      unreadDividerPending: false,
    })
  })

  it("attaches menu dismissal listeners when the menu opens and removes them when closed or unmounted", () => {
    const firstClose = vi.fn()
    const secondClose = vi.fn()
    const chat = createChat()
    const { rerender, unmount } = render(
      <ChatArea
        {...createBaseProps({
          activeChat: chat,
          showChatMenu: false,
          setShowChatMenu: firstClose,
        })}
      />,
      { wrapper }
    )

    fireEvent.keyDown(document, { key: "Escape" })
    expect(firstClose).not.toHaveBeenCalled()

    rerender(
      <ChatArea
        {...createBaseProps({
          activeChat: chat,
          showChatMenu: true,
          setShowChatMenu: firstClose,
        })}
      />
    )
    fireEvent.keyDown(document, { key: "Escape" })
    expect(firstClose).toHaveBeenCalledTimes(1)
    expect(firstClose).toHaveBeenCalledWith(false)
    expect(screen.getByRole("button", { name: "Chat actions" })).toHaveFocus()

    firstClose.mockClear()
    rerender(
      <ChatArea
        {...createBaseProps({
          activeChat: chat,
          showChatMenu: true,
          setShowChatMenu: secondClose,
        })}
      />
    )
    fireEvent.keyDown(document, { key: "Escape" })
    expect(secondClose).toHaveBeenCalledTimes(1)
    expect(secondClose).toHaveBeenCalledWith(false)
    expect(firstClose).not.toHaveBeenCalled()

    firstClose.mockClear()
    secondClose.mockClear()
    rerender(
      <ChatArea
        {...createBaseProps({
          activeChat: chat,
          showChatMenu: false,
          setShowChatMenu: secondClose,
        })}
      />
    )
    fireEvent.keyDown(document, { key: "Escape" })
    fireEvent.mouseDown(document.body)
    expect(firstClose).not.toHaveBeenCalled()
    expect(secondClose).not.toHaveBeenCalled()

    rerender(
      <ChatArea
        {...createBaseProps({
          activeChat: chat,
          showChatMenu: true,
          setShowChatMenu: secondClose,
        })}
      />
    )
    unmount()
    fireEvent.keyDown(document, { key: "Escape" })
    fireEvent.mouseDown(document.body)
    expect(secondClose).not.toHaveBeenCalled()
  })

  it("ignores inherited prototype presence entries and only displays online status for own presence keys", () => {
    const chat = createChat()
    const inheritedPresenceMap: ChatAreaProps["presenceMap"] = Object.create({
      "user-peer": { active: true, last_seen_at: null },
    })

    const { rerender } = render(
      <ChatArea {...createBaseProps({ activeChat: chat, presenceMap: inheritedPresenceMap })} />,
      { wrapper }
    )

    expect(screen.queryByText(i18n.t("messenger:online"))).not.toBeInTheDocument()
    expect(screen.getByText(i18n.t("messenger:offline"))).toBeInTheDocument()

    rerender(
      <ChatArea
        {...createBaseProps({
          activeChat: chat,
          presenceMap: { "user-peer": { active: true, last_seen_at: null } },
        })}
      />
    )

    expect(screen.getByText(i18n.t("messenger:online"))).toBeInTheDocument()
  })
})
