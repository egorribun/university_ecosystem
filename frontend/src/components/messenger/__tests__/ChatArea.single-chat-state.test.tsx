import type { ComponentProps } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios"
import { createInstance } from "i18next"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat, Message, MessagesListResponse } from "@/api/chat"
import type { ChatParticipant } from "@/api/generated"
import enCommon from "@/i18n/locales/en/common.json"
import enMessenger from "@/i18n/locales/en/messenger.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import ruMessenger from "@/i18n/locales/ru/messenger.json"

interface HoistedMocks {
  chatId: string | undefined
  openedFromList: boolean
  navigate: ReturnType<typeof vi.fn>
  historyBack: ReturnType<typeof vi.fn>
  chatApi: {
    getChats: ReturnType<typeof vi.fn>
    getChat: ReturnType<typeof vi.fn>
    getMessages: ReturnType<typeof vi.fn>
    markRead: ReturnType<typeof vi.fn>
  }
  messenger: {
    getTypingUsersForChat: () => never[]
    sendTyping: ReturnType<typeof vi.fn>
    presenceMap: Record<string, never>
    isConnected: boolean
    sendJoin: ReturnType<typeof vi.fn>
    sendLeave: ReturnType<typeof vi.fn>
  }
  user: { id: string; full_name: string; role: string }
}

const mocks = vi.hoisted((): HoistedMocks => ({
  chatId: "chat-1",
  openedFromList: false,
  navigate: vi.fn(),
  historyBack: vi.fn(),
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
    getMessages: vi.fn(),
    markRead: vi.fn(),
  },
  messenger: {
    getTypingUsersForChat: () => [],
    sendTyping: vi.fn(),
    presenceMap: {},
    isConnected: true,
    sendJoin: vi.fn(),
    sendLeave: vi.fn(),
  },
  user: { id: "current-user", full_name: "Current User", role: "student" },
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => false,
}))

vi.mock("@/api/chat", () => ({ chatApi: mocks.chatApi }))
vi.mock("@/api/client", () => ({ default: { get: vi.fn() } }))
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: mocks.user }) }))
vi.mock("@/contexts/MessengerContext", () => ({ useMessenger: () => mocks.messenger }))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => ({ chatId: mocks.chatId }),
  useRouter: () => ({ history: { back: mocks.historyBack } }),
  useRouterState: ({
    select,
  }: {
    select: (state: { location: { state: { messengerOpenedFromList?: boolean } } }) => unknown
  }) => select({ location: { state: { messengerOpenedFromList: mocks.openedFromList } } }),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => (
    <img alt={alt ?? ""} src={srcRaw} />
  ),
}))

vi.mock("@/components/messenger", () => ({
  ChatWindow: () => <div role="log" aria-label="Chat messages" />,
  MessageInput: () => null,
  TypingIndicator: () => null,
}))

import { ChatArea } from "@/components/messenger/ChatArea"
import { useMessengerController } from "@/hooks/features/useMessengerController"

type ChatAreaProps = ComponentProps<typeof ChatArea>

const currentUserParticipant: ChatParticipant = {
  id: "current-user",
  full_name: "Current User",
  avatar_url: null,
  email: "",
  is_active: true,
}

const aliceParticipant: ChatParticipant = {
  id: "user-alice",
  full_name: "Alice",
  avatar_url: null,
  email: "",
  is_active: true,
}

const directChat: Chat = {
  id: "chat-1",
  chat_type: "dm",
  participants: [currentUserParticipant, aliceParticipant],
  unread_count: 0,
  created_at: "2026-11-09T10:00:00Z",
  updated_at: "2026-11-09T10:00:00Z",
}

const cachedMessage: Message = {
  id: "secret-1",
  chat_id: "chat-1",
  sender_id: "user-alice",
  content: "history from a deleted chat",
  created_at: "2026-11-09T10:00:00Z",
  read_status: true,
  attachments: [],
}

const cachedPage: MessagesListResponse = {
  items: [cachedMessage],
  has_more: false,
  next_cursor: null,
}

function httpError(status: number): AxiosError {
  const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders() }
  const response: AxiosResponse = {
    data: null,
    status,
    statusText: "",
    headers: {},
    config,
  }
  return new AxiosError("request failed", "ERR_BAD_REQUEST", config, undefined, response)
}

function createBaseProps(overrides: Partial<ChatAreaProps> = {}): ChatAreaProps {
  return {
    isMobile: false,
    selectedChatId: null,
    activeChat: null,
    messages: [],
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
    getOtherParticipant: (chat) => chat.participants.find((member) => member.id !== "current-user"),
    presenceMap: {},
    ...overrides,
  }
}

async function createTestI18n(language: "en" | "ru" = "en") {
  const instance = createInstance()
  await instance.init({
    lng: language,
    resources: {
      en: { messenger: enMessenger, common: enCommon },
      ru: { messenger: ruMessenger, common: ruCommon },
    },
    interpolation: { escapeValue: false },
  })
  return instance
}

function ConnectedChatArea({ isMobile = false }: { isMobile?: boolean }) {
  const controller = useMessengerController()
  return (
    <ChatArea
      isMobile={isMobile}
      selectedChatId={controller.selectedChatId}
      activeChat={controller.activeChat}
      activeChatDisplay={controller.activeChatDisplay}
      singleChatStatus={controller.singleChatStatus}
      onRetrySingleChat={() => {
        void controller.refetchSingleChat()
      }}
      messages={controller.messages}
      showSearchInChat={controller.showSearchInChat}
      setShowSearchInChat={controller.setShowSearchInChat}
      searchQuery={controller.searchQuery}
      setSearchQuery={controller.setSearchQuery}
      showChatMenu={controller.showChatMenu}
      setShowChatMenu={controller.setShowChatMenu}
      handleSendMessage={controller.handleSendMessage}
      handleViewProfile={controller.handleViewProfile}
      handleClearChat={controller.handleClearChat}
      handleDeleteChat={controller.handleDeleteChat}
      getOtherParticipant={controller.getOtherParticipant}
      presenceMap={controller.presenceMap}
    />
  )
}

let queryClient: QueryClient | undefined

beforeEach(() => {
  vi.resetAllMocks()
  mocks.chatId = "chat-1"
  mocks.openedFromList = false
  mocks.chatApi.getChats.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
  mocks.chatApi.getMessages.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
  mocks.chatApi.markRead.mockResolvedValue({ success: true })
})

afterEach(() => {
  queryClient?.clear()
  queryClient = undefined
})

const nonReadyStates: ("loading" | "error" | "unavailable")[] = ["loading", "error", "unavailable"]

const localizedCases: ["loading" | "error" | "unavailable", "status" | "alert", string][] = [
  ["loading", "status", "Загрузка чата…"],
  ["error", "alert", "Не удалось загрузить чат"],
  ["unavailable", "status", "Чат недоступен"],
]

describe("ChatArea single-chat states", () => {
  it("renders a retryable alert when a single chat fails to load", async () => {
    const user = userEvent.setup()
    const i18n = await createTestI18n("en")
    const onRetrySingleChat = vi.fn()

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ChatArea
          {...createBaseProps({
            selectedChatId: "chat-500",
            activeChat: null,
            singleChatStatus: "error",
            onRetrySingleChat,
          })}
        />
      </I18nextProvider>
    )

    const alert = screen.getByRole("alert")
    expect(alert).toHaveTextContent("Couldn't load conversation")
    expect(alert).toHaveTextContent("Check your connection and try again.")
    const retryButton = within(alert).getByRole("button", { name: "Try again" })
    expect(retryButton).toHaveClass("min-h-[44px]")
    await user.click(retryButton)
    expect(onRetrySingleChat).toHaveBeenCalledTimes(1)

    rerender(
      <I18nextProvider i18n={i18n}>
        <ChatArea
          {...createBaseProps({
            selectedChatId: "chat-500",
            activeChat: null,
            singleChatStatus: "error",
          })}
        />
      </I18nextProvider>
    )

    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load conversation")
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
  })

  it("renders an unavailable status without a retry action", async () => {
    const i18n = await createTestI18n("en")
    render(
      <I18nextProvider i18n={i18n}>
        <ChatArea
          {...createBaseProps({
            selectedChatId: "chat-404",
            activeChat: null,
            singleChatStatus: "unavailable",
          })}
        />
      </I18nextProvider>
    )

    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("Conversation unavailable")
    expect(status).toHaveTextContent(
      "This conversation may have been deleted or you no longer have access."
    )
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
  })

  it("renders a busy loading status while a single chat loads", async () => {
    const i18n = await createTestI18n("en")
    render(
      <I18nextProvider i18n={i18n}>
        <ChatArea
          {...createBaseProps({
            selectedChatId: "chat-loading",
            activeChat: null,
            singleChatStatus: "loading",
          })}
        />
      </I18nextProvider>
    )

    const status = screen.getByRole("status")
    expect(status).toHaveAttribute("aria-busy", "true")
    expect(status).toHaveTextContent("Loading conversation…")
  })

  it.each(localizedCases)(
    "renders Russian copy for %s",
    async (singleChatStatus, role, expectedText) => {
      const i18n = await createTestI18n("ru")
      render(
        <I18nextProvider i18n={i18n}>
          <ChatArea
            {...createBaseProps({
              selectedChatId: "chat-ru",
              activeChat: null,
              singleChatStatus,
            })}
          />
        </I18nextProvider>
      )

      expect(screen.getByRole(role)).toHaveTextContent(expectedText)
    }
  )

  it.each(nonReadyStates)(
    "shows a mobile back button for %s and omits it on desktop",
    async (singleChatStatus) => {
      const user = userEvent.setup()
      const i18n = await createTestI18n("en")
      const { rerender } = render(
        <I18nextProvider i18n={i18n}>
          <ChatArea
            {...createBaseProps({
              isMobile: true,
              selectedChatId: "chat-mobile",
              activeChat: null,
              singleChatStatus,
            })}
          />
        </I18nextProvider>
      )

      const backButton = screen.getByRole("button", { name: "Back to conversations" })
      expect(backButton).toHaveClass("min-h-[44px]", "min-w-[44px]")
      await user.click(backButton)
      expect(mocks.navigate).toHaveBeenCalledTimes(1)
      expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger", replace: true })

      rerender(
        <I18nextProvider i18n={i18n}>
          <ChatArea
            {...createBaseProps({
              isMobile: false,
              selectedChatId: "chat-mobile",
              activeChat: null,
              singleChatStatus,
            })}
          />
        </I18nextProvider>
      )

      expect(
        screen.queryByRole("button", { name: "Back to conversations" })
      ).not.toBeInTheDocument()
    }
  )

  it("keeps the empty prompt without a back button when no chat is selected on mobile", async () => {
    const i18n = await createTestI18n("en")
    render(
      <I18nextProvider i18n={i18n}>
        <ChatArea
          {...createBaseProps({
            isMobile: true,
            selectedChatId: null,
            activeChat: null,
          })}
        />
      </I18nextProvider>
    )

    expect(screen.getByText("Select a chat to start messaging")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Back to conversations" })).not.toBeInTheDocument()
  })

  it("keeps the empty prompt when a selected chat has no single-chat status", async () => {
    const i18n = await createTestI18n("en")
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ChatArea
          {...createBaseProps({
            selectedChatId: "chat-orphan",
            activeChat: null,
          })}
        />
      </I18nextProvider>
    )

    expect(screen.getByText("Select a chat to start messaging")).toBeInTheDocument()

    rerender(
      <I18nextProvider i18n={i18n}>
        <ChatArea
          {...createBaseProps({
            selectedChatId: "chat-orphan",
            activeChat: null,
            singleChatStatus: null,
          })}
        />
      </I18nextProvider>
    )

    expect(screen.getByText("Select a chat to start messaging")).toBeInTheDocument()
  })

  it("retries a failed direct chat fetch and renders the chat heading once it resolves", async () => {
    const user = userEvent.setup()
    const i18n = await createTestI18n("en")
    queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    })
    mocks.chatApi.getChat.mockRejectedValueOnce(httpError(500)).mockResolvedValueOnce(directChat)
    mocks.chatApi.markRead.mockRejectedValueOnce(httpError(500))

    render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <ConnectedChatArea />
        </I18nextProvider>
      </QueryClientProvider>
    )

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Couldn't load conversation")
    expect(mocks.chatApi.getChat).toHaveBeenCalledTimes(1)

    await user.click(within(alert).getByRole("button", { name: "Try again" }))
    expect(await screen.findByRole("heading", { level: 2, name: "Alice" })).toBeInTheDocument()
    expect(mocks.chatApi.getChat).toHaveBeenCalledTimes(2)
  })

  it("shows unavailable and wipes restored messages on HTTP 404 without retrying", async () => {
    const i18n = await createTestI18n("en")
    queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    })
    queryClient.setQueryData(["messages", "chat-1"], cachedPage, {
      updatedAt: Date.now() - 60 * 60_000,
    })
    mocks.chatApi.getChat.mockRejectedValue(httpError(404))
    mocks.chatApi.getMessages.mockRejectedValue(httpError(404))
    mocks.chatApi.markRead.mockRejectedValue(httpError(404))

    render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <ConnectedChatArea />
        </I18nextProvider>
      </QueryClientProvider>
    )

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Conversation unavailable")
    )
    expect(mocks.chatApi.getChat).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryData(["messages", "chat-1"])).toEqual({
      items: [],
      has_more: false,
      next_cursor: null,
    })
  })
})
