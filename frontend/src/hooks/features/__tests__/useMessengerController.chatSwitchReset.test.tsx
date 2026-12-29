// Behavioral tests for resetting transient chat UI controls immediately on chat switches.
import { act, cleanup, render, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { useLayoutEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import {
  createControllerHarness,
  makeControllerChat as makeChat,
  makeControllerMessage as makeMessage,
  restoreCurrentBrowserSession,
} from "./messengerControllerTestHelpers"

const mocks = vi.hoisted(() => ({
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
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
  paramsRef: { current: {} as { chatId?: string } },
  authUserRef: {
    current: {
      id: "user-1",
      email: "user1@example.com",
      full_name: "User One",
      avatar_url: "/avatar.png",
      is_active: true,
      role: "student",
    } as {
      id: string
      email: string
      full_name: string
      avatar_url: string
      is_active: boolean
      role: string
    } | null,
  },
  sendJoin: vi.fn(),
  sendLeave: vi.fn(),
  apiClient: { get: vi.fn() },
}))

vi.mock("@/api/chat", () => ({
  chatApi: mocks.chatApi,
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => mocks.paramsRef.current,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.authUserRef.current }),
}))

vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    presenceMap: {},
    isConnected: true,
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

type UiSnapshot = {
  chatId: string | undefined
  showSearchInChat: boolean
  searchQuery: string
  showChatMenu: boolean
  showGroupInfo: boolean
  forwardSourceMessageId: string | null
}

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })

const createHarness = (queryClient = createQueryClient()) => createControllerHarness(queryClient)

beforeEach(async () => {
  vi.clearAllMocks()
  window.localStorage.clear()
  acceptBrowserSessionGeneration()
  await Promise.resolve()
  mocks.paramsRef.current = { chatId: "chat-1" }
  mocks.authUserRef.current = {
    id: "user-1",
    email: "user1@example.com",
    full_name: "User One",
    avatar_url: "/avatar.png",
    is_active: true,
    role: "student",
  }
  const groupOne = makeChat("chat-1", { chat_type: "group", name: "Group One" })
  const groupTwo = makeChat("chat-2", { chat_type: "group", name: "Group Two" })
  const targetChat = makeChat("chat-3")
  mocks.chatApi.getChats.mockResolvedValue({
    items: [groupOne, groupTwo, targetChat],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockImplementation((chatId: string) =>
    Promise.resolve(
      chatId === "chat-1" ? groupOne : chatId === "chat-2" ? groupTwo : makeChat(chatId)
    )
  )
  mocks.chatApi.getMessages.mockImplementation((chatId: string) =>
    Promise.resolve({
      items: [
        makeMessage(chatId === "chat-1" ? "m-1" : "m-2", {
          chat_id: chatId,
          content: chatId === "chat-1" ? "First group message" : "Second group message",
        }),
      ],
      has_more: false,
      next_cursor: null,
    })
  )
  mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  restoreCurrentBrowserSession()
  await Promise.resolve()
})

describe("useMessengerController — chat switch UI reset", () => {
  it("resets search, menu, group info, and forward state on the very first render of another chat and does not revive them on return", async () => {
    const snapshots: UiSnapshot[] = []
    let latestController: ReturnType<typeof useMessengerController> | null = null

    function SwitchResetHarness() {
      const controller = useMessengerController()
      useLayoutEffect(() => {
        latestController = controller
        snapshots.push({
          chatId: mocks.paramsRef.current.chatId,
          showSearchInChat: controller.showSearchInChat,
          searchQuery: controller.searchQuery,
          showChatMenu: controller.showChatMenu,
          showGroupInfo: controller.showGroupInfo,
          forwardSourceMessageId: controller.forwardSourceMessageId,
        })
      })
      return null
    }

    const { HookWrapper } = createHarness()
    const { rerender } = render(
      <HookWrapper>
        <SwitchResetHarness />
      </HookWrapper>
    )

    await waitFor(() => expect(latestController?.messages[0]?.id).toBe("m-1"))

    act(() => {
      latestController!.setShowSearchInChat(true)
      latestController!.setSearchQuery("needle")
      latestController!.setShowChatMenu(true)
      latestController!.setShowGroupInfo(true)
      latestController!.handleStartForward("m-1")
    })

    expect(latestController!.showSearchInChat).toBe(true)
    expect(latestController!.searchQuery).toBe("needle")
    expect(latestController!.showChatMenu).toBe(true)
    expect(latestController!.showGroupInfo).toBe(true)
    expect(latestController!.forwardSourceMessageId).toBe("m-1")

    // Switch to another chat: the very first render for chat-2 must already be clean.
    snapshots.length = 0
    mocks.paramsRef.current = { chatId: "chat-2" }
    await act(async () => {
      rerender(
        <HookWrapper>
          <SwitchResetHarness />
        </HookWrapper>
      )
    })

    expect(snapshots[0]).toEqual({
      chatId: "chat-2",
      showSearchInChat: false,
      searchQuery: "",
      showChatMenu: false,
      showGroupInfo: false,
      forwardSourceMessageId: null,
    })

    act(() => {
      latestController!.handleForwardToChat("chat-3")
    })
    expect(mocks.chatApi.forwardMessages).not.toHaveBeenCalled()

    // Switch back to chat-1 (simulating browser Back): none of the old state may revive.
    mocks.paramsRef.current = { chatId: "chat-1" }
    await act(async () => {
      rerender(
        <HookWrapper>
          <SwitchResetHarness />
        </HookWrapper>
      )
    })

    expect(latestController!.showSearchInChat).toBe(false)
    expect(latestController!.searchQuery).toBe("")
    expect(latestController!.showChatMenu).toBe(false)
    expect(latestController!.showGroupInfo).toBe(false)
    expect(latestController!.forwardSourceMessageId).toBeNull()

    act(() => {
      latestController!.handleForwardToChat("chat-3")
    })
    expect(mocks.chatApi.forwardMessages).not.toHaveBeenCalled()
  })

  it("preserves fresh search state set during layout right after switching chats", async () => {
    let openFreshSearchInLayout = false
    let latestController: ReturnType<typeof useMessengerController> | null = null

    function FreshSearchHarness({ scopeKey }: { scopeKey: string }) {
      const controller = useMessengerController()
      useLayoutEffect(() => {
        latestController = controller
      })
      useLayoutEffect(() => {
        if (openFreshSearchInLayout) {
          openFreshSearchInLayout = false
          controller.setShowSearchInChat(true)
          controller.setSearchQuery("fresh")
        }
      }, [scopeKey, controller])
      return null
    }

    const { HookWrapper } = createHarness()
    const { rerender } = render(
      <HookWrapper>
        <FreshSearchHarness scopeKey="chat-1" />
      </HookWrapper>
    )

    await waitFor(() => expect(latestController?.messages[0]?.id).toBe("m-1"))

    act(() => {
      latestController!.setShowSearchInChat(true)
      latestController!.setSearchQuery("needle")
    })
    expect(latestController!.showSearchInChat).toBe(true)
    expect(latestController!.searchQuery).toBe("needle")

    mocks.paramsRef.current = { chatId: "chat-2" }
    openFreshSearchInLayout = true
    await act(async () => {
      rerender(
        <HookWrapper>
          <FreshSearchHarness scopeKey="chat-2" />
        </HookWrapper>
      )
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(latestController!.showSearchInChat).toBe(true)
    expect(latestController!.searchQuery).toBe("fresh")
  })

  it("closes an open confirmation dialog when switching chats or navigating back to the list", async () => {
    const snapshots: { chatId: string | null; hasConfirmDialog: boolean }[] = []
    let latestController: ReturnType<typeof useMessengerController> | null = null

    function ConfirmDialogResetHarness() {
      const controller = useMessengerController()
      useLayoutEffect(() => {
        latestController = controller
        snapshots.push({
          chatId: controller.selectedChatId,
          hasConfirmDialog: controller.confirmDialog !== null,
        })
      })
      return null
    }

    const { HookWrapper } = createHarness()
    const { rerender } = render(
      <HookWrapper>
        <ConfirmDialogResetHarness />
      </HookWrapper>
    )

    await waitFor(() => expect(latestController?.messages[0]?.id).toBe("m-1"))

    act(() => {
      latestController!.handleClearChat()
    })
    expect(latestController!.confirmDialog).not.toBeNull()

    snapshots.length = 0
    mocks.paramsRef.current = { chatId: "chat-2" }
    await act(async () => {
      rerender(
        <HookWrapper>
          <ConfirmDialogResetHarness />
        </HookWrapper>
      )
    })
    expect(snapshots[0]).toEqual({ chatId: "chat-2", hasConfirmDialog: false })

    mocks.paramsRef.current = { chatId: "chat-1" }
    await act(async () => {
      rerender(
        <HookWrapper>
          <ConfirmDialogResetHarness />
        </HookWrapper>
      )
    })
    expect(latestController!.confirmDialog).toBeNull()

    act(() => {
      latestController!.handleDeleteChat()
    })
    expect(latestController!.confirmDialog).not.toBeNull()

    mocks.paramsRef.current = {}
    await act(async () => {
      rerender(
        <HookWrapper>
          <ConfirmDialogResetHarness />
        </HookWrapper>
      )
    })
    expect(latestController!.confirmDialog).toBeNull()
  })
})
