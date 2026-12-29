import { renderHook, waitFor, act } from "@testing-library/react"
import { QueryClient, QueryClientProvider, dehydrate } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import type { ReactNode } from "react"
import { createIDBPersister, persistOptions } from "@/app/queryClient"
import { invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { AxiosError } from "axios"
import type { ChatsListResponse, MessagesListResponse } from "@/api/chat"
import { requestReadOfSeenEntries, useReadingChatId, useUncountedChatId } from "@/hooks/chatReading"
import { announceRoomRevocation } from "@/hooks/roomRevocation"

/**
 * Session-14 Lane-C branch top-up for useMessengerController.
 *
 * Sibling to useMessengerController.test.tsx — drives the mutation HANDLERS +
 * group/forward/profile handlers + the visibility / room-lifecycle effects that
 * the existing test leaves uncovered. Same hoisted-mock scaffold; vitest
 * isolates each file so this can't break the existing one.
 */

// ---------- Hoisted mocks (vi.hoisted) ----------

const mocks = vi.hoisted(() => ({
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
  paramsRef: { current: {} as { chatId?: string } },
  isConnectedRef: { current: true },
  sendJoin: vi.fn(),
  sendLeave: vi.fn(),
  presenceMap: {} as Record<string, { active?: boolean }>,
  testUser: {
    id: "current-user-id",
    email: "test@example.com",
    full_name: "Test User",
    avatar_url: "/avatar.png",
    is_active: true,
    role: "student",
  },
  authUserRef: { current: null as Record<string, unknown> | null },
  apiClient: {
    get: vi.fn(),
  },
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
    presenceMap: mocks.presenceMap,
    isConnected: mocks.isConnectedRef.current,
    sendTyping: vi.fn(),
    sendJoin: mocks.sendJoin,
    sendLeave: mocks.sendLeave,
    getTypingUsersForChat: () => [],
    unreadCount: 0,
  }),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en" },
  }),
}))

vi.mock("@/api/client", () => ({
  default: mocks.apiClient,
}))

// ---------- Helpers ----------

const createTestQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })

const wrapper = ({ children }: { children: ReactNode }) => {
  const queryClient = createTestQueryClient()
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

const createQueryHarness = () => {
  const queryClient = createTestQueryClient()
  const HookWrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { queryClient, HookWrapper }
}

let useMessengerController: typeof import("../useMessengerController").useMessengerController

const seedChat = (chatId = "chat-1", extra: Record<string, unknown> = {}) => {
  mocks.paramsRef.current = { chatId }
  mocks.chatApi.getChats.mockResolvedValue({
    items: [
      {
        id: chatId,
        participants: [{ id: "current-user-id" }, { id: "peer", full_name: "Peer" }],
        unread_count: 0,
        ...extra,
      },
    ],
    has_more: false,
    next_cursor: null,
  })
}

const seedGroup = (chatId = "group-1") => {
  mocks.paramsRef.current = { chatId }
  mocks.chatApi.getChats.mockResolvedValue({
    items: [
      {
        id: chatId,
        chat_type: "group",
        name: "Project Alpha",
        created_by: "current-user-id",
        participants: [{ id: "current-user-id" }, { id: "peer-a" }, { id: "peer-b" }],
        unread_count: 0,
      },
    ],
    has_more: false,
    next_cursor: null,
  })
}

const seedRetryReplyTarget = () => {
  seedChat("chat-1")
  mocks.chatApi.getMessages.mockResolvedValue({
    items: [
      {
        id: "msg-target",
        chat_id: "chat-1",
        sender_id: "peer",
        content: "quote me",
        created_at: new Date().toISOString(),
        read_status: false,
        sender: { full_name: "Peer Name", avatar_url: "/peer.png" },
      },
      {
        id: "msg-target-2",
        chat_id: "chat-1",
        sender_id: "peer",
        content: "another quote",
        created_at: new Date(Date.now() - 60_000).toISOString(),
        read_status: false,
        sender: { full_name: "Peer Name", avatar_url: "/peer.png" },
      },
    ],
    has_more: false,
    next_cursor: null,
  })
}

// ---------- Setup ----------

beforeEach(async () => {
  ;({ useMessengerController } = await import("../useMessengerController"))
  vi.clearAllMocks()
  mocks.paramsRef.current = {}
  mocks.isConnectedRef.current = true
  mocks.presenceMap = {}
  mocks.sendJoin.mockReset()
  mocks.sendLeave.mockReset()
  mocks.authUserRef.current = mocks.testUser

  mocks.createObjectURL.mockClear().mockReturnValue("blob:mock-url")
  mocks.revokeObjectURL.mockClear()
  Object.defineProperty(URL, "createObjectURL", {
    value: mocks.createObjectURL,
    writable: true,
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    value: mocks.revokeObjectURL,
    writable: true,
  })

  mocks.chatApi.getChats.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
  // Real GET /chats/{id} returns a Chat object; null is reserved by
  // chatQueryOptions for HTTP 403/404 denials.
  mocks.chatApi.getChat.mockImplementation(async (chatId: string) => ({
    id: chatId,
    participants: [{ id: "current-user-id" }, { id: "peer-a" }],
    unread_count: 0,
  }))
  mocks.chatApi.getCurrentChat.mockResolvedValue({
    participants: [{ id: "current-user-id" }, { id: "peer-a" }],
  })
  mocks.chatApi.getMessages.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
  mocks.chatApi.sendMessage.mockResolvedValue({
    id: "server-msg-id",
    chat_id: "chat-1",
    sender_id: "current-user-id",
    content: "hello",
    created_at: new Date().toISOString(),
    read_status: false,
    attachments: [],
  })
  mocks.chatApi.markRead.mockResolvedValue({ success: true })
  mocks.chatApi.createChat.mockResolvedValue({
    id: "new-chat-id",
    participants: [],
    unread_count: 0,
  })
  mocks.chatApi.createGroup.mockResolvedValue({
    id: "new-group-id",
    chat_type: "group",
    participants: [],
    unread_count: 0,
  })
  mocks.chatApi.renameChat.mockResolvedValue({ status: "ok" })
  mocks.chatApi.addParticipant.mockResolvedValue({ status: "ok" })
  mocks.chatApi.removeParticipant.mockResolvedValue({ status: "ok" })
  mocks.chatApi.forwardMessages.mockResolvedValue([{ id: "fwd-1" }])
  mocks.chatApi.clearChat.mockResolvedValue({ status: "ok" })
  mocks.chatApi.deleteChat.mockResolvedValue({ status: "ok" })
  mocks.apiClient.get.mockResolvedValue({ data: mocks.testUser })
})

afterEach(() => {
  // Scoped restore — do NOT vi.restoreAllMocks() (wipes URL spies before
  // testing-library's auto-unmount flushes effect cleanups).
  mocks.revokeObjectURL.mockReset().mockImplementation(() => {})
  mocks.createObjectURL.mockReset().mockReturnValue("blob:mock-url")
})

// ---------- Tests ----------

describe("useMessengerController — branch top-up", () => {
  describe("active chat query and room lifecycle", () => {
    it("hydrates a direct-link chat when it is not present in the chat list", async () => {
      mocks.paramsRef.current = { chatId: "direct-chat" }
      mocks.chatApi.getChats.mockResolvedValue({ items: [], has_more: false, next_cursor: null })
      mocks.chatApi.getChat.mockResolvedValue({
        id: "direct-chat",
        participants: [{ id: "current-user-id" }, { id: "peer" }],
        unread_count: 0,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })

      await waitFor(() => expect(result.current.activeChat?.id).toBe("direct-chat"))
      expect(mocks.chatApi.getChat).toHaveBeenCalledWith("direct-chat", expect.any(AbortSignal))
    })

    it("prefers the listed chat over a concurrently resolving fallback", async () => {
      mocks.paramsRef.current = { chatId: "listed-chat" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "listed-chat",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            name: "listed result",
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getChat.mockResolvedValue({
        id: "listed-chat",
        participants: [{ id: "current-user-id" }, { id: "peer" }],
        name: "fallback result",
        unread_count: 0,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })

      await waitFor(() => expect(result.current.activeChat?.name).toBe("listed result"))
      expect(result.current.activeChat?.name).toBe("listed result")
    })

    it("joins the selected chat while connected and leaves each room exactly once", async () => {
      seedChat("chat-1")
      const { result, rerender, unmount } = renderHook(() => useMessengerController(), { wrapper })

      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await waitFor(() => expect(mocks.sendJoin).toHaveBeenCalledWith("chat-1"))
      expect(mocks.sendJoin).toHaveBeenCalledTimes(1)
      expect(mocks.sendLeave).not.toHaveBeenCalled()

      mocks.paramsRef.current = { chatId: "chat-2" }
      rerender()

      await waitFor(() => expect(mocks.sendLeave).toHaveBeenCalledWith("chat-1"))
      await waitFor(() => expect(mocks.sendJoin).toHaveBeenCalledWith("chat-2"))
      expect(mocks.sendJoin).toHaveBeenCalledTimes(2)
      expect(mocks.sendLeave).toHaveBeenCalledTimes(1)

      unmount()
      expect(mocks.sendLeave).toHaveBeenCalledWith("chat-2")
      expect(mocks.sendLeave).toHaveBeenCalledTimes(2)
    })

    it("registers an offline room once and leaves transport rejoin to the socket hook", async () => {
      mocks.isConnectedRef.current = false
      seedChat("offline-chat")
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })

      await waitFor(() => expect(result.current.selectedChatId).toBe("offline-chat"))
      expect(mocks.sendJoin).toHaveBeenCalledWith("offline-chat")
      expect(mocks.sendJoin).toHaveBeenCalledTimes(1)
      expect(mocks.sendLeave).not.toHaveBeenCalled()

      mocks.isConnectedRef.current = true
      rerender()

      expect(mocks.sendJoin).toHaveBeenCalledTimes(1)
      expect(mocks.sendLeave).not.toHaveBeenCalled()
    })

    it("registers only the current account and retires same-route membership on logout", async () => {
      seedChat("account-room")
      mocks.authUserRef.current = null
      const { HookWrapper } = createQueryHarness()
      const { result, rerender, unmount } = renderHook(() => useMessengerController(), {
        wrapper: HookWrapper,
      })

      await waitFor(() => expect(result.current.selectedChatId).toBe("account-room"))
      expect(mocks.sendJoin).not.toHaveBeenCalled()
      expect(mocks.sendLeave).not.toHaveBeenCalled()

      mocks.authUserRef.current = { ...mocks.testUser }
      rerender()
      await waitFor(() => expect(mocks.sendJoin).toHaveBeenCalledWith("account-room"))
      expect(mocks.sendJoin).toHaveBeenCalledTimes(1)
      expect(mocks.sendLeave).not.toHaveBeenCalled()

      mocks.authUserRef.current = { ...mocks.testUser, full_name: "Updated profile" }
      rerender()
      expect(mocks.sendJoin).toHaveBeenCalledTimes(1)
      expect(mocks.sendLeave).not.toHaveBeenCalled()

      mocks.authUserRef.current = { ...mocks.testUser, id: "replacement-account" }
      rerender()
      await waitFor(() => expect(mocks.sendJoin).toHaveBeenCalledTimes(2))
      expect(mocks.sendJoin).toHaveBeenNthCalledWith(2, "account-room")
      expect(mocks.sendLeave).toHaveBeenCalledTimes(1)
      expect(mocks.sendLeave).toHaveBeenCalledWith("account-room")

      mocks.authUserRef.current = null
      rerender()
      expect(mocks.sendLeave).toHaveBeenCalledTimes(2)
      expect(mocks.sendLeave).toHaveBeenNthCalledWith(2, "account-room")
      expect(mocks.sendJoin).toHaveBeenCalledTimes(2)

      unmount()
      expect(mocks.sendLeave).toHaveBeenCalledTimes(2)
      expect(mocks.sendJoin).toHaveBeenCalledTimes(2)
    })

    it("refetches the open chat messages after a socket disconnect and reconnect", async () => {
      seedChat("reconnected-chat")
      const { HookWrapper } = createQueryHarness()
      const { result, rerender } = renderHook(() => useMessengerController(), {
        wrapper: HookWrapper,
      })

      await waitFor(() => expect(result.current.selectedChatId).toBe("reconnected-chat"))
      await waitFor(() => expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(mocks.sendJoin).toHaveBeenCalledWith("reconnected-chat"))

      mocks.isConnectedRef.current = false
      rerender()
      expect(mocks.sendLeave).not.toHaveBeenCalled()
      expect(mocks.sendJoin).toHaveBeenCalledTimes(1)

      mocks.isConnectedRef.current = true
      rerender()

      await waitFor(() => expect(mocks.chatApi.getMessages).toHaveBeenCalledTimes(2))
      expect(mocks.chatApi.getMessages.mock.calls[1]?.[0]).toBe("reconnected-chat")
      expect(mocks.sendJoin).toHaveBeenCalledTimes(1)
      expect(mocks.sendLeave).not.toHaveBeenCalled()
    })
  })

  describe("createChat / createGroup mutations (386-403)", () => {
    it("handleCreateChat navigates to the new chat + closes the modal on success", async () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })

      act(() => result.current.setIsNewChatModalOpen(true))
      expect(result.current.isNewChatModalOpen).toBe(true)

      await act(async () => {
        result.current.handleCreateChat("peer-id")
      })

      await waitFor(() => {
        expect(mocks.navigate).toHaveBeenCalledWith({
          to: "/messenger/$chatId",
          params: { chatId: "new-chat-id" },
          ignoreBlocker: true,
        })
      })
      expect(mocks.chatApi.createChat).toHaveBeenCalledWith("peer-id")
      await waitFor(() => expect(result.current.isNewChatModalOpen).toBe(false))
    })

    it("handleCreateGroup creates a group, navigates, closes the modal", async () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })

      act(() => result.current.setIsNewChatModalOpen(true))

      await act(async () => {
        result.current.handleCreateGroup("Team", ["a", "b"])
      })

      await waitFor(() => {
        expect(mocks.chatApi.createGroup).toHaveBeenCalledWith("Team", ["a", "b"])
      })
      await waitFor(() => {
        expect(mocks.navigate).toHaveBeenCalledWith({
          to: "/messenger/$chatId",
          params: { chatId: "new-group-id" },
          ignoreBlocker: true,
        })
      })
      await waitFor(() => expect(result.current.isNewChatModalOpen).toBe(false))
    })
  })

  describe("group member management (408-438, 886-915)", () => {
    it("handleRenameGroup dispatches renameChat with the trimmed name", async () => {
      seedGroup()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))

      await act(async () => {
        result.current.handleRenameGroup("  New Name  ")
      })

      await waitFor(() => {
        expect(mocks.chatApi.renameChat).toHaveBeenCalledWith("group-1", "New Name")
      })
    })

    it.each([
      ["accepted", 1],
      ["refused", 0],
    ])("handleRenameGroup reports a rename the server %s", async (outcome, calls) => {
      seedGroup()
      if (outcome === "refused")
        mocks.chatApi.renameChat.mockRejectedValueOnce(new Error("rename failed"))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))
      const onRenamed = vi.fn()

      act(() => result.current.handleRenameGroup("New Name", onRenamed))

      await waitFor(() => expect(result.current.isRenamingGroup).toBe(false))
      await waitFor(() => expect(mocks.chatApi.renameChat).toHaveBeenCalledOnce())
      await waitFor(() => expect(result.current.groupActionError === null).toBe(calls === 1))
      expect(onRenamed).toHaveBeenCalledTimes(calls)
    })

    it("handleRenameGroup is a no-op on a blank name", async () => {
      seedGroup()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))

      act(() => result.current.handleRenameGroup("   "))

      expect(mocks.chatApi.renameChat).not.toHaveBeenCalled()
    })

    it("handleAddMember dispatches addParticipant", async () => {
      seedGroup()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))

      await act(async () => {
        result.current.handleAddMember("new-member")
      })

      await waitFor(() => {
        expect(mocks.chatApi.addParticipant).toHaveBeenCalledWith("group-1", "new-member")
      })
    })

    it("handleAddMember is a no-op when no chat is selected", () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      act(() => result.current.handleAddMember("x"))
      expect(mocks.chatApi.addParticipant).not.toHaveBeenCalled()
    })

    it("handleRemoveMember (kick a peer) opens a danger dialog with the remove keys", async () => {
      seedGroup()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))

      act(() => result.current.handleRemoveMember("peer-a"))

      expect(result.current.confirmDialog).toEqual(
        expect.objectContaining({
          open: true,
          variant: "danger",
          title: "messenger:removeMemberTitle",
          message: "messenger:confirmRemoveMember",
          confirmText: "messenger:removeMemberConfirm",
        })
      )

      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })

      await waitFor(() => {
        expect(mocks.chatApi.removeParticipant).toHaveBeenCalledWith("group-1", "peer-a")
      })
      expect(result.current.confirmDialog).toBeNull()
    })

    it("handleRemoveMember (leave self) opens the leave dialog + navigates away on confirm", async () => {
      seedGroup()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))

      act(() => result.current.setShowGroupInfo(true))
      act(() => result.current.handleRemoveMember("current-user-id"))

      expect(result.current.confirmDialog?.title).toBe("messenger:leaveGroup")
      await waitFor(() =>
        expect(result.current.confirmDialog?.message).toBe("messenger:confirmLeaveGroup")
      )

      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })

      await waitFor(() => {
        expect(mocks.chatApi.removeParticipant).toHaveBeenCalledWith("group-1", "current-user-id")
      })
      // removeParticipant onSuccess: self-removal closes the panel + navigates.
      await waitFor(() => {
        expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger", ignoreBlocker: true })
      })
      await waitFor(() => expect(result.current.showGroupInfo).toBe(false))
    })

    const me = { id: "current-user-id" }
    const peer = { id: "peer", full_name: "Peer", is_active: true }
    const erased = { id: "gone", full_name: "Deleted User", is_active: false }
    const paused = { id: "paused", full_name: "Paula Paused", is_active: false }
    const namesake = { id: "namesake", full_name: "Deleted User", is_active: true }

    // The cached roster says the opposite of the server each time.
    it.each([
      ["the others have left", [me, peer], [me], "messenger:confirmLeaveGroupLast"],
      ["only erased accounts stay", [me, peer], [me, erased], "messenger:confirmLeaveGroupLast"],
      ["somebody has joined", [me], [me, peer], "messenger:confirmLeaveGroup"],
      ["a deactivated account stays", [me], [me, paused], "messenger:confirmLeaveGroup"],
      ["a member uses the erased name", [me], [me, namesake], "messenger:confirmLeaveGroup"],
    ])("tells a leaving member what the server says: %s", async (_case, cached, fresh, message) => {
      seedChat("group-1", { chat_type: "group", participants: cached })
      mocks.chatApi.getCurrentChat.mockResolvedValue({ participants: fresh })
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat).not.toBeNull())

      act(() => result.current.handleRemoveMember("current-user-id"))

      await waitFor(() => expect(result.current.confirmDialog?.message).toBe(message))
      expect(mocks.chatApi.getCurrentChat).toHaveBeenCalledExactlyOnceWith("group-1")
    })

    it.each([
      ["is still on its way", () => new Promise(() => {})],
      ["did not come", () => Promise.reject(new AxiosError("Network Error"))],
    ])("promises neither outcome while the answer %s", async (_case, answered) => {
      // The cache says alone: it must not decide the wording on its own.
      seedChat("group-1", { chat_type: "group", participants: [me] })
      mocks.chatApi.getCurrentChat.mockImplementation(answered)
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat).not.toBeNull())

      await act(async () => {
        result.current.handleRemoveMember("current-user-id")
      })

      expect(result.current.confirmDialog?.message).toBe("messenger:confirmLeaveGroupUnchecked")
      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })
      await waitFor(() =>
        expect(mocks.chatApi.removeParticipant).toHaveBeenCalledWith("group-1", "current-user-id")
      )
    })

    it("lets a late answer change only the dialog that asked for it", async () => {
      seedGroup()
      const answers: (() => void)[] = []
      mocks.chatApi.getCurrentChat.mockImplementation(
        () => new Promise((resolve) => answers.push(() => resolve({ participants: [me] })))
      )
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))

      act(() => result.current.handleRemoveMember("current-user-id"))
      act(() => result.current.setConfirmDialog(null))
      await act(async () => answers[0]?.())
      expect(result.current.confirmDialog).toBeNull()

      act(() => result.current.handleRemoveMember("current-user-id"))
      act(() => result.current.handleRemoveMember("peer-a"))
      await act(async () => answers[1]?.())
      expect(result.current.confirmDialog?.message).toBe("messenger:confirmRemoveMember")
      expect(mocks.chatApi.getCurrentChat).toHaveBeenCalledTimes(2)
    })

    const answer = (status: number) =>
      Object.assign(new AxiosError("Request failed"), { response: { status, data: {} } })

    it("closes the open chat when the hub revokes it and the chat no longer exists", async () => {
      seedGroup()
      const { queryClient, HookWrapper } = createQueryHarness()
      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))
      const remove = vi.spyOn(queryClient, "removeQueries")
      mocks.chatApi.getCurrentChat.mockRejectedValue(answer(404))

      act(() => announceRoomRevocation("group-1"))

      await waitFor(() => expect(remove).toHaveBeenCalledWith({ queryKey: ["chats", "group-1"] }))
      expect(remove).toHaveBeenCalledWith({ queryKey: ["messages", "group-1"] })
      expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger", ignoreBlocker: true })
    })

    it.each([
      ["the member was only removed", () => Promise.reject(answer(403))],
      ["the hub could not check, and access stands", () => Promise.resolve({ id: "group-1" })],
      ["the server cannot be asked", () => Promise.reject(new Error("offline"))],
    ])("keeps the view when %s", async (_case, respond) => {
      seedGroup()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))
      mocks.chatApi.getCurrentChat.mockImplementation(respond)

      await act(async () => announceRoomRevocation("group-1"))

      expect(mocks.navigate).not.toHaveBeenCalled()
    })

    it("ignores a revoked room that is not the open chat", async () => {
      seedGroup()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))
      await act(async () => announceRoomRevocation("another-chat"))

      // The open chat may still be loading; the other one is never asked about.
      expect(mocks.chatApi.getCurrentChat.mock.calls.map(([id]) => id)).not.toContain(
        "another-chat"
      )
    })

    it("does not act on an answer that arrives after the reader moved on", async () => {
      seedGroup()
      let fail: (error: unknown) => void = () => {}
      const { result, unmount } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("group-1"))
      mocks.chatApi.getCurrentChat.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject
          })
      )
      act(() => announceRoomRevocation("group-1"))
      unmount()

      await act(async () => fail(answer(404)))

      expect(mocks.navigate).not.toHaveBeenCalled()
    })

    it("handleRemoveMember is a no-op when no chat is selected", () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      act(() => result.current.handleRemoveMember("x"))
      expect(result.current.confirmDialog).toBeNull()
    })
  })

  describe("reply compose (304-310, 783-789, 823-831)", () => {
    const seedReplyTarget = () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-target",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "quote me",
            created_at: new Date().toISOString(),
            read_status: false,
            sender: { full_name: "Peer Name", avatar_url: "/peer.png" },
            reply_to: {
              id: "older",
              sender_id: "current-user-id",
              sender_name: "Me",
              content: "the original",
              deleted_at: null,
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    }

    it("transform maps reply_to into a UI replyTo with resolved isMe", async () => {
      seedReplyTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-target")).toBeTruthy()
      )
      const m = result.current.messages.find((msg) => msg.id === "msg-target")
      expect(m?.replyTo).toEqual({
        id: "older",
        senderName: "Me",
        isMe: true, // reply_to.sender_id === current user
        text: "the original",
        deletedAt: null,
      })
    })

    it("handleStartReply sets replyingTo from the resolved message", async () => {
      seedReplyTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-target")).toBeTruthy()
      )

      act(() => result.current.handleStartReply("msg-target"))

      expect(result.current.replyingTo).toEqual({
        id: "msg-target",
        senderName: "Peer Name",
        isMe: false,
        text: "quote me",
      })
    })

    it("handleStartReply is a no-op on an unknown message id", async () => {
      seedReplyTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-target")).toBeTruthy()
      )
      act(() => result.current.handleStartReply("nonexistent"))
      expect(result.current.replyingTo).toBeNull()
    })

    it("does not start a reply when no chat is selected", () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })

      act(() => result.current.handleStartReply("msg-target"))

      expect(result.current.replyingTo).toBeNull()
    })

    it("handleCancelReply clears replyingTo", async () => {
      seedReplyTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-target")).toBeTruthy()
      )
      act(() => result.current.handleStartReply("msg-target"))
      expect(result.current.replyingTo).not.toBeNull()
      act(() => result.current.handleCancelReply())
      expect(result.current.replyingTo).toBeNull()
    })

    it("handleSendMessage threads replyToMessageId + builds optimistic replyTo, then clears it", async () => {
      seedReplyTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-target")).toBeTruthy()
      )

      act(() => result.current.handleStartReply("msg-target"))
      expect(result.current.replyingTo?.id).toBe("msg-target")

      await act(async () => {
        result.current.handleSendMessage("my reply", [])
      })

      expect(mocks.chatApi.sendMessage).toHaveBeenCalledWith(
        "chat-1",
        "my reply",
        [],
        "msg-target",
        expect.any(String)
      )
      // Reply context cleared once the send is dispatched.
      expect(result.current.replyingTo).toBeNull()
    })

    it("resolves the send with its outcome so a failed send leaves the composer draft in place", async () => {
      seedReplyTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-target")).toBeTruthy()
      )

      mocks.chatApi.sendMessage.mockRejectedValueOnce(new Error("offline"))
      let failed: Promise<boolean | string> | undefined
      await act(async () => {
        failed = result.current.handleSendMessage("unsent draft", [])
      })
      await expect(failed).resolves.toBe(false)

      let delivered: Promise<boolean | string> | undefined
      await act(async () => {
        delivered = result.current.handleSendMessage("delivered", [])
      })
      await expect(delivered).resolves.toBe(true)
    })

    it("publishes the exact optimistic message and revokes only its owned attachment URLs", async () => {
      seedReplyTarget()
      mocks.createObjectURL
        .mockReturnValueOnce("blob:optimistic-image")
        .mockReturnValueOnce("blob:optimistic-file")
      type SendResponse = {
        id: string
        chat_id: string
        sender_id: string
        content: string
        created_at: string
        read_status: boolean
        attachments: never[]
      }
      let resolveSend!: (value: SendResponse) => void
      mocks.chatApi.sendMessage.mockReturnValue(
        new Promise<SendResponse>((resolve) => {
          resolveSend = resolve
        })
      )
      const image = new File(["image"], "photo.png", { type: "image/png" })
      const documentFile = new File(["document"], "notes.txt", { type: "text/plain" })
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((message) => message.id === "msg-target")).toBeTruthy()
      )
      act(() => result.current.handleStartReply("msg-target"))

      act(() => void result.current.handleSendMessage("optimistic payload", [image, documentFile]))

      let optimistic = result.current.messages.find(
        (message) => message.text === "optimistic payload"
      )
      await waitFor(() => {
        optimistic = result.current.messages.find(
          (message) => message.text === "optimistic payload"
        )
        expect(optimistic).toBeDefined()
      })
      if (!optimistic) {
        throw new Error("optimistic message was not published")
      }
      expect(optimistic).toMatchObject({
        senderId: "current-user-id",
        senderName: "Test User",
        senderAvatar: "/avatar.png",
        text: "optimistic payload",
        timestamp: expect.any(String),
        isMe: true,
        status: "sent",
        replyTo: {
          id: "msg-target",
          senderName: "Peer Name",
          isMe: false,
          text: "quote me",
          deletedAt: null,
        },
      })
      expect(optimistic.attachments).toEqual([
        {
          id: `${optimistic.id}-0`,
          url: "blob:optimistic-image",
          type: "image",
          name: "photo.png",
          size: image.size,
        },
        {
          id: `${optimistic.id}-1`,
          url: "blob:optimistic-file",
          type: "file",
          name: "notes.txt",
          size: documentFile.size,
        },
      ])
      expect(mocks.chatApi.sendMessage).toHaveBeenCalledWith(
        "chat-1",
        "optimistic payload",
        [image, documentFile],
        "msg-target",
        expect.any(String)
      )

      await act(async () => {
        resolveSend({
          id: "server-optimistic-id",
          chat_id: "chat-1",
          sender_id: "current-user-id",
          content: "optimistic payload",
          created_at: new Date().toISOString(),
          read_status: false,
          attachments: [],
        })
      })
      await waitFor(() =>
        expect(mocks.revokeObjectURL.mock.calls).toEqual([
          ["blob:optimistic-image"],
          ["blob:optimistic-file"],
        ])
      )
    })
  })

  it("does not construct or dispatch a message without a selected chat", () => {
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    act(() => void result.current.handleSendMessage("orphaned message", []))

    expect(mocks.createObjectURL).not.toHaveBeenCalled()
    expect(mocks.chatApi.sendMessage).not.toHaveBeenCalled()
    expect(result.current.messages).toEqual([])
  })

  it("assigns a distinct idempotency key to each logical message send", async () => {
    seedChat("chat-1")

    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    await act(async () => {
      result.current.handleSendMessage("first logical send", [])
    })
    await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(1))

    await act(async () => {
      result.current.handleSendMessage("second logical send", [])
    })
    await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(2))

    const keys = mocks.chatApi.sendMessage.mock.calls.map((call) => call[4])
    expect(keys).toHaveLength(2)
    expect(keys[0]).toEqual(expect.any(String))
    expect(keys[0]).not.toBe("")
    expect(keys[1]).toEqual(expect.any(String))
    expect(keys[1]).not.toBe("")
    expect(keys[1]).not.toBe(keys[0])
  })

  describe("send retry idempotency", () => {
    it("reuses the retry key while the acting account is unavailable", async () => {
      seedChat("chat-1")
      mocks.authUserRef.current = null
      mocks.chatApi.sendMessage.mockRejectedValueOnce(new Error("connection timed out"))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      await act(async () => {
        await result.current.handleSendMessage("same draft", [])
      })
      await act(async () => {
        await result.current.handleSendMessage("same draft", [])
      })

      const keys = mocks.chatApi.sendMessage.mock.calls.map((call) => call[4])
      expect(keys).toHaveLength(2)
      expect(keys[1]).toBe(keys[0])
    })
    type DeferredSendResponse = {
      id: string
      chat_id: string
      sender_id: string
      content: string
      created_at: string
      read_status: boolean
      attachments: never[]
    }
    const makeSendResponse = (
      id: string,
      chatId: string,
      content: string
    ): DeferredSendResponse => ({
      id,
      chat_id: chatId,
      sender_id: "current-user-id",
      content,
      created_at: new Date().toISOString(),
      read_status: false,
      attachments: [],
    })

    it("reuses the key for an unchanged failed reply with the same attachment", async () => {
      seedRetryReplyTarget()
      const file = new File(["attachment"], "notes.txt", { type: "text/plain" })
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((message) => message.id === "msg-target")).toBeTruthy()
      )
      act(() => result.current.handleStartReply("msg-target"))
      mocks.chatApi.sendMessage.mockRejectedValueOnce(new Error("connection timed out"))

      let failed: boolean | string | undefined
      await act(async () => {
        failed = await result.current.handleSendMessage("retry draft", [file])
      })
      expect(failed).toBe(false)
      expect(result.current.replyingTo?.id).toBe("msg-target")

      let retried: boolean | string | undefined
      await act(async () => {
        retried = await result.current.handleSendMessage("retry draft", [file])
      })
      expect(retried).toBe(true)

      const calls = mocks.chatApi.sendMessage.mock.calls
      expect(calls[0]).toEqual(["chat-1", "retry draft", [file], "msg-target", expect.any(String)])
      expect(calls[1]).toEqual(["chat-1", "retry draft", [file], "msg-target", calls[0]?.[4]])
      expect(calls[1]?.[4]).toBe(calls[0]?.[4])
      expect(result.current.replyingTo).toBeNull()
    })

    it("changes the key when attachment order or the reply reference changes", async () => {
      seedRetryReplyTarget()
      const firstFile = new File(["first"], "first.txt", { type: "text/plain" })
      const secondFile = new File(["second"], "second.txt", { type: "text/plain" })
      mocks.chatApi.sendMessage.mockRejectedValue(new Error("connection timed out"))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(
          result.current.messages.find((message) => message.id === "msg-target-2")
        ).toBeTruthy()
      )

      act(() => result.current.handleStartReply("msg-target"))
      await act(async () => {
        await result.current.handleSendMessage("same draft", [firstFile, secondFile])
      })
      await act(async () => {
        await result.current.handleSendMessage("same draft", [secondFile, firstFile])
      })
      act(() => result.current.handleStartReply("msg-target-2"))
      await act(async () => {
        await result.current.handleSendMessage("same draft", [secondFile, firstFile])
      })

      const calls = mocks.chatApi.sendMessage.mock.calls
      expect(calls[0]?.[3]).toBe("msg-target")
      expect(calls[1]?.[3]).toBe("msg-target")
      expect(calls[2]?.[3]).toBe("msg-target-2")
      const keys = calls.map((call) => call[4])
      expect(new Set(keys).size).toBe(3)
    })

    it("replaces a failed payload key so A-to-B-to-A cannot revive A's old key", async () => {
      seedChat("chat-1")
      mocks.chatApi.sendMessage.mockRejectedValue(new Error("connection timed out"))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      await act(async () => {
        await result.current.handleSendMessage("draft A", [])
      })
      await act(async () => {
        await result.current.handleSendMessage("edited draft B", [])
      })
      await act(async () => {
        await result.current.handleSendMessage("draft A", [])
      })

      const keys = mocks.chatApi.sendMessage.mock.calls.map((call) => call[4])
      expect(keys).toHaveLength(3)
      expect(keys[0]).not.toBe(keys[1])
      expect(keys[1]).not.toBe(keys[2])
      expect(keys[0]).not.toBe(keys[2])
    })

    it("allocates a fresh key after a send is confirmed successful", async () => {
      seedChat("chat-1")
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      await act(async () => {
        await result.current.handleSendMessage("confirmed draft", [])
      })
      await act(async () => {
        await result.current.handleSendMessage("confirmed draft", [])
      })

      const keys = mocks.chatApi.sendMessage.mock.calls.map((call) => call[4])
      expect(keys).toHaveLength(2)
      expect(keys[0]).not.toBe(keys[1])
    })

    it("forgets retry keys when the acting user or chat changes away and back", async () => {
      seedChat("chat-1")
      mocks.chatApi.sendMessage.mockRejectedValue(new Error("connection timed out"))
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      await act(async () => {
        await result.current.handleSendMessage("same draft", [])
      })
      const firstKey = mocks.chatApi.sendMessage.mock.calls[0]?.[4]

      mocks.paramsRef.current = { chatId: "chat-2" }
      rerender()
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-2"))
      mocks.paramsRef.current = { chatId: "chat-1" }
      rerender()
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await act(async () => {
        await result.current.handleSendMessage("same draft", [])
      })
      const afterChatSwitchKey = mocks.chatApi.sendMessage.mock.calls[1]?.[4]
      expect(afterChatSwitchKey).not.toBe(firstKey)

      mocks.authUserRef.current = { ...mocks.testUser, id: "other-user-id" }
      rerender()
      await waitFor(() => expect(mocks.authUserRef.current?.id).toBe("other-user-id"))
      mocks.authUserRef.current = mocks.testUser
      rerender()
      await waitFor(() => expect(mocks.authUserRef.current?.id).toBe("current-user-id"))
      await act(async () => {
        await result.current.handleSendMessage("same draft", [])
      })
      const afterAccountSwitchKey = mocks.chatApi.sendMessage.mock.calls[2]?.[4]
      expect(afterAccountSwitchKey).not.toBe(afterChatSwitchKey)
    })

    it("does not clear a newer reply selection when an earlier reply send succeeds", async () => {
      seedRetryReplyTarget()
      const resolveSends: Array<(response: DeferredSendResponse) => void> = []
      mocks.chatApi.sendMessage.mockImplementation(
        () => new Promise<DeferredSendResponse>((resolve) => resolveSends.push(resolve))
      )
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(
          result.current.messages.find((message) => message.id === "msg-target-2")
        ).toBeTruthy()
      )

      act(() => result.current.handleStartReply("msg-target"))
      let firstSend: Promise<boolean | string> | undefined
      act(() => {
        firstSend = result.current.handleSendMessage("in-flight reply", [])
      })
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(1))

      act(() => result.current.handleStartReply("msg-target-2"))
      await act(async () => {
        resolveSends[0]?.(makeSendResponse("server-in-flight-reply", "chat-1", "in-flight reply"))
        await firstSend
      })

      expect(result.current.replyingTo?.id).toBe("msg-target-2")
    })

    it("clears the reply target when the selected chat changes", async () => {
      seedRetryReplyTarget()
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((message) => message.id === "msg-target")).toBeTruthy()
      )

      act(() => result.current.handleStartReply("msg-target"))
      expect(result.current.replyingTo?.id).toBe("msg-target")

      mocks.paramsRef.current = { chatId: "chat-2" }
      rerender()

      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-2"))
      expect(result.current.replyingTo).toBeNull()
      await act(async () => {
        await result.current.handleSendMessage("chat two draft", [])
      })
      expect(mocks.chatApi.sendMessage).toHaveBeenCalledWith(
        "chat-2",
        "chat two draft",
        [],
        undefined,
        expect.any(String)
      )
    })

    it("clears the reply target when the acting account changes, including after switching back", async () => {
      seedRetryReplyTarget()
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((message) => message.id === "msg-target")).toBeTruthy()
      )

      act(() => result.current.handleStartReply("msg-target"))
      const cancelFromPreviousAccount = result.current.handleCancelReply
      mocks.authUserRef.current = { ...mocks.testUser, id: "other-user-id" }
      rerender()

      await waitFor(() => expect(result.current.replyingTo).toBeNull())
      act(() => result.current.handleStartReply("msg-target"))
      expect(result.current.replyingTo).toMatchObject({ id: "msg-target", text: "quote me" })
      act(() => cancelFromPreviousAccount())
      expect(result.current.replyingTo).toMatchObject({ id: "msg-target", text: "quote me" })

      mocks.authUserRef.current = mocks.testUser
      rerender()
      await waitFor(() => expect(mocks.authUserRef.current?.id).toBe("current-user-id"))
      expect(result.current.replyingTo).toBeNull()
    })

    it("does not let an old-account completion clear a same-id reply selected in the new account", async () => {
      seedRetryReplyTarget()
      const resolveSends: Array<(response: DeferredSendResponse) => void> = []
      mocks.chatApi.sendMessage.mockImplementation(
        () => new Promise<DeferredSendResponse>((resolve) => resolveSends.push(resolve))
      )
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((message) => message.id === "msg-target")).toBeTruthy()
      )

      act(() => result.current.handleStartReply("msg-target"))
      let firstSend: Promise<boolean | string> | undefined
      act(() => {
        firstSend = result.current.handleSendMessage("account transition reply", [])
      })
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(1))

      await act(async () => {
        mocks.authUserRef.current = { ...mocks.testUser, id: "other-user-id" }
        rerender()
      })
      await waitFor(() => expect(result.current.replyingTo).toBeNull())
      act(() => result.current.handleStartReply("msg-target"))
      expect(result.current.replyingTo).toMatchObject({ id: "msg-target", text: "quote me" })

      await act(async () => {
        resolveSends[0]?.(
          makeSendResponse("old-account-send", "chat-1", "account transition reply")
        )
        await firstSend
      })

      expect(result.current.replyingTo).toMatchObject({ id: "msg-target", text: "quote me" })
    })

    it("keeps the new chat retry key when an earlier chat send resolves", async () => {
      seedChat("chat-1")
      const resolveSends: Array<(response: DeferredSendResponse) => void> = []
      mocks.chatApi.sendMessage.mockImplementation(
        () => new Promise<DeferredSendResponse>((resolve) => resolveSends.push(resolve))
      )
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      let firstSend: Promise<boolean | string> | undefined
      act(() => {
        firstSend = result.current.handleSendMessage("same draft", [])
      })
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(1))

      mocks.paramsRef.current = { chatId: "chat-2" }
      rerender()
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-2"))

      let secondSend: Promise<boolean | string> | undefined
      act(() => {
        secondSend = result.current.handleSendMessage("same draft", [])
      })
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(2))
      const secondKey = mocks.chatApi.sendMessage.mock.calls[1]?.[4]

      await act(async () => {
        resolveSends[0]?.(makeSendResponse("server-first-chat-send", "chat-1", "same draft"))
        await firstSend
      })

      let retriedSecond: Promise<boolean | string> | undefined
      act(() => {
        retriedSecond = result.current.handleSendMessage("same draft", [])
      })
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledTimes(3))
      expect(mocks.chatApi.sendMessage.mock.calls[2]?.[4]).toBe(secondKey)

      await act(async () => {
        resolveSends[1]?.(makeSendResponse("server-second-chat-send", "chat-2", "same draft"))
        resolveSends[2]?.(makeSendResponse("server-second-chat-retry", "chat-2", "same draft"))
        await Promise.all([secondSend, retriedSecond])
      })
    })
  })

  describe("forward (842-864, 444-460)", () => {
    const seedForwardTarget = () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-fwd",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "forward me",
            created_at: new Date().toISOString(),
            read_status: false,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    }

    it("handleStartForward opens the picker for a valid message", async () => {
      seedForwardTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-fwd")).toBeTruthy()
      )
      act(() => result.current.handleStartForward("msg-fwd"))
      expect(result.current.forwardSourceMessageId).toBe("msg-fwd")
    })

    it("handleStartForward is a no-op on an unknown id", async () => {
      seedForwardTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-fwd")).toBeTruthy()
      )
      act(() => result.current.handleStartForward("nope"))
      expect(result.current.forwardSourceMessageId).toBeNull()
    })

    it("handleCancelForward clears forwardSourceMessageId", async () => {
      seedForwardTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-fwd")).toBeTruthy()
      )
      act(() => result.current.handleStartForward("msg-fwd"))
      act(() => result.current.handleCancelForward())
      expect(result.current.forwardSourceMessageId).toBeNull()
    })

    it("handleForwardToChat dispatches the forward + navigates to the destination on success", async () => {
      seedForwardTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-fwd")).toBeTruthy()
      )

      act(() => result.current.handleStartForward("msg-fwd"))

      await act(async () => {
        result.current.handleForwardToChat("dest-chat")
      })

      expect(mocks.chatApi.forwardMessages).toHaveBeenCalledWith("dest-chat", "chat-1", ["msg-fwd"])
      await waitFor(() => {
        expect(mocks.navigate).toHaveBeenCalledWith({
          to: "/messenger/$chatId",
          params: { chatId: "dest-chat" },
        })
      })
      // onSuccess clears the picker.
      await waitFor(() => expect(result.current.forwardSourceMessageId).toBeNull())
    })

    it("handleForwardToChat is a no-op when nothing is being forwarded", async () => {
      seedForwardTarget()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      act(() => result.current.handleForwardToChat("dest-chat"))
      expect(mocks.chatApi.forwardMessages).not.toHaveBeenCalled()
    })
  })

  describe("attachments transform (284-289)", () => {
    it("maps server attachments to the UI shape", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-att",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "see file",
            created_at: new Date().toISOString(),
            read_status: false,
            attachments: [
              { id: "att-1", url: "/f.png", file_type: "image", filename: "f.png", size: 123 },
            ],
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-att")).toBeTruthy()
      )
      const m = result.current.messages.find((msg) => msg.id === "msg-att")
      expect(m?.attachments).toEqual([
        { id: "att-1", url: "/f.png", type: "image", name: "f.png", size: 123 },
      ])
    })
  })

  describe("message transform contract", () => {
    it("preserves sender, read/edit, attachment, reaction, reply, and forward metadata", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "rich-message",
            chat_id: "chat-1",
            sender_id: "current-user-id",
            content: "rich body",
            created_at: "2025-01-01T10:00:00.000Z",
            read_status: true,
            read_at: "2025-01-01T10:01:00.000Z",
            edited_at: "2025-01-01T10:02:00.000Z",
            attachments: [
              { id: "file-1", url: "/doc.pdf", file_type: "file", filename: "doc.pdf", size: 42 },
            ],
            reactions: [{ emoji: "👍", count: 3, reacted_by_me: true }],
            reply_to: {
              id: "quoted-message",
              sender_id: "peer",
              sender_name: "Peer Name",
              content: "quoted body",
              deleted_at: "2025-01-01T09:59:00.000Z",
            },
            forwarded_from_name: "Forwarded Peer",
          },
          {
            id: "plain-message",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "plain body",
            created_at: "2025-01-01T10:03:00.000Z",
            read_status: false,
            deleted_at: "2025-01-01T10:04:00.000Z",
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.messages).toHaveLength(2))

      expect(result.current.messages[0]).toMatchObject({
        id: "rich-message",
        senderId: "current-user-id",
        senderName: "Test User",
        senderAvatar: "/avatar.png",
        text: "rich body",
        status: "read",
        readAt: "2025-01-01T10:01:00.000Z",
        readAtLabel: expect.any(String),
        isLastRead: true,
        editedAt: "2025-01-01T10:02:00.000Z",
        editedAtLabel: expect.any(String),
        deletedAt: null,
        attachments: [{ id: "file-1", url: "/doc.pdf", type: "file", name: "doc.pdf", size: 42 }],
        reactions: [{ emoji: "👍", count: 3, reactedByMe: true }],
        replyTo: {
          id: "quoted-message",
          senderName: "Peer Name",
          isMe: false,
          text: "quoted body",
          deletedAt: "2025-01-01T09:59:00.000Z",
        },
        forwardedFromName: "Forwarded Peer",
      })
      expect(result.current.messages[1]).toMatchObject({
        id: "plain-message",
        senderId: "peer",
        senderName: "messenger:unknownUser",
        senderAvatar: "",
        text: "plain body",
        status: "sent",
        readAt: null,
        isLastRead: false,
        editedAt: null,
        deletedAt: "2025-01-01T10:04:00.000Z",
        replyTo: null,
        forwardedFromName: null,
      })
      expect(result.current.messages[1]?.readAtLabel).toBeUndefined()
      expect(result.current.messages[1]?.editedAtLabel).toBeUndefined()
      expect(result.current.messages[1]?.attachments).toBeUndefined()
      expect(result.current.messages[1]?.reactions).toBeUndefined()
    })

    it("names a peer from the chat's member list when the message carries no sender profile", async () => {
      mocks.paramsRef.current = { chatId: "group-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "group-1",
            chat_type: "group",
            name: "Project Alpha",
            participants: [
              { id: "current-user-id" },
              { id: "peer-a", full_name: "Анна Петрова", avatar_url: "/anna.png" },
              { id: "peer-b", full_name: "Борис Смирнов", avatar_url: null },
            ],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      const peerMessage = (minute: number, senderId: string, sender?: Record<string, unknown>) => ({
        id: `message-${minute}`,
        chat_id: "group-1",
        sender_id: senderId,
        content: `body ${minute}`,
        created_at: `2025-01-01T10:0${minute}:00.000Z`,
        read_status: false,
        ...(sender ? { sender } : {}),
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          // A live frame relayed before the profile loaded: no sender at all.
          peerMessage(1, "peer-a"),
          // The message's own profile wins over the member list.
          peerMessage(2, "peer-b", { full_name: "Б. Смирнов", avatar_url: "/b.png" }),
          // An empty name on the message falls through to the member list.
          peerMessage(3, "peer-b", { full_name: "", avatar_url: "" }),
          // A former member is in no list.
          peerMessage(4, "gone"),
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.messages).toHaveLength(4))
      await waitFor(() => expect(result.current.activeChat?.id).toBe("group-1"))

      expect(
        result.current.messages.map(({ senderName, senderAvatar }) => ({
          senderName,
          senderAvatar,
        }))
      ).toEqual([
        { senderName: "Анна Петрова", senderAvatar: "/anna.png" },
        { senderName: "Б. Смирнов", senderAvatar: "/b.png" },
        { senderName: "Борис Смирнов", senderAvatar: "" },
        { senderName: "messenger:unknownUser", senderAvatar: "" },
      ])
    })
  })

  describe("unread divider", () => {
    const history = (...entries: [id: string, senderId: string][]) => ({
      items: entries.map(([id, senderId], index) => ({
        id,
        chat_id: "chat-1",
        sender_id: senderId,
        content: id,
        created_at: `2026-08-25T12:${String(index).padStart(2, "0")}:00Z`,
        read_status: false,
        attachments: [],
      })),
      has_more: false,
      next_cursor: null,
    })

    it("precedes the oldest of the unread peer messages the chat held when it opened", async () => {
      seedChat("chat-1", { unread_count: 2 })
      mocks.chatApi.getMessages.mockResolvedValue(
        history(
          ["read-peer", "peer"],
          ["unread-1", "peer"],
          ["own-reply", "current-user-id"],
          ["unread-2", "peer"]
        )
      )

      const { result } = renderHook(() => useMessengerController(), { wrapper })

      await waitFor(() => expect(result.current.firstUnreadMessageId).toBe("unread-1"))
    })

    it("keeps its place after opening marks the chat read and messages keep arriving", async () => {
      seedChat("chat-1", { unread_count: 1 })
      mocks.chatApi.getMessages.mockResolvedValue(history(["old", "peer"], ["unread", "peer"]))
      const { queryClient, HookWrapper } = createQueryHarness()
      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
      await waitFor(() => expect(result.current.firstUnreadMessageId).toBe("unread"))

      // The read request refreshes the list to zero; a new peer message then
      // raises the count again and extends the history.
      seedChat("chat-1", { unread_count: 0 })
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ["chats"] })
      })
      await act(async () => {
        queryClient.setQueryData(
          ["messages", "chat-1"],
          history(["old", "peer"], ["unread", "peer"], ["arrived", "peer"])
        )
        queryClient.setQueryData<ChatsListResponse>(["chats"], (current) =>
          current
            ? {
                ...current,
                items: current.items.map((chat) => ({ ...chat, unread_count: 1 })),
              }
            : current
        )
      })

      await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe("arrived"))
      expect(result.current.firstUnreadMessageId).toBe("unread")
    })

    it("waits for the list fetched on entry instead of a count cached before it", async () => {
      seedChat("chat-1", { unread_count: 1 })
      mocks.chatApi.getMessages.mockResolvedValue(
        history(["older", "peer"], ["middle", "peer"], ["newest", "peer"])
      )
      const { queryClient, HookWrapper } = createQueryHarness()
      // A list cached before the messenger opened, missing later arrivals.
      queryClient.setQueryData<ChatsListResponse>(["chats"], {
        items: [
          {
            id: "chat-1",
            participants: [],
            unread_count: 3,
            created_at: "2026-08-25T00:00:00Z",
            updated_at: "2026-08-25T00:00:00Z",
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

      await waitFor(() => expect(result.current.firstUnreadMessageId).toBe("newest"))
    })

    it("shows none when the opened chat had nothing unread", async () => {
      seedChat("chat-1", { unread_count: 0 })
      mocks.chatApi.getMessages.mockResolvedValue(history(["peer-1", "peer"]))

      const { result } = renderHook(() => useMessengerController(), { wrapper })

      await waitFor(() => expect(result.current.messages).toHaveLength(1))
      await waitFor(() => expect(result.current.messagesLoading).toBe(false))
      expect(result.current.firstUnreadMessageId).toBeNull()
      // Resolved to no divider, so the history opens at its end for good.
      await waitFor(() => expect(result.current.unreadDividerPending).toBe(false))
    })

    it("shows none while no chat is open", () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })

      expect(result.current.firstUnreadMessageId).toBeNull()
      expect(result.current.unreadDividerPending).toBe(false)
    })
  })

  describe("clear chat optimistic mutation (464-512)", () => {
    const seedChatWithMessage = () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 3,
            last_message: { content: "last", created_at: new Date().toISOString() },
          },
          {
            id: "chat-2",
            participants: [{ id: "current-user-id" }, { id: "peer-2" }],
            unread_count: 1,
            last_message: { content: "keep", created_at: new Date().toISOString() },
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-1",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "to clear",
            created_at: new Date().toISOString(),
            read_status: false,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    }

    it("optimistically empties the message list + closes the menu on confirm (success)", async () => {
      seedChatWithMessage()
      // After clear, the server returns an empty message list (onSettled
      // invalidates ["messages"] → refetch reflects the cleared server state).
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")).toBeTruthy()
      )
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [],
        has_more: false,
        next_cursor: null,
      })

      act(() => result.current.setShowChatMenu(true))
      act(() => result.current.handleClearChat())

      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })

      await waitFor(() => expect(result.current.messages).toHaveLength(0))
      expect(mocks.chatApi.clearChat).toHaveBeenCalledWith("chat-1")
      // onSuccess closes the menu (not reverted by the onSettled refetch).
      await waitFor(() => expect(result.current.showChatMenu).toBe(false))
    })

    it("rolls back the cleared messages on error", async () => {
      seedChatWithMessage()
      mocks.chatApi.clearChat.mockRejectedValue(new Error("fail"))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() =>
        expect(result.current.messages.find((m) => m.id === "msg-1")).toBeTruthy()
      )

      act(() => result.current.handleClearChat())
      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })

      await waitFor(() => {
        expect(result.current.messages.find((m) => m.id === "msg-1")?.text).toBe("to clear")
      })
    })

    it("writes only the target chat metadata in the clear mutation cache update", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 3,
            last_message: { content: "last", created_at: "2026-08-25T12:00:00Z" },
          },
          {
            id: "chat-2",
            participants: [{ id: "current-user-id" }, { id: "peer-2" }],
            unread_count: 1,
            last_message: { content: "keep", created_at: "2026-08-25T12:01:00Z" },
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-1",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "to clear",
            created_at: "2026-08-25T12:00:00Z",
            read_status: false,
          },
        ],
        has_more: true,
        next_cursor: "older-cursor",
      })
      mocks.chatApi.clearChat.mockResolvedValue({ status: "ok" })

      const { queryClient, HookWrapper } = createQueryHarness()
      const { result: hookResult } = renderHook(() => useMessengerController(), {
        wrapper: HookWrapper,
      })
      await waitFor(() => expect(hookResult.current.contacts).toHaveLength(2))
      await waitFor(() => expect(hookResult.current.messages).toHaveLength(1))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
      await waitFor(() => expect(queryClient.isMutating()).toBe(0))
      // The successful clear's reconciliation must observe the server's new
      // history, rather than reintroducing the pre-clear fixture and triggering
      // an unrelated mark-read refetch of the old chat metadata.
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [],
        has_more: false,
        next_cursor: null,
      })
      const beforeClear = queryClient.getQueryData<ChatsListResponse>(["chats"])!
      mocks.chatApi.getChats.mockResolvedValue({
        ...beforeClear,
        items: beforeClear.items.map((chat) =>
          chat.id === "chat-1" ? { ...chat, unread_count: 0, last_message: undefined } : chat
        ),
      })

      act(() => hookResult.current.handleClearChat())
      act(() => hookResult.current.confirmDialog?.onConfirm())

      await waitFor(() =>
        expect(
          queryClient
            .getQueryData<{ items: Array<{ id: string; unread_count: number }> }>(["chats"])
            ?.items.find((chat) => chat.id === "chat-1")?.unread_count
        ).toBe(0)
      )
      const updatedChats = queryClient.getQueryData(["chats"]) as {
        items: Array<{ id: string; unread_count: number; last_message?: unknown }>
      }
      expect(updatedChats.items.find((chat) => chat.id === "chat-1")).toMatchObject({
        last_message: undefined,
        unread_count: 0,
      })
      expect(updatedChats.items.find((chat) => chat.id === "chat-2")).toMatchObject({
        last_message: { content: "keep", created_at: "2026-08-25T12:01:00Z" },
        unread_count: 1,
      })
      expect(mocks.chatApi.clearChat).toHaveBeenCalledWith("chat-1")
    })
  })

  describe("delete chat optimistic mutation (514-545)", () => {
    const seedTwoChats = () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-1",
            participants: [{ id: "current-user-id" }, { id: "peer" }],
            unread_count: 0,
          },
          {
            id: "chat-2",
            participants: [{ id: "current-user-id" }, { id: "peer2" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    }

    it("optimistically removes the chat + navigates away from the selected one (success)", async () => {
      seedTwoChats()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.contacts).toHaveLength(2))

      // After delete, the server list omits chat-1 (onSettled invalidates
      // ["chats"] → refetch reflects the deleted server state).
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          {
            id: "chat-2",
            participants: [{ id: "current-user-id" }, { id: "peer2" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      act(() => result.current.handleDeleteChat())
      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })

      await waitFor(() =>
        expect(result.current.contacts.some((c) => c.id === "chat-1")).toBe(false)
      )
      expect(mocks.chatApi.deleteChat).toHaveBeenCalledWith("chat-1")
      // onMutate navigates away because chat-1 was the selected chat.
      expect(mocks.navigate).toHaveBeenCalledWith({ to: "/messenger" })
    })

    it("rolls back the removed chat on error", async () => {
      seedTwoChats()
      mocks.chatApi.deleteChat.mockRejectedValue(new Error("fail"))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.contacts).toHaveLength(2))

      act(() => result.current.handleDeleteChat())
      await act(async () => {
        result.current.confirmDialog?.onConfirm()
      })

      await waitFor(() => expect(result.current.contacts).toHaveLength(2))
    })

    it("does not navigate away when the route changes before delete confirmation", async () => {
      seedTwoChats()
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      act(() => result.current.handleDeleteChat())
      const confirmDelete = result.current.confirmDialog?.onConfirm
      expect(confirmDelete).toBeTypeOf("function")

      mocks.paramsRef.current = { chatId: "chat-2" }
      rerender()
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-2"))
      mocks.navigate.mockClear()

      act(() => confirmDelete?.())

      await waitFor(() => expect(mocks.chatApi.deleteChat).toHaveBeenCalledWith("chat-1"))
      expect(mocks.navigate).not.toHaveBeenCalledWith({ to: "/messenger" })
    })
  })

  describe("profile modal", () => {
    const PEER = {
      id: "peer",
      full_name: "Peer",
      avatar_url: "/static/peer.png",
      is_active: true,
    }
    const seedPeerChat = (chatId = "chat-1") => {
      mocks.paramsRef.current = { chatId }
      mocks.chatApi.getChats.mockResolvedValue({
        items: [
          { id: chatId, participants: [{ id: "current-user-id" }, PEER], unread_count: 0 },
          {
            id: "chat-2",
            participants: [{ id: "current-user-id" }, { ...PEER, id: "peer-2" }],
            unread_count: 0,
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    }

    it("shows the peer's profile from the chat at once and closes the menu", async () => {
      seedPeerChat()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
      mocks.apiClient.get.mockClear()

      act(() => result.current.setShowChatMenu(true))
      act(() => result.current.handleViewProfile())

      expect(result.current.profileUser).toEqual(PEER)
      expect(result.current.showChatMenu).toBe(false)
      // The API has no read endpoint for another user, so nothing is requested.
      expect(mocks.apiClient.get).not.toHaveBeenCalled()
    })

    it("shows what the chat knows of a peer without a name or avatar", async () => {
      seedChat()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

      act(() => result.current.handleViewProfile())

      expect(result.current.profileUser).toMatchObject({ id: "peer", full_name: "Peer" })
    })

    it("is a no-op when there is no other participant", () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      act(() => result.current.handleViewProfile())
      expect(result.current.profileUser).toBeNull()
    })

    it("closes the profile", async () => {
      seedPeerChat()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
      act(() => result.current.handleViewProfile())
      expect(result.current.profileUser).not.toBeNull()

      act(() => result.current.handleCloseProfile())

      expect(result.current.profileUser).toBeNull()
    })

    it("closes the profile when the selected chat changes", async () => {
      seedPeerChat()
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
      act(() => result.current.handleViewProfile())
      expect(result.current.profileUser).toEqual(PEER)

      mocks.paramsRef.current = { chatId: "chat-2" }
      rerender()

      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-2"))
      expect(result.current.profileUser).toBeNull()
    })

    it("closes the profile when the selected chat loses its peer", async () => {
      seedPeerChat()
      const { queryClient, HookWrapper } = createQueryHarness()
      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
      act(() => result.current.handleViewProfile())
      expect(result.current.profileUser).toEqual(PEER)

      act(() => {
        queryClient.setQueryData(["chats"], {
          items: [{ id: "chat-1", participants: [{ id: "current-user-id" }], unread_count: 0 }],
          has_more: false,
          next_cursor: null,
        })
      })

      await waitFor(() =>
        expect(result.current.getOtherParticipant(result.current.activeChat!)).toBeUndefined()
      )
      expect(result.current.profileUser).toBeNull()

      act(() => result.current.handleViewProfile())
      expect(result.current.profileUser).toBeNull()
    })

    it("closes the profile when the authenticated user changes", async () => {
      seedPeerChat()
      const { result, rerender } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
      act(() => result.current.handleViewProfile())
      expect(result.current.profileUser).toEqual(PEER)

      mocks.authUserRef.current = { ...mocks.testUser, id: "new-account-id" }
      rerender()

      expect(result.current.profileUser).toBeNull()
    })
  })

  describe("markRead effects (693-743)", () => {
    afterEach(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      })
    })

    const message = (id: string, senderId: string, minute: number) => ({
      id,
      chat_id: "chat-1",
      sender_id: senderId,
      content: id,
      created_at: `2026-08-25T12:${String(minute).padStart(2, "0")}:00Z`,
      read_status: false,
      attachments: [],
    })

    it("marks the chat read on selection", async () => {
      seedChat()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    })

    it("re-marks read on visibilitychange while a chat is open (736-743)", async () => {
      seedChat()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalled())

      mocks.chatApi.markRead.mockClear()
      await act(async () => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        })
        document.dispatchEvent(new Event("visibilitychange"))
      })
      expect(mocks.chatApi.markRead).not.toHaveBeenCalled()

      await act(async () => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        })
        document.dispatchEvent(new Event("visibilitychange"))
      })

      // jsdom default visibilityState is "visible" → onVisible fires markAsRead.
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    })

    it("marks a visible open chat only when its message list grows with a peer message", async () => {
      seedChat()
      const { queryClient, HookWrapper } = createQueryHarness()
      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await waitFor(() => expect(result.current.messagesLoading).toBe(false))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
      mocks.chatApi.markRead.mockClear()
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      })

      await act(async () => {
        queryClient.setQueryData(["messages", "chat-1"], {
          items: [message("peer-1", "peer", 1)],
          has_more: false,
          next_cursor: null,
        })
      })

      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1))
      expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1")
    })

    it("does not re-mark read for same-length updates or a newly sent own message", async () => {
      seedChat()
      const { queryClient, HookWrapper } = createQueryHarness()
      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await waitFor(() => expect(result.current.messagesLoading).toBe(false))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalled())
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      })

      await act(async () => {
        queryClient.setQueryData(["messages", "chat-1"], {
          items: [message("peer-1", "peer", 1)],
          has_more: false,
          next_cursor: null,
        })
      })
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(2))
      mocks.chatApi.markRead.mockClear()

      await act(async () => {
        queryClient.setQueryData(["messages", "chat-1"], {
          items: [{ ...message("peer-1", "peer", 1), content: "edited in place" }],
          has_more: false,
          next_cursor: null,
        })
      })
      await waitFor(() => expect(result.current.messages.at(-1)?.text).toBe("edited in place"))
      expect(mocks.chatApi.markRead).not.toHaveBeenCalled()

      await act(async () => {
        queryClient.setQueryData(["messages", "chat-1"], {
          items: [
            { ...message("peer-1", "peer", 1), content: "edited in place" },
            message("mine-1", "current-user-id", 3),
          ],
          has_more: false,
          next_cursor: null,
        })
      })
      await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe("mine-1"))
      expect(mocks.chatApi.markRead).not.toHaveBeenCalled()
    })

    it("does not re-mark a hidden chat when a peer message arrives", async () => {
      seedChat()
      const { queryClient, HookWrapper } = createQueryHarness()
      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await waitFor(() => expect(result.current.messagesLoading).toBe(false))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalled())
      mocks.chatApi.markRead.mockClear()
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      })

      await act(async () => {
        queryClient.setQueryData(["messages", "chat-1"], {
          items: [message("peer-hidden", "peer", 1)],
          has_more: false,
          next_cursor: null,
        })
      })

      await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe("peer-hidden"))
      expect(mocks.chatApi.markRead).not.toHaveBeenCalled()
    })

    it("marks a peer message safely while auth context is between user snapshots", async () => {
      seedChat()
      mocks.authUserRef.current = null
      const { queryClient, HookWrapper } = createQueryHarness()
      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await waitFor(() => expect(result.current.messagesLoading).toBe(false))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
      mocks.chatApi.markRead.mockClear()
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      })

      await act(async () => {
        queryClient.setQueryData(["messages", "chat-1"], {
          items: [message("peer-during-auth-refresh", "peer", 1)],
          has_more: false,
          next_cursor: null,
        })
      })

      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
    })

    it("does not classify preloaded history as a new message when switching chats", async () => {
      seedChat()
      const { queryClient, HookWrapper } = createQueryHarness()
      const { result, rerender } = renderHook(() => useMessengerController(), {
        wrapper: HookWrapper,
      })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
      queryClient.setQueryData(["messages", "chat-2"], {
        items: [message("chat2-peer-1", "peer", 1), message("chat2-peer-2", "peer", 2)],
        has_more: false,
        next_cursor: null,
      })
      mocks.paramsRef.current = { chatId: "chat-2" }
      mocks.chatApi.markRead.mockClear()

      rerender()

      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-2"))
      await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe("chat2-peer-2"))
      expect(mocks.chatApi.markRead.mock.calls).toEqual([["chat-2"]])
    })

    describe("waits until the opened chat's unread count is captured", () => {
      const gate = () => {
        let open!: () => void
        const opened = new Promise<void>((resolve) => {
          open = resolve
        })
        return { opened, open }
      }
      // A server whose read endpoint zeroes the count it reports for the chat.
      const serveChat = (unread: number) => {
        let serverUnread = unread
        mocks.chatApi.markRead.mockImplementation(async () => {
          serverUnread = 0
          return { success: true }
        })
        return () => ({
          id: "chat-1",
          participants: [{ id: "current-user-id" }, { id: "peer", full_name: "Peer" }],
          unread_count: serverUnread,
        })
      }

      beforeEach(() => {
        mocks.paramsRef.current = { chatId: "chat-1" }
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        })
      })

      it("marks a directly opened chat read only after the list reports its count", async () => {
        const chat = serveChat(2)
        const list = gate()
        mocks.chatApi.getChats.mockImplementation(async () => {
          await list.opened
          return { items: [chat()], has_more: false, next_cursor: null }
        })
        mocks.chatApi.getMessages.mockResolvedValue({
          items: [
            message("read", "peer", 1),
            message("unread-1", "peer", 2),
            message("unread-2", "peer", 3),
          ],
          has_more: false,
          next_cursor: null,
        })

        const { result } = renderHook(() => useMessengerController(), { wrapper })
        await waitFor(() => expect(result.current.messages).toHaveLength(3))
        await waitFor(() => expect(result.current.messagesLoading).toBe(false))
        // Neither the first history page nor a refocus reads the chat early.
        await act(async () => {
          document.dispatchEvent(new Event("visibilitychange"))
        })
        expect(mocks.chatApi.markRead).not.toHaveBeenCalled()
        expect(result.current.unreadDividerPending).toBe(true)
        expect(result.current.firstUnreadMessageId).toBeNull()

        await act(async () => {
          list.open()
        })

        await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
        expect(result.current.firstUnreadMessageId).toBe("unread-1")
        expect(result.current.unreadDividerPending).toBe(false)
        // The read zeroes the refreshed count; the divider of this visit stays.
        await waitFor(() => expect(result.current.activeChat?.unread_count).toBe(0))
        expect(result.current.firstUnreadMessageId).toBe("unread-1")
        expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1)
      })

      it("takes an unlisted chat's count from its own detail response first", async () => {
        const chat = serveChat(1)
        const detail = gate()
        mocks.chatApi.getChat.mockImplementation(async () => {
          await detail.opened
          return chat()
        })
        mocks.chatApi.getMessages.mockResolvedValue({
          items: [message("read", "peer", 1), message("unread", "peer", 2)],
          has_more: false,
          next_cursor: null,
        })

        const { result } = renderHook(() => useMessengerController(), { wrapper })
        await waitFor(() => expect(result.current.messages).toHaveLength(2))
        await waitFor(() => expect(result.current.chatsLoading).toBe(false))
        await waitFor(() => expect(result.current.messagesLoading).toBe(false))
        expect(mocks.chatApi.markRead).not.toHaveBeenCalled()

        await act(async () => {
          detail.open()
        })

        await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
        expect(result.current.firstUnreadMessageId).toBe("unread")
      })

      it("still marks the chat read when its detail cannot be loaded", async () => {
        mocks.chatApi.getChat.mockRejectedValue(new Error("offline"))

        const { result } = renderHook(() => useMessengerController(), { wrapper })

        await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
        // Without a count there is no divider to open at: the history opens at its end.
        expect(result.current.firstUnreadMessageId).toBeNull()
        expect(result.current.unreadDividerPending).toBe(true)
      })
    })
  })

  describe("the chat being read, as the notifications bell sees it", () => {
    const setVisibility = (value: "visible" | "hidden") => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value })
    }
    const switchVisibility = async (value: "visible" | "hidden") => {
      await act(async () => {
        setVisibility(value)
        document.dispatchEvent(new Event("visibilitychange"))
      })
    }
    const renderReading = () =>
      renderHook(
        () => ({
          controller: useMessengerController(),
          reading: useReadingChatId(),
          uncounted: useUncountedChatId(),
        }),
        { wrapper }
      )

    beforeEach(() => {
      setVisibility("visible")
    })
    afterEach(() => {
      setVisibility("visible")
    })

    it("names the open chat once it is settled and withdraws it while the tab is hidden", async () => {
      seedChat()
      const { result } = renderReading()
      await waitFor(() => expect(result.current.reading).toBe("chat-1"))
      expect(result.current.uncounted).toBe("chat-1")

      await switchVisibility("hidden")
      expect(result.current.reading).toBeNull()

      await switchVisibility("visible")
      await waitFor(() => expect(result.current.reading).toBe("chat-1"))
    })

    it("names no chat when none is selected and withdraws it when the messenger unmounts", async () => {
      mocks.paramsRef.current = {}
      const closed = renderReading()
      await waitFor(() => expect(closed.result.current.controller.chatsLoading).toBe(false))
      expect(closed.result.current.reading).toBeNull()
      closed.unmount()

      seedChat()
      const open = renderReading()
      await waitFor(() => expect(open.result.current.reading).toBe("chat-1"))
      const observer = renderHook(() => useReadingChatId())
      expect(observer.result.current).toBe("chat-1")
      open.unmount()
      expect(observer.result.current).toBeNull()
    })

    it("marks the chat read when the bell reports an unread entry for it", async () => {
      seedChat()
      const { result } = renderReading()
      await waitFor(() => expect(result.current.reading).toBe("chat-1"))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
      mocks.chatApi.markRead.mockClear()

      act(() => requestReadOfSeenEntries("chat-1", ["entry-1"]))

      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledTimes(1))
      expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1")
    })

    it("lets the entries show unread again when the mark-read fails, and hides them after the next success", async () => {
      seedChat()
      const { result } = renderReading()
      await waitFor(() => expect(result.current.reading).toBe("chat-1"))
      await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))
      mocks.chatApi.markRead.mockClear()
      mocks.chatApi.markRead.mockRejectedValueOnce(new Error("offline"))

      act(() => requestReadOfSeenEntries("chat-1", ["entry-1"]))
      await waitFor(() => expect(result.current.uncounted).toBeNull())
      expect(result.current.reading).toBe("chat-1")

      act(() => requestReadOfSeenEntries("chat-1", ["entry-1", "entry-2"]))
      await waitFor(() => expect(result.current.uncounted).toBe("chat-1"))
    })
  })

  describe("active chat display (1057-1060)", () => {
    it("exposes activeChatDisplay for a group", async () => {
      seedGroup()
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("group-1"))
      expect(result.current.activeChatDisplay).toEqual(
        expect.objectContaining({ isGroup: true, name: "Project Alpha", memberCount: 3 })
      )
    })

    it("activeChatDisplay is null when no chat is active", () => {
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      expect(result.current.activeChatDisplay).toBeNull()
    })
  })

  describe("message mutations without a cached message list", () => {
    it("keeps optimistic edit, delete, and reaction mutations safe before history resolves", async () => {
      seedChat()
      mocks.chatApi.getMessages.mockImplementation(() => new Promise(() => {}))
      mocks.chatApi.editMessage.mockResolvedValue({ status: "ok" })
      mocks.chatApi.deleteMessage.mockResolvedValue({ status: "ok" })
      mocks.chatApi.addReaction.mockResolvedValue({ status: "ok" })

      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      act(() => {
        result.current.handleEditMessage("uncached-edit", "before")
        result.current.setEditingMessageContent("after")
      })
      await waitFor(() => expect(result.current.editingMessageContent).toBe("after"))
      act(() => result.current.handleSaveEdit("uncached-edit"))
      await waitFor(() => expect(mocks.chatApi.editMessage).toHaveBeenCalled())

      act(() => result.current.handleDeleteMessage("uncached-delete"))
      await act(async () => result.current.confirmDialog?.onConfirm())
      await waitFor(() => expect(mocks.chatApi.deleteMessage).toHaveBeenCalled())

      act(() => result.current.handleToggleReaction("uncached-reaction", "👍"))
      await waitFor(() => expect(mocks.chatApi.addReaction).toHaveBeenCalled())

      act(
        () =>
          void result.current.handleSendMessage("uncached-send", [
            new File(["payload"], "note.txt", { type: "text/plain" }),
          ])
      )
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalled())
    })

    it("keeps every rollback path safe when neither chats nor messages have resolved", async () => {
      mocks.paramsRef.current = { chatId: "chat-1" }
      mocks.chatApi.getChats.mockImplementation(() => new Promise(() => {}))
      mocks.chatApi.getMessages.mockImplementation(() => new Promise(() => {}))
      mocks.chatApi.clearChat.mockRejectedValue(new Error("clear failed"))
      mocks.chatApi.deleteChat.mockRejectedValue(new Error("delete chat failed"))
      mocks.chatApi.editMessage.mockRejectedValue(new Error("edit failed"))
      mocks.chatApi.deleteMessage.mockRejectedValue(new Error("delete message failed"))
      mocks.chatApi.addReaction.mockRejectedValue(new Error("reaction failed"))

      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })
      const localWrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )
      const errorCount = () =>
        client
          .getMutationCache()
          .getAll()
          .filter((mutation) => mutation.state.status === "error").length
      const { result } = renderHook(() => useMessengerController(), { wrapper: localWrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      act(() => result.current.handleClearChat())
      act(() => result.current.confirmDialog?.onConfirm())
      await waitFor(() => expect(mocks.chatApi.clearChat).toHaveBeenCalledWith("chat-1"))
      await waitFor(() => expect(errorCount()).toBeGreaterThanOrEqual(1))

      act(() => result.current.handleDeleteChat())
      act(() => result.current.confirmDialog?.onConfirm())
      await waitFor(() => expect(mocks.chatApi.deleteChat).toHaveBeenCalledWith("chat-1"))
      await waitFor(() => expect(errorCount()).toBeGreaterThanOrEqual(2))

      act(() => client.removeQueries({ queryKey: ["messages", "chat-1"], exact: true }))
      expect(client.getQueryData(["messages", "chat-1"])).toBeUndefined()
      act(() => {
        result.current.handleEditMessage("uncached-edit", "before")
        result.current.setEditingMessageContent("after")
      })
      await waitFor(() => expect(result.current.editingMessageContent).toBe("after"))
      act(() => result.current.handleSaveEdit("uncached-edit"))
      await waitFor(() => expect(mocks.chatApi.editMessage).toHaveBeenCalled())
      await waitFor(() => expect(errorCount()).toBeGreaterThanOrEqual(3))

      act(() => client.removeQueries({ queryKey: ["messages", "chat-1"], exact: true }))
      expect(client.getQueryData(["messages", "chat-1"])).toBeUndefined()
      act(() => result.current.handleDeleteMessage("uncached-delete"))
      act(() => result.current.confirmDialog?.onConfirm())
      await waitFor(() => expect(mocks.chatApi.deleteMessage).toHaveBeenCalled())
      await waitFor(() => expect(errorCount()).toBeGreaterThanOrEqual(4))

      act(() => client.removeQueries({ queryKey: ["messages", "chat-1"], exact: true }))
      expect(client.getQueryData(["messages", "chat-1"])).toBeUndefined()
      act(() => result.current.handleToggleReaction("uncached-reaction", "👍"))
      await waitFor(() => expect(mocks.chatApi.addReaction).toHaveBeenCalled())
      await waitFor(() => expect(errorCount()).toBeGreaterThanOrEqual(5))
    })

    it("handles a remove-reaction race after the cache entry disappears", async () => {
      seedChat()
      mocks.chatApi.getMessages.mockImplementation(() => new Promise(() => {}))
      mocks.chatApi.removeReaction.mockResolvedValue({ status: "ok" })
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })
      const localWrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )
      let releaseCancel!: () => void
      const cancelGate = new Promise<void>((resolve) => {
        releaseCancel = resolve
      })
      const cancelQueries = vi.spyOn(client, "cancelQueries").mockReturnValue(cancelGate)
      const { result } = renderHook(() => useMessengerController(), { wrapper: localWrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))
      client.setQueryData(["messages", "chat-1"], {
        items: [
          {
            id: "reaction-race",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "race",
            created_at: "2026-08-18T00:00:00Z",
            read_status: false,
            reactions: [{ emoji: "👍", count: 1, reacted_by_me: true }],
          },
        ],
        has_more: false,
        next_cursor: null,
      })

      act(() => result.current.handleToggleReaction("reaction-race", "👍"))
      await waitFor(() => expect(cancelQueries).toHaveBeenCalled())
      client.setQueryData(["messages", "chat-1"], {
        items: [
          {
            id: "reaction-race",
            chat_id: "chat-1",
            sender_id: "peer",
            content: "race",
            created_at: "2026-08-18T00:00:00Z",
            read_status: false,
            reactions: [],
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      releaseCancel()

      await waitFor(() =>
        expect(mocks.chatApi.removeReaction).toHaveBeenCalledWith("chat-1", "reaction-race", "👍")
      )
    })
  })

  it("makes no selected-chat mutations no-ops", () => {
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    act(() => {
      result.current.handleSendMessage("ignored", [])
      result.current.handleDeleteChat()
      result.current.handleSaveEdit("ignored-edit")
      result.current.handleDeleteMessage("ignored-delete")
      result.current.handleToggleReaction("ignored-reaction", "👍")
    })

    expect(result.current.confirmDialog).toBeNull()
    expect(mocks.chatApi.sendMessage).not.toHaveBeenCalled()
    expect(mocks.chatApi.deleteChat).not.toHaveBeenCalled()
    expect(mocks.chatApi.editMessage).not.toHaveBeenCalled()
    expect(mocks.chatApi.deleteMessage).not.toHaveBeenCalled()
    expect(mocks.chatApi.addReaction).not.toHaveBeenCalled()
  })

  it("marks the latest read message sent by the current user", async () => {
    seedChat()
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        {
          id: "read-own",
          chat_id: "chat-1",
          sender_id: "current-user-id",
          content: "already seen",
          created_at: "2026-07-30T10:00:00Z",
          read_status: true,
          read_at: "2026-07-30T10:01:00Z",
        },
        {
          id: "unread-peer",
          chat_id: "chat-1",
          sender_id: "peer",
          content: "reply",
          created_at: "2026-07-30T10:02:00Z",
          read_status: false,
        },
      ],
      has_more: false,
      next_cursor: null,
    })

    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(2))

    expect(result.current.messages.find((message) => message.id === "read-own")?.isLastRead).toBe(
      true
    )
  })

  it("uses the live DM presence state for contact online status", async () => {
    mocks.presenceMap = { peer: { active: true } }
    seedChat("chat-1", { last_message: { content: "", created_at: "" } })
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    await waitFor(() => expect(result.current.contacts[0]?.online).toBe(true))
  })

  it("does not append a server message that is already cached", async () => {
    seedChat()
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        {
          id: "server-msg-id",
          chat_id: "chat-1",
          sender_id: "current-user-id",
          content: "already there",
          created_at: "2026-07-30T10:00:00Z",
          read_status: false,
        },
      ],
      has_more: false,
      next_cursor: null,
    })

    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))

    act(() => void result.current.handleSendMessage("duplicate", []))
    await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalled())
    expect(
      result.current.messages.filter((message) => message.id === "server-msg-id")
    ).toHaveLength(1)
  })

  it("keeps an unrelated message unchanged during an edit mutation", async () => {
    seedChat()
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        {
          id: "other-message",
          chat_id: "chat-1",
          sender_id: "peer",
          content: "keep this",
          created_at: "2026-07-30T10:00:00Z",
          read_status: false,
        },
      ],
      has_more: false,
      next_cursor: null,
    })

    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))

    act(() => result.current.handleEditMessage("missing-message", "before"))
    act(() => result.current.setEditingMessageContent("after"))
    await waitFor(() => expect(result.current.editingMessageContent).toBe("after"))
    act(() => result.current.handleSaveEdit("missing-message"))

    await waitFor(() => expect(mocks.chatApi.editMessage).toHaveBeenCalled())
    expect(result.current.messages[0]?.text).toBe("keep this")
  })

  it("builds an optimistic message safely for a user without name or avatar", async () => {
    const previousName = mocks.testUser.full_name
    const previousAvatar = mocks.testUser.avatar_url
    Object.assign(mocks.testUser, { full_name: undefined, avatar_url: undefined })
    try {
      seedChat()
      mocks.chatApi.getMessages.mockImplementation(() => new Promise(() => {}))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.selectedChatId).toBe("chat-1"))

      act(() => void result.current.handleSendMessage("fallback identity", []))
      await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalled())
    } finally {
      Object.assign(mocks.testUser, { full_name: previousName, avatar_url: previousAvatar })
    }
  })

  it("treats same-day numbers in different months and years as separate days", async () => {
    seedChat("chat-1")
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        {
          id: "month-before",
          chat_id: "chat-1",
          sender_id: "peer",
          content: "January",
          created_at: "2026-01-05T10:00:00Z",
          read_status: false,
        },
        {
          id: "month-after",
          chat_id: "chat-1",
          sender_id: "peer",
          content: "February",
          created_at: "2026-02-05T10:01:00Z",
          read_status: false,
        },
        {
          id: "year-after",
          chat_id: "chat-1",
          sender_id: "peer",
          content: "Next year",
          created_at: "2027-02-05T10:02:00Z",
          read_status: false,
        },
      ],
      has_more: false,
      next_cursor: null,
    })

    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(3))

    expect(result.current.messages.map((message) => message.showDateDivider)).toEqual([
      true,
      true,
      true,
    ])
    expect(result.current.messages.map((message) => message.isGroupStart)).toEqual([
      true,
      true,
      true,
    ])
  })

  it("keeps live overlap data while preserving the older-page cursor metadata", async () => {
    seedChat("chat-1")
    mocks.chatApi.getMessages.mockImplementation((_chatId: string, cursor?: string) =>
      cursor
        ? Promise.resolve({
            items: [
              {
                id: "overlap",
                chat_id: "chat-1",
                sender_id: "peer",
                content: "stale REST copy",
                created_at: "2026-08-25T09:00:00Z",
                read_status: false,
              },
              {
                id: "older-only",
                chat_id: "chat-1",
                sender_id: "peer",
                content: "older page",
                created_at: "2026-08-25T08:00:00Z",
                read_status: false,
              },
            ],
            has_more: true,
            next_cursor: "cursor-next",
          })
        : Promise.resolve({
            items: [
              {
                id: "overlap",
                chat_id: "chat-1",
                sender_id: "peer",
                content: "live WebSocket copy",
                created_at: "2026-08-25T09:00:00Z",
                read_status: false,
              },
            ],
            has_more: true,
            next_cursor: "cursor-older",
          })
    )

    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.hasMoreMessages).toBe(true))

    await act(async () => {
      await result.current.handleLoadOlderMessages()
    })

    expect(result.current.messages.find((message) => message.id === "overlap")?.text).toBe(
      "live WebSocket copy"
    )
    expect(result.current.messages.find((message) => message.id === "older-only")?.text).toBe(
      "older page"
    )
    expect(result.current.hasMoreMessages).toBe(true)
  })

  it("does not fetch chat or messages when no route chat is selected", async () => {
    mocks.paramsRef.current = {}

    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.selectedChatId).toBeNull())
    await waitFor(() => expect(mocks.chatApi.getChats).toHaveBeenCalled())

    expect(mocks.chatApi.getChat).not.toHaveBeenCalled()
    expect(mocks.chatApi.getMessages).not.toHaveBeenCalled()
    expect(mocks.sendJoin).not.toHaveBeenCalled()
    expect(mocks.sendLeave).not.toHaveBeenCalled()
  })

  it("counts a group read receipt at the exact message timestamp", async () => {
    const messageTimestamp = "2026-08-25T10:00:00Z"
    seedGroup("group-1")
    mocks.chatApi.getChats.mockResolvedValue({
      items: [
        {
          id: "group-1",
          chat_type: "group",
          name: "Project Alpha",
          created_by: "current-user-id",
          participants: [{ id: "current-user-id" }, { id: "peer-a" }, { id: "peer-b" }],
          read_receipts: [{ user_id: "peer-a", last_read_at: messageTimestamp }],
          unread_count: 0,
        },
      ],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        {
          id: "group-message",
          chat_id: "group-1",
          sender_id: "current-user-id",
          content: "exact boundary",
          created_at: messageTimestamp,
          read_status: true,
        },
      ],
      has_more: false,
      next_cursor: null,
    })

    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.messages[0]?.id).toBe("group-message"))

    expect(result.current.messages[0]).toMatchObject({ seenByTotal: 2, seenByCount: 1 })
  })

  it("exposes the documented closed/empty initial state for every transient panel", () => {
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    expect(result.current).toMatchObject({
      selectedChatId: null,
      activeChat: null,
      activeChatDisplay: null,
      isNewChatModalOpen: false,
      showSearchInChat: false,
      searchQuery: "",
      showChatMenu: false,
      editingMessageId: null,
      editingMessageContent: "",
      replyingTo: null,
      forwardSourceMessageId: null,
      profileUser: null,
      confirmDialog: null,
      showGroupInfo: false,
      isLoadingOlderMessages: false,
      olderMessagesError: false,
    })
  })

  it("does not duplicate a server message already present in the live cache", async () => {
    const serverMessage = {
      id: "server-msg-id",
      chat_id: "chat-1",
      sender_id: "current-user-id",
      content: "hello",
      created_at: "2026-08-25T12:00:00Z",
      read_status: false,
      attachments: [],
    }
    seedChat("chat-1")
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.sendMessage.mockResolvedValue(serverMessage)
    const { queryClient, HookWrapper } = createQueryHarness()
    queryClient.setQueryData(["messages", "chat-1"], {
      items: [serverMessage],
      has_more: false,
      next_cursor: null,
    })

    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))

    await act(async () => {
      result.current.handleSendMessage("hello", [])
    })

    await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalledOnce())
    await waitFor(() => {
      const cached = queryClient.getQueryData<{ items: Array<{ id: string }> }>([
        "messages",
        "chat-1",
      ])
      expect(cached?.items.filter((message) => message.id === serverMessage.id)).toHaveLength(1)
    })
  })

  describe("failed edit draft recovery", () => {
    beforeEach(() => {
      mocks.chatApi.editMessage.mockReset().mockResolvedValue({ status: "ok" })
    })

    const createControlledEdit = () => {
      let resolve!: (value: { status: string }) => void
      let reject!: (reason: Error) => void
      const promise = new Promise<{ status: string }>((yes, no) => {
        resolve = yes
        reject = no
      })
      const handled = promise.then(
        () => undefined,
        () => undefined
      )
      return { promise, resolve, reject, handled }
    }

    const startPendingEdit = async () => {
      seedChat("chat-1")
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-1",
            chat_id: "chat-1",
            sender_id: "current-user-id",
            content: "original",
            created_at: "2026-10-27T12:00:00Z",
            read_status: false,
            attachments: [],
          },
          {
            id: "msg-2",
            chat_id: "chat-1",
            sender_id: "current-user-id",
            content: "newer original",
            created_at: "2026-10-27T12:01:00Z",
            read_status: false,
            attachments: [],
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      const firstRequest = createControlledEdit()
      const requests = [firstRequest]
      mocks.chatApi.editMessage.mockReturnValueOnce(firstRequest.promise)
      const { queryClient, HookWrapper } = createQueryHarness()
      const cleanup: { unmount?: () => void } = {}
      onTestFinished(async () => {
        try {
          await act(async () => {
            try {
              cleanup.unmount?.()
            } finally {
              for (const request of requests) {
                request.reject(new Error("controlled edit cleanup"))
              }
              await Promise.all(requests.map((request) => request.handled))
            }
          })
          await waitFor(() => expect(queryClient.isMutating()).toBe(0))
        } finally {
          queryClient.clear()
        }
      })
      const { result, rerender, unmount } = renderHook(() => useMessengerController(), {
        wrapper: HookWrapper,
      })
      cleanup.unmount = unmount
      await waitFor(() =>
        expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
          "original"
        )
      )

      const draft = "  revised first line\nsecond line  "
      act(() => result.current.handleEditMessage("msg-1", "original"))
      act(() => result.current.setEditingMessageContent(draft))
      await act(async () => {
        result.current.handleSaveEdit("msg-1")
      })
      await waitFor(() => {
        expect(mocks.chatApi.editMessage).toHaveBeenCalledWith("chat-1", "msg-1", draft.trim())
        expect(queryClient.isMutating()).toBe(1)
        expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
          draft.trim()
        )
      })
      // Keep the existing optimistic-close behavior while the request is pending.
      expect(result.current.editingMessageId).toBeNull()
      expect(result.current.editingMessageContent).toBe("")

      const settleRequest = async (
        request: ReturnType<typeof createControlledEdit>,
        succeeds: boolean,
        remainingMutations = 0
      ) => {
        await act(async () => {
          if (succeeds) {
            request.resolve({ status: "ok" })
          } else {
            request.reject(new Error("controlled edit failure"))
          }
          await request.handled
        })
        await waitFor(() => expect(queryClient.isMutating()).toBe(remainingMutations))
      }

      const failEdit = (remainingMutations = 0) =>
        settleRequest(firstRequest, false, remainingMutations)

      const startNextEdit = (content: string, messageId = "msg-1") => {
        const request = createControlledEdit()
        requests.push(request)
        mocks.chatApi.editMessage.mockReturnValueOnce(request.promise)
        act(() => result.current.handleEditMessage(messageId, "current text"))
        act(() => result.current.setEditingMessageContent(content))
        act(() => result.current.handleSaveEdit(messageId))
        return {
          fail: (remainingMutations = 0) => settleRequest(request, false, remainingMutations),
          succeed: (remainingMutations = 0) => settleRequest(request, true, remainingMutations),
          reject: () => request.reject(new Error("controlled queued edit failure")),
        }
      }

      return {
        result,
        rerender,
        unmount,
        queryClient,
        draft,
        failEdit,
        startNextEdit,
        rejectFirstEdit: () => firstRequest.reject(new Error("controlled first edit failure")),
      }
    }

    const messageQueryKey = ["messages", "chat-1"] as const

    const getMessagePage = (queryClient: QueryClient) => {
      const page = queryClient.getQueryData<MessagesListResponse>(messageQueryKey)
      expect(page).toBeDefined()
      return page!
    }

    const getEditedContent = (queryClient: QueryClient) =>
      getMessagePage(queryClient).items.find((message) => message.id === "msg-1")?.content

    it.each(["older first", "newer first"])(
      ": preserves independent updates when overlapping edits fail (%s)",
      async (failureOrder) => {
        const { queryClient, result, failEdit, startNextEdit } = await startPendingEdit()
        const second = startNextEdit("second optimistic edit")

        await waitFor(() => {
          expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1)
          expect(queryClient.isMutating()).toBe(2)
          expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
            "second optimistic edit"
          )
        })

        const pendingPage = getMessagePage(queryClient)
        const livePage: MessagesListResponse = {
          ...pendingPage,
          has_more: true,
          next_cursor: "older-after-independent-update",
          items: [
            ...pendingPage.items.map((message) =>
              message.id === "msg-1"
                ? {
                    ...message,
                    read_status: true,
                    read_at: "2026-10-27T12:05:00Z",
                    reactions: [{ emoji: "👍", count: 2, reacted_by_me: false }],
                  }
                : { ...message, content: "independently updated other message" }
            ),
            {
              ...pendingPage.items[1]!,
              id: "msg-arrived-while-editing",
              content: "independent arrival",
              created_at: "2026-10-27T12:06:00Z",
            },
          ],
        }
        act(() => queryClient.setQueryData(messageQueryKey, livePage))

        if (failureOrder === "older first") {
          await failEdit(1)
          expect(queryClient.getQueryData(messageQueryKey)).toEqual(livePage)
          await waitFor(() =>
            expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
              "second optimistic edit"
            )
          )
          await second.fail()
        } else {
          // The second HTTP action cannot overtake the first. A pre-rejected
          // response remains queued while the newer projection stays visible.
          second.reject()
          expect(queryClient.isMutating()).toBe(2)
          expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
            "second optimistic edit"
          )
          await failEdit()
          await second.fail()
        }

        expect(queryClient.getQueryData(messageQueryKey)).toEqual(livePage)
        await waitFor(() =>
          expect(result.current.messages.find((message) => message.id === "msg-1")).toMatchObject({
            text: "original",
            readAt: "2026-10-27T12:05:00Z",
            reactions: [{ emoji: "👍", count: 2, reactedByMe: false }],
          })
        )
      }
    )

    it.each(["distinct", "ABA"])(
      ": preserves the latest %s edit through same-tick overlap",
      async (variant) => {
        vi.useFakeTimers({ toFake: ["Date"] })
        vi.setSystemTime(new Date("2026-10-27T12:10:00Z"))
        try {
          const { queryClient, result, draft, failEdit, startNextEdit } = await startPendingEdit()
          const lastDraft = variant === "ABA" ? draft.trim() : "third optimistic edit"

          // No await between saves: both async onMutate callbacks overlap.
          const second = startNextEdit("intervening edit")
          const third = startNextEdit(lastDraft)

          await waitFor(() => {
            expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1)
            expect(queryClient.isMutating()).toBe(3)
            expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
              lastDraft
            )
          })
          expect(result.current.messages.find((message) => message.id === "msg-1")?.editedAt).toBe(
            "2026-10-27T12:10:00.000Z"
          )

          const pending = queryClient
            .getMutationCache()
            .getAll()
            .filter((mutation) => mutation.state.status === "pending")
          expect(pending).toHaveLength(3)
          for (const mutation of pending) {
            expect(() => JSON.stringify(mutation.state.context)).not.toThrow()
            expect(() => JSON.stringify(mutation.state.variables)).not.toThrow()
          }
          const persisted = {
            timestamp: Date.now(),
            buster: "edit-receipt-serialization",
            clientState: dehydrate(queryClient, persistOptions.dehydrateOptions),
          }
          expect(persisted.clientState.mutations).toHaveLength(3)
          expect(() => JSON.stringify(persisted)).not.toThrow()
          const persister = createIDBPersister(`edit-receipts-${variant}`)
          try {
            await persister.persistClient(persisted)
            const restored = await persister.restoreClient()
            expect(restored).toBeDefined()
            expect(JSON.stringify(restored)).toBe(JSON.stringify(persisted))
            for (const mutation of restored!.clientState.mutations) {
              expect(Object.getOwnPropertySymbols(mutation.state.variables ?? {})).toHaveLength(0)
              expect(Object.getOwnPropertySymbols(mutation.state.context ?? {})).toHaveLength(0)
            }
          } finally {
            await persister.removeClient()
          }

          await failEdit(2)
          expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
            lastDraft
          )
          await second.fail(1)
          expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
            lastDraft
          )
          await third.fail()
          expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
            "original"
          )
          expect(getEditedContent(queryClient)).toBe("original")
        } finally {
          vi.useRealTimers()
        }
      }
    )

    it(": keeps an identical newer edit visible while an older failure is delayed", async () => {
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date("2026-10-27T12:10:00Z"))
      try {
        const { queryClient, result, draft, rejectFirstEdit, startNextEdit } =
          await startPendingEdit()
        const cache = queryClient.getMutationCache()
        const originalOnError = cache.config.onError
        const first = cache.getAll().find((mutation) => mutation.state.status === "pending")!

        let entered!: () => void
        let release!: () => void
        const errorEntered = new Promise<void>((resolve) => {
          entered = resolve
        })
        const errorReleased = new Promise<void>((resolve) => {
          release = resolve
        })
        cache.config.onError = () => {
          entered()
          return errorReleased
        }

        try {
          await act(async () => {
            rejectFirstEdit()
            await errorEntered
          })

          // Identical content and timestamp make field equality insufficient.
          const second = startNextEdit(draft.trim())
          await waitFor(() => {
            expect(queryClient.isMutating()).toBe(2)
            expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
              draft.trim()
            )
          })
          await act(async () => release())
          await waitFor(() => {
            expect(first.state.status).toBe("error")
            expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(2)
            expect(queryClient.isMutating()).toBe(1)
          })
          expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
            draft.trim()
          )
          expect(getEditedContent(queryClient)).toBe("original")
          await second.fail()
          expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
            "original"
          )
          expect(getEditedContent(queryClient)).toBe("original")
        } finally {
          release()
          cache.config.onError = originalOnError
        }
      } finally {
        vi.useRealTimers()
      }
    })

    it.each(["edit", "tombstone"])(
      ": does not roll back an authoritative target %s",
      async (kind) => {
        const { queryClient, failEdit } = await startPendingEdit()
        const page = getMessagePage(queryClient)
        const serverTime = new Date(Date.now() + 60_000).toISOString()
        const authoritative: MessagesListResponse = {
          ...page,
          items: page.items.map((message) =>
            message.id !== "msg-1"
              ? message
              : kind === "edit"
                ? {
                    ...message,
                    content: "authoritative server edit",
                    edited_at: serverTime,
                  }
                : {
                    ...message,
                    content: "",
                    attachments: [],
                    deleted_at: serverTime,
                  }
          ),
        }

        act(() => queryClient.setQueryData(messageQueryKey, authoritative))
        await failEdit()
        expect(queryClient.getQueryData(messageQueryKey)).toEqual(authoritative)
      }
    )

    it.each(["query", "target"])(
      ": does not recreate an absent %s after edit failure",
      async (removed) => {
        const { queryClient, unmount, failEdit } = await startPendingEdit()
        const page = getMessagePage(queryClient)
        const withoutTarget: MessagesListResponse = {
          ...page,
          items: page.items.filter((message) => message.id !== "msg-1"),
        }

        act(() => {
          if (removed === "query") {
            // Keep an illicit recreation observable instead of hiding it with gcTime: 0.
            queryClient.setQueryDefaults(messageQueryKey, { gcTime: Infinity })
            unmount()
            queryClient.removeQueries({ queryKey: messageQueryKey, exact: true })
          } else {
            queryClient.setQueryData(messageQueryKey, withoutTarget)
          }
        })

        await failEdit()
        expect(queryClient.getQueryData(messageQueryKey)).toEqual(
          removed === "query" ? undefined : withoutTarget
        )
      }
    )

    it(": does not modify a recreated same-key query with identical edit fields", async () => {
      const { queryClient, result, draft, rerender, failEdit } = await startPendingEdit()
      const retiredQuery = queryClient
        .getQueryCache()
        .find({ queryKey: messageQueryKey, exact: true })
      const pendingPage = getMessagePage(queryClient)
      const replacement: MessagesListResponse = {
        ...pendingPage,
        has_more: true,
        next_cursor: "replacement-owner-cursor",
        items: pendingPage.items.map((message) => ({
          ...message,
          ...(message.id === "msg-1"
            ? {
                content: draft.trim(),
                edited_at: result.current.messages.find((item) => item.id === "msg-1")?.editedAt,
              }
            : {}),
          read_status: true,
          read_at: "2026-10-27T12:07:00Z",
        })),
      }

      act(() => {
        queryClient.setQueryDefaults(messageQueryKey, { gcTime: Infinity })
        queryClient.removeQueries({ queryKey: messageQueryKey, exact: true })
        queryClient.setQueryData(messageQueryKey, replacement)
        rerender()
      })
      expect(queryClient.getQueryCache().find({ queryKey: messageQueryKey, exact: true })).not.toBe(
        retiredQuery
      )

      // Content and edited_at deliberately match the retired optimistic write.
      await failEdit()
      expect(queryClient.getQueryData(messageQueryKey)).toEqual(replacement)
    })

    it(": keeps a newer successful edit after its mutation cache entry is removed", async () => {
      const { queryClient, result, failEdit, startNextEdit } = await startPendingEdit()
      const second = startNextEdit("successful later edit")

      await waitFor(() => {
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1)
        expect(queryClient.isMutating()).toBe(2)
        expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
          "successful later edit"
        )
      })
      const cache = queryClient.getMutationCache()
      const first = cache.getAll().find((mutation) => mutation.state.status === "pending")!
      act(() => cache.remove(first))
      await failEdit(1)
      await waitFor(() => expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(2))
      await second.succeed()

      const successfulPage = getMessagePage(queryClient)
      expect(successfulPage.items.find((message) => message.id === "msg-1")?.content).toBe(
        "successful later edit"
      )

      const completed = cache
        .getAll()
        .find(
          (mutation) =>
            mutation.state.status === "success" &&
            (mutation.state.variables as { content?: string } | undefined)?.content ===
              "successful later edit"
        )
      expect(completed).toBeDefined()
      act(() => cache.remove(completed!))

      expect(queryClient.getQueryData(messageQueryKey)).toEqual(successfulPage)
    })

    it.each(["content", "timestamp"])(
      ": starts a new rollback lineage after an authoritative %s change",
      async (changedField) => {
        const { queryClient, result, failEdit, startNextEdit } = await startPendingEdit()
        const pendingPage = getMessagePage(queryClient)
        const authoritative: MessagesListResponse = {
          ...pendingPage,
          items: pendingPage.items.map((message) =>
            message.id === "msg-1"
              ? {
                  ...message,
                  content:
                    changedField === "content"
                      ? "authoritative baseline before the newer edit"
                      : message.content,
                  edited_at: new Date(Date.now() + 60_000).toISOString(),
                }
              : message
          ),
        }
        act(() => queryClient.setQueryData(messageQueryKey, authoritative))

        const second = startNextEdit("new edit after the authoritative baseline")
        await waitFor(() => {
          expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1)
          expect(queryClient.isMutating()).toBe(2)
          expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
            "new edit after the authoritative baseline"
          )
        })

        await failEdit(1)
        expect(queryClient.getQueryData(messageQueryKey)).toEqual(authoritative)
        expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
          "new edit after the authoritative baseline"
        )
        await second.fail()
        expect(queryClient.getQueryData(messageQueryKey)).toEqual(authoritative)
      }
    )

    it(": preserves a completed edit as the baseline for a later failed edit", async () => {
      const { queryClient, result, failEdit, startNextEdit } = await startPendingEdit()
      const second = startNextEdit("completed second edit")
      await waitFor(() => {
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1)
        expect(queryClient.isMutating()).toBe(2)
      })
      await failEdit(1)
      await waitFor(() => expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(2))
      await second.succeed()

      const completedPage = getMessagePage(queryClient)
      expect(getEditedContent(queryClient)).toBe("completed second edit")
      expect(
        queryClient
          .getMutationCache()
          .getAll()
          .some(
            (mutation) =>
              mutation.state.status === "success" &&
              (mutation.state.variables as { content?: string } | undefined)?.content ===
                "completed second edit"
          )
      ).toBe(true)

      const third = startNextEdit("failed third edit")
      await waitFor(() => {
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(3)
        expect(queryClient.isMutating()).toBe(1)
        expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
          "failed third edit"
        )
      })

      await third.fail()
      expect(queryClient.getQueryData(messageQueryKey)).toEqual(completedPage)
    })

    it(": keeps overlapping edits to different messages independent", async () => {
      const { queryClient, result, failEdit, startNextEdit } = await startPendingEdit()
      const second = startNextEdit("optimistic edit of the other message", "msg-2")
      await waitFor(() => {
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(2)
        expect(queryClient.isMutating()).toBe(2)
        expect(result.current.messages.find((message) => message.id === "msg-2")?.text).toBe(
          "optimistic edit of the other message"
        )
      })
      const pendingPage = getMessagePage(queryClient)

      await failEdit(1)
      expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
        "original"
      )
      expect(result.current.messages.find((message) => message.id === "msg-2")?.text).toBe(
        "optimistic edit of the other message"
      )
      await second.fail()
      expect(queryClient.getQueryData(messageQueryKey)).toEqual(pendingPage)
      expect(result.current.messages.find((message) => message.id === "msg-2")?.text).toBe(
        "newer original"
      )
    })

    it.each(["missing", "deleted"])(
      ": does not optimistically edit an initially %s target",
      async (state) => {
        const { queryClient, failEdit, startNextEdit } = await startPendingEdit()
        const pendingPage = getMessagePage(queryClient)
        const current: MessagesListResponse = {
          ...pendingPage,
          items:
            state === "missing"
              ? pendingPage.items.filter((message) => message.id !== "msg-2")
              : pendingPage.items.map((message) =>
                  message.id === "msg-2"
                    ? { ...message, content: "", deleted_at: "2026-10-27T12:07:00Z" }
                    : message
                ),
        }
        act(() => queryClient.setQueryData(messageQueryKey, current))
        const second = startNextEdit("must not replace an absent or deleted target", "msg-2")
        await waitFor(() => {
          expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(2)
          expect(queryClient.isMutating()).toBe(2)
        })
        expect(queryClient.getQueryData(messageQueryKey)).toEqual(current)
        await second.fail(1)
        expect(queryClient.getQueryData(messageQueryKey)).toEqual(current)
        await failEdit()
        expect(queryClient.getQueryData(messageQueryKey)).toEqual(current)
      }
    )

    it(": does not recreate a query removed while a new edit awaits cancellation", async () => {
      const { queryClient, unmount, failEdit, startNextEdit } = await startPendingEdit()
      let release!: () => void
      const cancellationGate = new Promise<void>((resolve) => {
        release = resolve
      })
      const originalCancel = queryClient.cancelQueries.bind(queryClient)
      const cancelSpy = vi
        .spyOn(queryClient, "cancelQueries")
        .mockImplementation(async (...args) => {
          await originalCancel(...args)
          await cancellationGate
        })
      try {
        const second = startNextEdit("edit waiting for cancellation")
        await waitFor(() => expect(cancelSpy).toHaveBeenCalledOnce())
        act(() => {
          queryClient.setQueryDefaults(messageQueryKey, { gcTime: Infinity })
          unmount()
          queryClient.removeQueries({ queryKey: messageQueryKey, exact: true })
        })
        await act(async () => release())
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1)
        expect(queryClient.getQueryData(messageQueryKey)).toBeUndefined()
        await failEdit()
        await second.fail()
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1)
        expect(queryClient.getQueryData(messageQueryKey)).toBeUndefined()
      } finally {
        release()
        cancelSpy.mockRestore()
      }
    })

    it(": does not refill a reset query owned by the same Query object", async () => {
      const { queryClient, unmount, failEdit } = await startPendingEdit()
      const owner = queryClient.getQueryCache().find({ queryKey: messageQueryKey, exact: true })
      act(() => unmount())
      await act(async () => {
        await queryClient.resetQueries({ queryKey: messageQueryKey, exact: true })
      })
      expect(queryClient.getQueryCache().find({ queryKey: messageQueryKey, exact: true })).toBe(
        owner
      )
      expect(queryClient.getQueryData(messageQueryKey)).toBeUndefined()
      await failEdit()
      expect(queryClient.getQueryCache().find({ queryKey: messageQueryKey, exact: true })).toBe(
        owner
      )
      expect(queryClient.getQueryData(messageQueryKey)).toBeUndefined()
    })

    it(": starts a fresh edit lineage in a replacement Query incarnation", async () => {
      const { queryClient, result, rerender, failEdit, startNextEdit } = await startPendingEdit()
      const oldOwner = queryClient.getQueryCache().find({ queryKey: messageQueryKey, exact: true })
      const pendingPage = getMessagePage(queryClient)
      const replacement: MessagesListResponse = {
        ...pendingPage,
        has_more: true,
        next_cursor: "new-query-baseline",
        items: pendingPage.items.map((message) => ({ ...message, read_status: true })),
      }
      act(() => {
        queryClient.setQueryDefaults(messageQueryKey, { gcTime: Infinity })
        queryClient.removeQueries({ queryKey: messageQueryKey, exact: true })
        queryClient.setQueryData(messageQueryKey, replacement)
        rerender()
      })
      expect(queryClient.getQueryCache().find({ queryKey: messageQueryKey, exact: true })).not.toBe(
        oldOwner
      )
      const second = startNextEdit("new incarnation's optimistic edit")
      await waitFor(() => {
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(2)
        expect(queryClient.isMutating()).toBe(2)
        expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
          "new incarnation's optimistic edit"
        )
      })
      await failEdit(1)
      expect(queryClient.getQueryData(messageQueryKey)).toEqual(replacement)
      expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
        "new incarnation's optimistic edit"
      )
      await second.fail()
      expect(queryClient.getQueryData(messageQueryKey)).toEqual(replacement)
    })

    it("restores the exact failed draft and editor, then permits a successful retry", async () => {
      const { result, queryClient, draft, failEdit } = await startPendingEdit()
      await failEdit()

      await waitFor(() => {
        expect(result.current.editingMessageId).toBe("msg-1")
        expect(result.current.editingMessageContent).toBe(draft)
        expect(result.current.messages.find((message) => message.id === "msg-1")?.text).toBe(
          "original"
        )
      })
      await act(async () => {
        result.current.handleSaveEdit("msg-1")
      })
      await waitFor(() => {
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(2)
        expect(queryClient.isMutating()).toBe(0)
      })
      expect(mocks.chatApi.editMessage).toHaveBeenLastCalledWith("chat-1", "msg-1", draft.trim())
      expect(result.current.editingMessageId).toBeNull()
      expect(result.current.editingMessageContent).toBe("")
    })

    it.each(["msg-1", "msg-2"])(
      "does not replace a newer unsaved edit of %s when the earlier request fails",
      async (messageId) => {
        const { result, failEdit } = await startPendingEdit()
        act(() => result.current.handleEditMessage(messageId, "newer original"))
        act(() => result.current.setEditingMessageContent("newer unsaved draft"))
        await failEdit()

        expect(result.current.editingMessageId).toBe(messageId)
        expect(result.current.editingMessageContent).toBe("newer unsaved draft")
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1)
      }
    )

    it("does not resurrect the failed draft after a newer editor was explicitly cancelled", async () => {
      const { result, failEdit } = await startPendingEdit()
      act(() => result.current.handleEditMessage("msg-1", "newer original"))
      act(() => result.current.setEditingMessageContent("discard this newer draft"))
      act(() => result.current.handleCancelEdit())
      await failEdit()

      expect(result.current.editingMessageId).toBeNull()
      expect(result.current.editingMessageContent).toBe("")
    })

    it.each([
      { scope: "chat", returnToSource: false },
      { scope: "chat", returnToSource: true },
      { scope: "account", returnToSource: false },
      { scope: "account", returnToSource: true },
    ])(
      "does not revive a failed edit after a $scope transition (return: $returnToSource)",
      async ({ scope, returnToSource }) => {
        const { result, rerender, failEdit } = await startPendingEdit()
        if (scope === "chat") {
          mocks.paramsRef.current = { chatId: "chat-2" }
        } else {
          mocks.authUserRef.current = { ...mocks.testUser, id: "other-account" }
        }
        rerender()
        await waitFor(() => {
          expect(result.current.selectedChatId).toBe(scope === "chat" ? "chat-2" : "chat-1")
          expect(result.current.currentUserId).toBe(
            scope === "account" ? "other-account" : "current-user-id"
          )
        })
        if (returnToSource) {
          mocks.paramsRef.current = { chatId: "chat-1" }
          mocks.authUserRef.current = mocks.testUser
          rerender()
          await waitFor(() => {
            expect(result.current.selectedChatId).toBe("chat-1")
            expect(result.current.currentUserId).toBe("current-user-id")
          })
        }
        await failEdit()

        expect(result.current.editingMessageId).toBeNull()
        expect(result.current.editingMessageContent).toBe("")
        expect(mocks.chatApi.editMessage).toHaveBeenCalledTimes(1)
      }
    )
  })
})

describe("useMessengerController — uncovered arms of the messenger projection", () => {
  const message = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    chat_id: "chat-1",
    sender_id: "peer",
    content: `content ${id}`,
    created_at: "2026-10-30T10:00:00.000Z",
    read_status: false,
    attachments: [],
    ...overrides,
  })

  it("resolves a refetch with no open chat to an empty history without chat or edit fences", async () => {
    mocks.paramsRef.current = {}
    const { queryClient, HookWrapper } = createQueryHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await act(async () => {
      await result.current.refetchMessages()
    })

    expect(mocks.chatApi.getMessages).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(["messages", ""])).toEqual({
      items: [],
      has_more: false,
      next_cursor: null,
    })
    expect(result.current.messages).toEqual([])
  })

  it("keeps the chat menu as it is when a successful clear settles after its session was retired", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [{ id: "chat-1", participants: [{ id: "current-user-id" }], unread_count: 0 }],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [message("msg-1")],
      has_more: false,
      next_cursor: null,
    })
    let resolveClear!: (value: { status: string }) => void
    mocks.chatApi.clearChat.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClear = resolve
        })
    )
    const { HookWrapper } = createQueryHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(result.current.messages).toHaveLength(1))

    act(() => result.current.setShowChatMenu(true))
    act(() => result.current.handleClearChat())
    await act(async () => {
      result.current.confirmDialog?.onConfirm()
    })
    await waitFor(() => expect(mocks.chatApi.clearChat).toHaveBeenCalledWith("chat-1"))

    act(() => invalidateSessionEpoch())
    await act(async () => {
      resolveClear({ status: "ok" })
    })

    expect(result.current.showChatMenu).toBe(true)
  })

  it("does not report a load-more failure for a request retired by an account switch", async () => {
    mocks.paramsRef.current = {}
    const firstPage = {
      items: [{ id: "chat-1", participants: [{ id: "current-user-id" }], unread_count: 0 }],
      has_more: true,
      next_cursor: "cursor-2",
    }
    let rejectNext!: (reason: Error) => void
    mocks.chatApi.getChats.mockImplementation((cursor?: string) =>
      cursor === "cursor-2"
        ? new Promise((_resolve, reject) => {
            rejectNext = reject
          })
        : Promise.resolve(firstPage)
    )
    const { HookWrapper } = createQueryHarness()
    const { result, rerender } = renderHook(() => useMessengerController(), {
      wrapper: HookWrapper,
    })
    await waitFor(() => expect(result.current.hasMoreChats).toBe(true))

    let request!: Promise<void>
    act(() => {
      request = result.current.handleLoadMoreChats()
    })
    await waitFor(() => expect(result.current.isLoadingMoreChats).toBe(true))

    mocks.authUserRef.current = { ...mocks.testUser, id: "next-account" }
    rerender()
    await waitFor(() => expect(result.current.isLoadingMoreChats).toBe(false))

    await act(async () => {
      rejectNext(new Error("transport failure"))
      await request
    })

    expect(result.current.moreChatsError).toBe(false)
  })

  it("falls back to id localeCompare when hydrated or older pages contain an invalid timestamp", async () => {
    seedChat("chat-1")
    mocks.chatApi.getMessages
      .mockResolvedValueOnce({
        items: [
          message("msg-z", { created_at: "not-a-date" }),
          message("msg-b", { created_at: "2026-10-30T10:00:00.000Z" }),
        ],
        has_more: true,
        next_cursor: "cursor-older",
      })
      .mockResolvedValueOnce({
        items: [message("msg-a", { created_at: "2026-10-30T09:00:00.000Z" })],
        has_more: false,
        next_cursor: null,
      })

    const { HookWrapper } = createQueryHarness()
    const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(result.current.messages).toHaveLength(2))
    expect(result.current.messages.map((item) => item.id)).toEqual(["msg-b", "msg-z"])

    await act(async () => {
      await result.current.handleLoadOlderMessages()
    })

    await waitFor(() => expect(result.current.messages).toHaveLength(3))
    expect(result.current.messages.map((item) => item.id)).toEqual(["msg-a", "msg-b", "msg-z"])
  })
})

const failure = (status: number) =>
  Object.assign(new AxiosError("Request failed"), { response: { status, data: {} } })

describe("useMessengerController — group receipts, notifications and failures", () => {
  const seedGroupWithReceipts = (
    listed: { user_id: string; last_read_at: string }[] | undefined,
    detail: { user_id: string; last_read_at: string }[] | undefined
  ) => {
    mocks.paramsRef.current = { chatId: "group-1" }
    const base = {
      id: "group-1",
      chat_type: "group",
      name: "Project Alpha",
      created_by: "current-user-id",
      participants: [{ id: "current-user-id" }, { id: "peer-a" }, { id: "peer-b" }],
      unread_count: 0,
    }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [{ ...base, read_receipts: listed }],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getChat.mockResolvedValue({ ...base, read_receipts: detail })
  }

  it("restores a listed group's persisted read receipts from its detail", async () => {
    seedGroupWithReceipts(
      [
        { user_id: "peer-a", last_read_at: "2026-12-13T10:00:00Z" },
        { user_id: "peer-c", last_read_at: "2026-12-13T08:00:00Z" },
      ],
      [
        { user_id: "peer-a", last_read_at: "2026-12-13T09:00:00Z" },
        { user_id: "peer-b", last_read_at: "2026-12-13T11:00:00Z" },
        { user_id: "peer-c", last_read_at: "2026-12-13T12:00:00Z" },
      ]
    )
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    await waitFor(() => expect(result.current.activeChat?.read_receipts).toHaveLength(3))

    expect(mocks.chatApi.getChat).toHaveBeenCalledWith("group-1", expect.anything())
    expect(
      Object.fromEntries(
        result.current.activeChat!.read_receipts!.map((receipt) => [
          receipt.user_id,
          receipt.last_read_at,
        ])
      )
    ).toEqual({
      "peer-a": "2026-12-13T10:00:00Z",
      "peer-b": "2026-12-13T11:00:00Z",
      "peer-c": "2026-12-13T12:00:00Z",
    })
  })

  it("restores receipts for a group whose list entry has none", async () => {
    seedGroupWithReceipts(undefined, [{ user_id: "peer-a", last_read_at: "2026-12-13T09:00:00Z" }])
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    await waitFor(() => expect(result.current.activeChat?.read_receipts).toHaveLength(1))
  })

  it("keeps the listed group while its detail is still loading", async () => {
    seedGroupWithReceipts([{ user_id: "peer-a", last_read_at: "2026-12-13T10:00:00Z" }], undefined)
    mocks.chatApi.getChat.mockReturnValue(new Promise(() => undefined))
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    await waitFor(() => expect(result.current.activeChat?.id).toBe("group-1"))

    expect(result.current.activeChat?.read_receipts).toEqual([
      { user_id: "peer-a", last_read_at: "2026-12-13T10:00:00Z" },
    ])
  })

  it("keeps a listed direct chat's own entry even when its detail was fetched first", async () => {
    seedChat("chat-1", { chat_type: "dm" })
    mocks.chatApi.getChat.mockResolvedValue({
      id: "chat-1",
      chat_type: "dm",
      participants: [{ id: "current-user-id" }, { id: "peer" }],
      unread_count: 0,
      read_receipts: [{ user_id: "peer", last_read_at: "2026-12-13T10:00:00Z" }],
    })
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    await waitFor(() => expect(result.current.activeChat?.id).toBe("chat-1"))
    await waitFor(() => expect(mocks.chatApi.getChat).toHaveBeenCalled())

    expect(result.current.activeChat?.read_receipts).toBeUndefined()
  })

  it("refreshes the notifications bell once a chat is marked read", async () => {
    seedChat("chat-1")
    const { queryClient, HookWrapper } = createQueryHarness()
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    renderHook(() => useMessengerController(), { wrapper: HookWrapper })

    await waitFor(() => expect(mocks.chatApi.markRead).toHaveBeenCalledWith("chat-1"))

    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notifications", "list"] })
    )
  })

  it.each([
    [400, "messenger:error.actionFailed"],
    [429, "auth:messages.rateLimited"],
  ])(
    "explains a %s when starting a chat and clears it once the dialog closes",
    async (status, message) => {
      mocks.chatApi.createChat.mockRejectedValueOnce(failure(status))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      expect(result.current.chatError).toBeNull()

      act(() => result.current.setIsNewChatModalOpen(true))
      await act(async () => {
        result.current.handleCreateChat("peer-id")
      })
      await waitFor(() => expect(result.current.chatError).toBe(message))

      act(() => result.current.setIsNewChatModalOpen(false))
      await waitFor(() => expect(result.current.chatError).toBeNull())
    }
  )

  it.each([
    [400, "messenger:error.actionFailed"],
    [429, "auth:messages.rateLimited"],
  ])("explains a %s when creating a group", async (status, message) => {
    mocks.chatApi.createGroup.mockRejectedValueOnce(failure(status))
    const { result } = renderHook(() => useMessengerController(), { wrapper })

    act(() => result.current.setIsNewChatModalOpen(true))
    await act(async () => {
      result.current.handleCreateGroup("Team", ["a", "b"])
    })
    await waitFor(() => expect(result.current.groupError).toBe(message))

    act(() => result.current.setIsNewChatModalOpen(false))
    await waitFor(() => expect(result.current.groupError).toBeNull())
  })

  it("explains a failed forward and clears it when the picker closes", async () => {
    mocks.paramsRef.current = { chatId: "chat-1" }
    mocks.chatApi.getChats.mockResolvedValue({
      items: [{ id: "chat-1", participants: [{ id: "current-user-id" }], unread_count: 0 }],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [
        {
          id: "msg-fwd",
          chat_id: "chat-1",
          sender_id: "peer",
          content: "forward me",
          created_at: new Date().toISOString(),
          read_status: false,
        },
      ],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.forwardMessages.mockRejectedValueOnce(failure(413))
    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.messages.some((m) => m.id === "msg-fwd")).toBe(true))
    expect(result.current.forwardError).toBeNull()

    act(() => result.current.handleStartForward("msg-fwd"))
    await act(async () => {
      result.current.handleForwardToChat("dest-chat")
    })
    await waitFor(() => expect(result.current.forwardError).toBe("messenger:error.actionFailed"))

    act(() => result.current.handleCancelForward())
    await waitFor(() => expect(result.current.forwardError).toBeNull())
  })

  it.each([
    [
      "rename",
      () => mocks.chatApi.renameChat,
      (r: { current: ReturnType<typeof useMessengerController> }) =>
        r.current.handleRenameGroup("New"),
    ],
    [
      "add",
      () => mocks.chatApi.addParticipant,
      (r: { current: ReturnType<typeof useMessengerController> }) =>
        r.current.handleAddMember("new-member"),
    ],
    [
      "remove",
      () => mocks.chatApi.removeParticipant,
      (r: { current: ReturnType<typeof useMessengerController> }) => {
        r.current.handleRemoveMember("peer-a")
        r.current.confirmDialog?.onConfirm()
      },
    ],
  ])(
    "explains a failed %s of a group member and clears it when the panel closes",
    async (_name, api, act1) => {
      seedGroup()
      api().mockRejectedValueOnce(failure(429))
      const { result } = renderHook(() => useMessengerController(), { wrapper })
      await waitFor(() => expect(result.current.activeChat?.id).toBe("group-1"))
      expect(result.current.groupActionError).toBeNull()

      act(() => result.current.setShowGroupInfo(true))
      await act(async () => {
        act1(result)
      })
      if (_name === "remove") {
        await act(async () => {
          result.current.confirmDialog?.onConfirm()
        })
      }
      await waitFor(() => expect(result.current.groupActionError).toBe("auth:messages.rateLimited"))

      act(() => result.current.setShowGroupInfo(false))
      await waitFor(() => expect(result.current.groupActionError).toBeNull())
    }
  )

  it("explains a failed group update with the action's own copy", async () => {
    seedGroup()
    mocks.chatApi.renameChat.mockRejectedValueOnce(failure(500))
    const { result } = renderHook(() => useMessengerController(), { wrapper })
    await waitFor(() => expect(result.current.activeChat?.id).toBe("group-1"))

    act(() => result.current.setShowGroupInfo(true))
    await act(async () => {
      result.current.handleRenameGroup("New")
    })

    await waitFor(() =>
      expect(result.current.groupActionError).toBe("messenger:error.actionFailed")
    )
  })
})

describe("useMessengerController — the server's reason for a refused action", () => {
  const refused = (status: number, data: unknown) =>
    Object.assign(new AxiosError("Request failed"), { response: { status, data } })
  const reason = "Вы не участник этого чата"

  const renderInChat = async () => {
    seedChat("chat-1")
    const { HookWrapper } = createQueryHarness()
    const view = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
    await waitFor(() => expect(view.result.current.activeChat?.id).toBe("chat-1"))
    return view
  }

  it("shows the server's reason for a refused reaction until it is dismissed", async () => {
    mocks.chatApi.addReaction.mockRejectedValueOnce(refused(403, { detail: reason }))
    const { result } = await renderInChat()
    expect(result.current.actionError).toBeNull()

    act(() => result.current.handleToggleReaction("message-1", "👍"))

    await waitFor(() => expect(result.current.actionError).toBe(reason))
    act(() => result.current.dismissActionError())
    expect(result.current.actionError).toBeNull()
  })

  it.each([
    ["a server fault", 500, { detail: "Traceback (most recent call last)" }],
    ["an ended session", 401, { detail: "credentials_invalid" }],
    ["a refusal named by a code", 409, { detail: "retry with the same key", code: "busy" }],
    ["a list of field errors", 422, { detail: [{ loc: ["body"], msg: "Field required" }] }],
    ["a proxy page", 400, "<html>Bad gateway</html>"],
  ])("keeps the plain sentence for %s", async (_name, status, data) => {
    mocks.chatApi.addReaction.mockRejectedValueOnce(refused(status, data))
    const { result } = await renderInChat()

    act(() => result.current.handleToggleReaction("message-1", "👍"))

    await waitFor(() => expect(result.current.actionError).toBe("messenger:error.actionFailed"))
  })

  it("keeps the plain sentence for a CSRF rejection", async () => {
    mocks.chatApi.addReaction.mockRejectedValueOnce(
      Object.assign(new AxiosError("Request failed"), {
        response: {
          status: 403,
          headers: { "x-csrf-rejected": "1" },
          data: { detail: "CSRF token mismatch" },
        },
      })
    )
    const { result } = await renderInChat()

    act(() => result.current.handleToggleReaction("message-1", "👍"))

    await waitFor(() => expect(result.current.actionError).toBe("messenger:error.actionFailed"))
  })

  it("keeps the plain sentence for a network error without a response", async () => {
    mocks.chatApi.addReaction.mockRejectedValueOnce(new AxiosError("Network Error"))
    const { result } = await renderInChat()

    act(() => result.current.handleToggleReaction("message-1", "👍"))

    await waitFor(() => expect(result.current.actionError).toBe("messenger:error.actionFailed"))
  })

  it.each([
    {
      name: "clearChat",
      api: () => mocks.chatApi.clearChat,
      start: (r: { current: ReturnType<typeof useMessengerController> }) => {
        act(() => r.current.handleClearChat())
        act(() => r.current.confirmDialog?.onConfirm())
      },
    },
    {
      name: "deleteChat",
      api: () => mocks.chatApi.deleteChat,
      start: (r: { current: ReturnType<typeof useMessengerController> }) => {
        act(() => r.current.handleDeleteChat())
        act(() => r.current.confirmDialog?.onConfirm())
      },
    },
    {
      name: "deleteMessage",
      api: () => mocks.chatApi.deleteMessage,
      start: (r: { current: ReturnType<typeof useMessengerController> }) => {
        act(() => r.current.handleDeleteMessage("msg-1"))
        act(() => r.current.confirmDialog?.onConfirm())
      },
    },
    {
      name: "toggleReaction",
      api: () => mocks.chatApi.addReaction,
      start: (r: { current: ReturnType<typeof useMessengerController> }) => {
        act(() => r.current.handleToggleReaction("msg-1", "👍"))
      },
    },
  ])(
    "ignores a failed $name request that settles after its session was retired",
    async ({ api, start }) => {
      seedChat("chat-1")
      mocks.chatApi.getMessages.mockResolvedValue({
        items: [
          {
            id: "msg-1",
            chat_id: "chat-1",
            sender_id: "current-user-id",
            content: "hello",
            created_at: "2026-10-30T10:00:00.000Z",
            read_status: false,
            attachments: [],
          },
        ],
        has_more: false,
        next_cursor: null,
      })
      let rejectAction!: (error: Error) => void
      api().mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectAction = reject
          })
      )
      const { queryClient, HookWrapper } = createQueryHarness()
      const { result } = renderHook(() => useMessengerController(), { wrapper: HookWrapper })
      await waitFor(() => expect(result.current.messages).toHaveLength(1))

      start(result)
      await waitFor(() => expect(api()).toHaveBeenCalled())

      act(() => invalidateSessionEpoch())
      await act(async () => {
        rejectAction(refused(403, { detail: reason }))
      })
      await waitFor(() => expect(queryClient.isMutating()).toBe(0))

      expect(result.current.actionError).toBeNull()
    }
  )

  it.each([
    [403, { detail: reason }, reason],
    [429, {}, "auth:messages.rateLimited"],
    [500, { detail: "boom" }, false],
  ])("tells the composer why a %s message was not sent", async (status, data, outcome) => {
    mocks.chatApi.sendMessage.mockRejectedValueOnce(refused(status, data))
    const { result } = await renderInChat()

    let delivered: unknown
    await act(async () => {
      delivered = await result.current.handleSendMessage("Привет", [])
    })

    expect(delivered).toBe(outcome)
  })

  it("keeps the plain sentence for a request that got no answer", async () => {
    mocks.chatApi.addReaction.mockRejectedValueOnce(new AxiosError("Network Error"))
    const { result } = await renderInChat()

    act(() => result.current.handleToggleReaction("message-1", "👍"))

    await waitFor(() => expect(result.current.actionError).toBe("messenger:error.actionFailed"))
  })

  it.each([
    ["clearing the chat", "clearChat"],
    ["deleting the chat", "deleteChat"],
    ["deleting a message", "deleteMessage"],
    ["a reaction", "addReaction"],
  ] as const)("says nothing when %s fails after the session has changed", async (_name, method) => {
    let fail: (error: Error) => void = () => undefined
    mocks.chatApi[method].mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject
        })
    )
    const { result } = await renderInChat()
    const start = {
      clearChat: () => result.current.handleClearChat(),
      deleteChat: () => result.current.handleDeleteChat(),
      deleteMessage: () => result.current.handleDeleteMessage("message-1"),
      addReaction: () => result.current.handleToggleReaction("message-1", "👍"),
    }

    act(() => start[method]())
    act(() => result.current.confirmDialog?.onConfirm())
    await waitFor(() => expect(mocks.chatApi[method]).toHaveBeenCalled())
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }))
    })
    await act(async () => fail(refused(403, { detail: reason })))

    expect(result.current.actionError).toBeNull()
  })
})
