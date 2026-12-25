import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"

const auth = vi.hoisted(() => ({ user: { id: "user-1" } }))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: auth.user }) }))
vi.mock("@/contexts/MessengerContext", () => ({
  MessengerProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useMessenger: () => ({ isConnected: true }),
}))
vi.mock("@/hooks/useChatWebSocket", () => ({
  WebSocketProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}))
vi.mock("@/hooks/features/useMessengerController", () => ({
  useMessengerController: () => ({
    selectedChatId: "chat-1",
    contacts: [],
    messages: [],
    presenceMap: {},
    getOtherParticipant: () => null,
  }),
}))
// The composer keeps its text in its own state, like the real one.
vi.mock("@/components/messenger", () => ({
  ChatArea: () => <input aria-label="Composer" />,
  MessengerSidebar: () => null,
  NewChatModal: () => null,
  ForwardModal: () => null,
  GroupInfoPanel: () => null,
}))
vi.mock("@/components/messenger/ProfileModal", () => ({ ProfileModal: () => null }))
vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }))

import MessengerFeature from "../MessengerFeature"

describe("MessengerFeature account change", () => {
  it("drops the typed text when another account arrives in the same chat", async () => {
    const user = userEvent.setup()
    const view = render(<MessengerFeature />)
    await user.type(screen.getByRole("textbox", { name: "Composer" }), "typed by the first")

    view.rerender(<MessengerFeature />)
    expect(screen.getByRole("textbox", { name: "Composer" })).toHaveValue("typed by the first")

    auth.user = { id: "user-2" }
    view.rerender(<MessengerFeature />)
    expect(screen.getByRole("textbox", { name: "Composer" })).toHaveValue("")
  })
})
