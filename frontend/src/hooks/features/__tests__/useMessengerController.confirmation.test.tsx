import { act, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createQueryClient, setQueryCacheIdentity } from "@/app/queryClient"
import { AuthProvider } from "@/contexts/AuthContext"
import { forgetFirstLoad, holdFirstProfile } from "@/tests/firstLoad"
import { testUser } from "@/tests/mocks/handlers"

import {
  createControllerHarness,
  makeControllerChat,
  makeControllerMessage,
} from "./messengerControllerTestHelpers"

const mocks = vi.hoisted(() => ({
  chatApi: {
    getChats: vi.fn(),
    getChat: vi.fn(),
    getMessages: vi.fn(),
    sendMessage: vi.fn(),
    markRead: vi.fn(),
  },
}))

vi.mock("@/api/chat", () => ({ chatApi: mocks.chatApi }))
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ chatId: "chat-1" }),
}))
vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    presenceMap: {},
    isConnected: true,
    sendTyping: vi.fn(),
    sendJoin: vi.fn(),
    sendLeave: vi.fn(),
    getTypingUsersForChat: () => [],
    unreadCount: 0,
  }),
}))

import { useMessengerController } from "../useMessengerController"

/**
 * A full load of the chat: the server marks the visitor as signed in without
 * saying who it is, and `GET /users/me` answers when the test says so.
 */
async function renderFirstLoad() {
  const answerProfile = holdFirstProfile(testUser)
  const { HookWrapper } = createControllerHarness(createQueryClient())
  const hook = renderHook(() => useMessengerController(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <HookWrapper>
        <AuthProvider>{children}</AuthProvider>
      </HookWrapper>
    ),
  })
  await waitFor(() => expect(hook.result.current.messages[0]?.id).toBe("m-1"))
  return { ...hook, answerProfile }
}

describe("useMessengerController while the signed-in user is being confirmed", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    setQueryCacheIdentity(null)
    mocks.chatApi.getChats.mockResolvedValue({
      items: [makeControllerChat("chat-1")],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.getMessages.mockResolvedValue({
      items: [makeControllerMessage("m-1", { chat_id: "chat-1", content: "quote me" })],
      has_more: false,
      next_cursor: null,
    })
    mocks.chatApi.markRead.mockResolvedValue({})
  })

  afterEach(() => {
    forgetFirstLoad()
    localStorage.clear()
    sessionStorage.clear()
    vi.clearAllMocks()
  })

  it("keeps the chosen reply when GET /users/me answers", async () => {
    const { result, answerProfile } = await renderFirstLoad()
    act(() => result.current.handleStartReply("m-1"))
    expect(result.current.replyingTo?.id).toBe("m-1")

    await answerProfile()

    expect(result.current.replyingTo).toMatchObject({ id: "m-1", text: "quote me" })
  })

  it("sends a message again with the same key after GET /users/me answers", async () => {
    // The answer to the first send is lost, so the server may already have the message.
    mocks.chatApi.sendMessage.mockRejectedValue(new Error("connection timed out"))
    const { result, answerProfile } = await renderFirstLoad()
    await act(async () => {
      await result.current.handleSendMessage("same draft", [])
    })

    await answerProfile()
    await act(async () => {
      await result.current.handleSendMessage("same draft", [])
    })

    const keys = mocks.chatApi.sendMessage.mock.calls.map((call) => call[4])
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])
  })

  it("drops the quote once a reply sent before the answer arrives", async () => {
    let deliver: () => void = () => {}
    mocks.chatApi.sendMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          deliver = () => resolve(makeControllerMessage("m-2", { chat_id: "chat-1" }))
        })
    )
    const { result, answerProfile } = await renderFirstLoad()
    act(() => result.current.handleStartReply("m-1"))
    let sent!: Promise<boolean | string>
    act(() => {
      sent = result.current.handleSendMessage("the reply", [])
    })
    await waitFor(() => expect(mocks.chatApi.sendMessage).toHaveBeenCalled())

    await answerProfile()
    await act(async () => {
      deliver()
      await sent
    })

    expect(result.current.replyingTo).toBeNull()
  })
})
