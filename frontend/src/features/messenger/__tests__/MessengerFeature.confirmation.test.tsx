import { QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import { createQueryClient, setQueryCacheIdentity } from "@/app/queryClient"
import { AuthProvider } from "@/contexts/AuthContext"
import { SSR_STUB_USER_ID } from "@/stores/authIdentity"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"

vi.mock("@/contexts/AppShellContext", () => ({
  useAppShell: () => ({ setOverlayState: vi.fn() }),
}))
vi.mock("@/contexts/MessengerContext", () => ({
  MessengerProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useMessenger: () => ({ isConnected: true }),
}))
vi.mock("@/hooks/useChatWebSocket", () => ({
  WebSocketProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))
// The open flag of the dialog is component state, as in the real controller.
vi.mock("@/hooks/features/useMessengerController", () => ({
  useMessengerController: () => {
    const [isNewChatModalOpen, setIsNewChatModalOpen] = useState(false)
    return {
      isNewChatModalOpen,
      setIsNewChatModalOpen,
      selectedChatId: "chat-1",
      contacts: [],
      messages: [],
      presenceMap: {},
      getOtherParticipant: () => null,
    }
  },
}))
// The real dialog and the real composer keep what is typed in their own state.
vi.mock("@/components/messenger", async () => {
  const { NewChatModal } = await vi.importActual<
    typeof import("@/components/messenger/NewChatModal")
  >("@/components/messenger/NewChatModal")
  const { MessageInput } = await vi.importActual<
    typeof import("@/components/messenger/MessageInput")
  >("@/components/messenger/MessageInput")
  return {
    NewChatModal,
    ChatArea: () => (
      <MessageInput
        onSend={() => {}}
        replyingTo={null}
        onCancelReply={() => {}}
        onTyping={() => {}}
      />
    ),
    MessengerSidebar: ({
      setIsNewChatModalOpen,
    }: {
      setIsNewChatModalOpen: (open: boolean) => void
    }) => <button onClick={() => setIsNewChatModalOpen(true)}>open-new-chat</button>,
    ForwardModal: () => null,
    GroupInfoPanel: () => null,
  }
})
vi.mock("@/components/messenger/ProfileModal", () => ({ ProfileModal: () => null }))
vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }))

import MessengerFeature from "../MessengerFeature"

// Built at run time: a written-out key would look like a real one.
const signingKey = Array.from({ length: 32 }, (_, index) =>
  ((index * 13 + 7) % 16).toString(16)
).join("")

/**
 * A full load of the messenger: the server marks the visitor as signed in
 * without saying who it is, and `GET /users/me` answers when the test says so.
 */
function renderFirstLoad() {
  ;(globalThis as { __ssrAuthGetter__?: () => unknown }).__ssrAuthGetter__ = () => ({
    isAuth: true,
    user: { role: "student" },
    loading: false,
  })
  let resolveProfile: () => void = () => {}
  const profile = new Promise((resolve) => {
    resolveProfile = () => resolve({ data: testUser })
  })
  vi.spyOn(api, "post").mockResolvedValue({ data: {} } as never)
  vi.spyOn(api, "get").mockImplementation((url) => {
    if (url === "/users/me") return profile as never
    if (url === "/auth/session/signing-key") {
      return Promise.resolve({ data: { signing_key: signingKey } } as never)
    }
    return Promise.resolve({ data: [{ id: "r-1", full_name: "Receiver Person" }] } as never)
  })
  render(
    <QueryClientProvider client={createQueryClient()}>
      <AuthProvider>
        <MessengerFeature />
      </AuthProvider>
    </QueryClientProvider>
  )
  return async () => {
    expect(useAuthStore.getState().user?.id).toBe(SSR_STUB_USER_ID)
    await act(async () => {
      resolveProfile()
    })
    await waitFor(() => expect(useAuthStore.getState().user?.id).toBe(testUser.id))
  }
}

describe("MessengerFeature while the signed-in user is being confirmed", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    setQueryCacheIdentity(null)
  })

  afterEach(() => {
    delete (globalThis as { __ssrAuthGetter__?: unknown }).__ssrAuthGetter__
    localStorage.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it("keeps the new chat dialog and its search when GET /users/me answers", async () => {
    const answerProfile = renderFirstLoad()
    const user = userEvent.setup()
    await user.click(await screen.findByRole("button", { name: "open-new-chat" }))
    const search = screen.getByRole("textbox", { name: /search users|поиск пользователей/i })
    await user.type(search, "Receiver Person")
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1))

    await answerProfile()

    expect(screen.getByRole("textbox", { name: /search users|поиск пользователей/i })).toHaveValue(
      "Receiver Person"
    )
    expect(screen.getAllByRole("option")).toHaveLength(1)
  })

  it("keeps the text typed in the message field when GET /users/me answers", async () => {
    const answerProfile = renderFirstLoad()
    const user = userEvent.setup()
    await user.type(await screen.findByRole("textbox"), "typed before the answer")

    await answerProfile()

    expect(screen.getByRole("textbox")).toHaveValue("typed before the answer")
  })
})
