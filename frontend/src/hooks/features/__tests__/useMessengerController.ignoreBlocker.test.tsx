import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient } from "@tanstack/react-query"
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useNavigate,
} from "@tanstack/react-router"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import type { PresenceStatus } from "@/api/chat"
import type { User } from "@/types/User"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"
import { createSyncI18n } from "@/tests/helpers/lazyI18n"
import {
  createControllerHarness,
  makeControllerChat,
  restoreCurrentBrowserSession,
} from "./messengerControllerTestHelpers"

type FocusTrapModule = typeof import("focus-trap")
type RouterModule = typeof import("@tanstack/react-router")

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<FocusTrapModule>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { ...options?.tabbableOptions, displayCheck: "none" },
      }),
  }
})

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const mocks = vi.hoisted(() => {
  const authUserRef: {
    current: {
      id: string
      email: string
      full_name: string
      avatar_url: string | null
      is_active: boolean
      role: "student"
    } | null
  } = {
    current: {
      id: "user-1",
      email: "user1@example.com",
      full_name: "User One",
      avatar_url: "/avatar.png",
      is_active: true,
      role: "student",
    },
  }
  const paramsRef: { current: { chatId?: string } } = { current: {} }
  const presenceMapRef: { current: Record<string, PresenceStatus> } = { current: {} }

  return {
    useRealRouter: false,
    chatApi: {
      getChats: vi.fn(),
      getChat: vi.fn(),
      getCurrentChat: vi.fn(),
      getMessages: vi.fn(),
      sendMessage: vi.fn(),
      markRead: vi.fn(),
      createChat: vi.fn(),
      createGroup: vi.fn(),
      renameChat: vi.fn(),
      addParticipant: vi.fn(),
      removeParticipant: vi.fn(),
      forwardMessages: vi.fn(),
      clearChat: vi.fn(),
      deleteChat: vi.fn(),
      editMessage: vi.fn(),
      deleteMessage: vi.fn(),
      addReaction: vi.fn(),
      removeReaction: vi.fn(),
    },
    navigate: vi.fn(),
    paramsRef,
    authUserRef,
    presenceMapRef,
    isConnectedRef: { current: true },
    sendJoin: vi.fn(),
    sendLeave: vi.fn(),
    apiClient: { get: vi.fn() },
  }
})

vi.mock("@/api/chat", () => ({
  chatApi: mocks.chatApi,
}))

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<RouterModule>()
  const navigateImpl = actual.useNavigate
  return {
    ...actual,
    useNavigate: () => (mocks.useRealRouter ? navigateImpl() : mocks.navigate),
    useParams: () => mocks.paramsRef.current,
  }
})

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.authUserRef.current }),
}))

vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    presenceMap: mocks.presenceMapRef.current,
    isConnected: mocks.isConnectedRef.current,
    sendTyping: vi.fn(),
    sendJoin: mocks.sendJoin,
    sendLeave: mocks.sendLeave,
    getTypingUsersForChat: () => [],
    unreadCount: 0,
  }),
}))

vi.mock("@/api/client", () => ({
  default: mocks.apiClient,
}))

import { useMessengerController } from "../useMessengerController"

const testUser: User = {
  id: "user-1",
  email: "user1@example.com",
  full_name: "User One",
  avatar_url: null,
  is_active: true,
  role: "student",
}

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000 },
      mutations: { retry: false },
    },
  })

describe("useMessengerController navigation calls ignore blocker", () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.useRealRouter = false
    window.localStorage.clear()
    acceptBrowserSessionGeneration()
    await Promise.resolve()

    mocks.paramsRef.current = {}
    mocks.authUserRef.current = {
      id: "user-1",
      email: "user1@example.com",
      full_name: "User One",
      avatar_url: "/avatar.png",
      is_active: true,
      role: "student",
    }
    mocks.presenceMapRef.current = {}
    mocks.isConnectedRef.current = true
    mocks.chatApi.getChats.mockResolvedValue({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(makeControllerChat("chat-1"))
    mocks.chatApi.getCurrentChat.mockResolvedValue(makeControllerChat("chat-1"))
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
    mocks.chatApi.createChat.mockResolvedValue(makeControllerChat("new-chat-id"))
    mocks.chatApi.createGroup.mockResolvedValue(
      makeControllerChat("new-group-id", { chat_type: "group", name: "Team" })
    )
    mocks.chatApi.removeParticipant.mockResolvedValue({ status: "ok" })
  })

  afterEach(async () => {
    cleanup()
    restoreCurrentBrowserSession()
    await Promise.resolve()
  })

  it("navigates with ignoreBlocker after handleCreateChat succeeds", async () => {
    const { HookWrapper } = createControllerHarness(createQueryClient(), { withEnglishI18n: true })
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    act(() => result.current.setIsNewChatModalOpen(true))
    await act(async () => {
      result.current.handleCreateChat("peer-id")
    })

    await waitFor(() => expect(mocks.chatApi.createChat).toHaveBeenCalledWith("peer-id"))
    await waitFor(() => {
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: "/messenger/$chatId",
        params: { chatId: "new-chat-id" },
        ignoreBlocker: true,
      })
    })
    await waitFor(() => expect(result.current.isNewChatModalOpen).toBe(false))
  })

  it("navigates with ignoreBlocker after handleCreateGroup succeeds", async () => {
    const { HookWrapper } = createControllerHarness(createQueryClient(), { withEnglishI18n: true })
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    act(() => result.current.setIsNewChatModalOpen(true))
    await act(async () => {
      result.current.handleCreateGroup("Team", ["a", "b"])
    })

    await waitFor(() => expect(mocks.chatApi.createGroup).toHaveBeenCalledWith("Team", ["a", "b"]))
    await waitFor(() => {
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: "/messenger/$chatId",
        params: { chatId: "new-group-id" },
        ignoreBlocker: true,
      })
    })
    await waitFor(() => expect(result.current.isNewChatModalOpen).toBe(false))
  })

  it("navigates with ignoreBlocker after handleRemoveMember removes the current user", async () => {
    const groupChat = makeControllerChat("group-1", {
      chat_type: "group",
      name: "Project Alpha",
      created_by: "user-1",
      participants: [
        {
          id: "user-1",
          email: "user1@example.com",
          full_name: "User One",
          avatar_url: null,
          is_active: true,
        },
        {
          id: "peer-a",
          email: "peera@example.com",
          full_name: "Peer A",
          avatar_url: null,
          is_active: true,
        },
        {
          id: "peer-b",
          email: "peerb@example.com",
          full_name: "Peer B",
          avatar_url: null,
          is_active: true,
        },
      ],
    })
    mocks.paramsRef.current = { chatId: "group-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [groupChat],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue(groupChat)

    const { HookWrapper } = createControllerHarness(createQueryClient(), { withEnglishI18n: true })
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))

    act(() => result.current.setShowGroupInfo(true))
    act(() => result.current.handleRemoveMember("user-1"))

    const confirmDialog = result.current.confirmDialog
    if (!confirmDialog) {
      throw new Error("Expected leave-group confirmation dialog to open")
    }
    await act(async () => {
      confirmDialog.onConfirm()
    })

    await waitFor(() => {
      expect(mocks.chatApi.removeParticipant).toHaveBeenCalledWith("group-1", "user-1")
    })
    await waitFor(() => {
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: "/messenger",
        ignoreBlocker: true,
      })
    })
    await waitFor(() => expect(result.current.showGroupInfo).toBe(false))
  })
})

const routeOnClose = vi.fn()

function MessengerScreen() {
  const { confirmation } = useDiscardConfirmation({
    open: true,
    dirty: true,
    onClose: routeOnClose,
  })
  const navigate = useNavigate()
  return (
    <div>
      <span>messenger page</span>
      <button
        type="button"
        onClick={() => {
          void navigate({ to: "/messenger/$chatId", params: { chatId: "chat-42" } })
        }}
      >
        open chat
      </button>
      <button
        type="button"
        onClick={() => {
          void navigate({
            to: "/messenger/$chatId",
            params: { chatId: "chat-42" },
            ignoreBlocker: true,
          })
        }}
      >
        open chat ignoring blocker
      </button>
      {confirmation}
    </div>
  )
}

function ChatScreen() {
  return <div>chat page</div>
}

function OtherScreen() {
  return <div>other page</div>
}

const rootRoute = createRootRoute({ component: Outlet })
const messengerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/messenger",
  component: MessengerScreen,
})
const chatRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/messenger/$chatId",
  component: ChatScreen,
})
const otherRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/other",
  component: OtherScreen,
})
const routeTree = rootRoute.addChildren([messengerRoute, chatRoute, otherRoute])

describe("real router discard blocker with ignoreBlocker", () => {
  let savedHref = ""
  let savedState: unknown = null
  let activeHistory: ReturnType<typeof createBrowserHistory> | null = null

  beforeEach(() => {
    routeOnClose.mockClear()
    mocks.useRealRouter = true
    savedHref = window.location.href
    savedState = window.history.state
    window.history.replaceState(null, "", "/messenger")
    useAuthStore.setState({ user: testUser })
  })

  afterEach(() => {
    try {
      cleanup()
      activeHistory?.destroy()
      activeHistory = null
    } finally {
      useAuthStore.setState({ user: null })
      window.history.replaceState(savedState, "", savedHref)
      mocks.useRealRouter = false
    }
  })

  it("blocks normal navigation and allows navigation with ignoreBlocker", async () => {
    const user = userEvent.setup()
    const i18n = createSyncI18n({ en: { common: enCommon } }, { ns: ["common"] })
    const history = createBrowserHistory()
    activeHistory = history
    const router = createRouter({ routeTree, history })

    render(
      <I18nextProvider i18n={i18n}>
        <RouterProvider router={router} />
      </I18nextProvider>
    )

    await screen.findByText("messenger page")
    expect(window.location.pathname).toBe("/messenger")
    expect(router.state.location.pathname).toBe("/messenger")

    await user.click(screen.getByRole("button", { name: "open chat" }))

    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toBeInTheDocument()
    expect(window.location.pathname).toBe("/messenger")
    expect(router.state.location.pathname).toBe("/messenger")
    expect(routeOnClose).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: enCommon.buttons.keepEditing }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(window.location.pathname).toBe("/messenger")
    expect(router.state.location.pathname).toBe("/messenger")

    await user.click(screen.getByRole("button", { name: "open chat ignoring blocker" }))

    await screen.findByText("chat page")
    expect(window.location.pathname).toBe("/messenger/chat-42")
    expect(router.state.location.pathname).toBe("/messenger/chat-42")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(routeOnClose).not.toHaveBeenCalled()
  })
})
