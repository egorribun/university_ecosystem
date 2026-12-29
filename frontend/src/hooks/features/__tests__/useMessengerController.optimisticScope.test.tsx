// Behavioral tests for scoping optimistic sends to the chat where they started.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message } from "@/api/chat"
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
  createObjectURL: vi.fn<(obj: Blob | MediaSource) => string>(),
  revokeObjectURL: vi.fn<(url: string) => void>(),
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
  mocks.paramsRef.current = {}
  mocks.authUserRef.current = {
    id: "user-1",
    email: "user1@example.com",
    full_name: "User One",
    avatar_url: "/avatar.png",
    is_active: true,
    role: "student",
  }
  mocks.createObjectURL.mockReset().mockReturnValue("blob:photo-1")
  mocks.revokeObjectURL.mockReset()
  Object.defineProperty(URL, "createObjectURL", {
    value: mocks.createObjectURL,
    writable: true,
    configurable: true,
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    value: mocks.revokeObjectURL,
    writable: true,
    configurable: true,
  })
  mocks.chatApi.getChats.mockResolvedValue({
    items: [makeChat("chat-1"), makeChat("chat-2")],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.getChat.mockImplementation((chatId: string) => Promise.resolve(makeChat(chatId)))
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [],
    has_more: false,
    next_cursor: null,
  })
  mocks.chatApi.markRead.mockResolvedValue({ status: "ok" })
})

afterEach(async () => {
  cleanup()
  restoreCurrentBrowserSession()
  await Promise.resolve()
})

describe("useMessengerController — optimistic message chat scoping", () => {
  it("keeps an optimistic text and image message scoped to its origin chat across switches", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getMessages.mockImplementation((chatId: string) =>
      Promise.resolve({
        items:
          chatId === "chat-2"
            ? [
                makeMessage("msg-chat-2", {
                  chat_id: "chat-2",
                  content: "Existing message in chat two",
                }),
              ]
            : [],
        has_more: false,
        next_cursor: null,
      })
    )

    let resolveSend!: (message: Message) => void
    mocks.chatApi.sendMessage.mockImplementationOnce(
      () =>
        new Promise<Message>((resolve) => {
          resolveSend = resolve
        })
    )

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
    await waitFor(() => expect(result.current.messagesLoading).toBe(false))

    const attachment = new File(["img"], "photo.png", { type: "image/png" })
    let sendPromise!: Promise<boolean | string>
    act(() => {
      sendPromise = result.current.handleSendMessage("Pending photo", [attachment])
    })

    await waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    await waitFor(() => {
      const pending = result.current.messages.find((item) => item.text === "Pending photo")
      expect(pending).toBeDefined()
      expect(pending?.isPending).toBe(true)
      expect(pending?.attachments).toEqual([
        expect.objectContaining({
          url: "blob:photo-1",
          type: "image",
          name: "photo.png",
        }),
      ])
    })

    // Switch to another chat while the send is still in flight.
    mocks.paramsRef.current = { chatId: "chat-2" }
    rerender()
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-2"))
    await waitFor(() =>
      expect(result.current.messages.some((item) => item.id === "msg-chat-2")).toBe(true)
    )

    expect(result.current.messages.some((item) => item.text === "Pending photo")).toBe(false)
    expect(
      result.current.messages
        .flatMap((item) => item.attachments ?? [])
        .some((item) => item.url === "blob:photo-1")
    ).toBe(false)

    // Switch back to the origin chat before settlement: the optimistic row stays visible.
    mocks.paramsRef.current = { chatId: "chat-1" }
    rerender()
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    const stillPending = result.current.messages.find((item) => item.text === "Pending photo")
    expect(stillPending).toBeDefined()
    expect(stillPending?.isPending).toBe(true)
    expect(stillPending?.attachments).toEqual([
      expect.objectContaining({
        url: "blob:photo-1",
        type: "image",
        name: "photo.png",
      }),
    ])

    // Resolve the send and confirm replacement with zero duplicates and blob cleanup.
    await act(async () => {
      resolveSend(
        makeMessage("server-photo", {
          chat_id: "chat-1",
          content: "Pending photo",
          attachments: [
            {
              id: "att-photo-1",
              url: "https://cdn.example.com/photo.png",
              file_type: "image",
              filename: "photo.png",
              size: 3,
            },
          ],
        })
      )
      await sendPromise
    })

    await waitFor(() => {
      const matching = result.current.messages.filter((item) => item.text === "Pending photo")
      expect(matching).toHaveLength(1)
      expect(matching[0]?.id).toBe("server-photo")
      expect(matching[0]?.isPending).toBeUndefined()
      expect(matching[0]?.attachments).toEqual([
        expect.objectContaining({
          id: "att-photo-1",
          url: "https://cdn.example.com/photo.png",
        }),
      ])
    })
    expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:photo-1")
  })

  it("hides an optimistic message after navigating back to the chat list view", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }

    let resolveSend!: (message: Message) => void
    mocks.chatApi.sendMessage.mockImplementationOnce(
      () =>
        new Promise<Message>((resolve) => {
          resolveSend = resolve
        })
    )

    const { HookWrapper } = createHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })

    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
    await waitFor(() => expect(result.current.messagesLoading).toBe(false))

    let sendPromise!: Promise<boolean | string>
    act(() => {
      sendPromise = result.current.handleSendMessage("Pending note", [])
    })

    await waitFor(() => expect(resolveSend).toBeTypeOf("function"))
    await waitFor(() =>
      expect(result.current.messages.some((item) => item.text === "Pending note")).toBe(true)
    )

    mocks.paramsRef.current = {}
    rerender()
    await waitFor(() => expect(result.current.selectedChatId).toBeNull())

    expect(result.current.messages.some((item) => item.text === "Pending note")).toBe(false)

    await act(async () => {
      resolveSend(
        makeMessage("server-note", {
          chat_id: "chat-1",
          content: "Pending note",
        })
      )
      await sendPromise
    })
  })
})
