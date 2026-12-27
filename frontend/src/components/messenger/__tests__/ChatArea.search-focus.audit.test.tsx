type _MockedModuleType1 = typeof import("@tanstack/react-router")
import { StrictMode, useState } from "react"
import type { ComponentProps, ReactNode } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { LazyMotion, domAnimation } from "framer-motion"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ChatArea } from "@/components/messenger/ChatArea"
import type { Chat } from "@/api/chat"

type FocusRouteState = { location: { state: { messengerOpenedFromList: boolean } } }

const state = vi.hoisted(() => ({ reduced: false }))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => state.reduced,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()

  return {
    ...actual,
    useNavigate: () => vi.fn(),
    useRouter: () => ({ history: { back: vi.fn() } }),
    useRouterState: <T,>({ select }: { select: (value: FocusRouteState) => T }) =>
      select({
        location: { state: { messengerOpenedFromList: false } },
      }),
  }
})

vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    getTypingUsersForChat: () => [],
    sendTyping: vi.fn(),
  }),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt }: { alt?: string }) => <img alt={alt} />,
}))

// jsdom has no layout. Model the visible rows while leaving filtering and
// empty-state rendering in the real ChatWindow.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({
    count,
    getItemKey,
  }: {
    count: number
    getItemKey: (index: number) => string
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        key: getItemKey(index),
        index,
        start: index * 80,
      })),
    getTotalSize: () => count * 80,
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}))

vi.mock("@/components/messenger", async () => {
  const { ChatWindow } = await vi.importActual<typeof import("@/components/messenger/ChatWindow")>(
    "@/components/messenger/ChatWindow"
  )
  return {
    ChatWindow,
    MessageInput: () => null,
    TypingIndicator: () => null,
  }
})

const chat: Chat = {
  id: "chat-1",
  participants: [],
  unread_count: 0,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
}

const baseProps: ComponentProps<typeof ChatArea> = {
  isMobile: false,
  selectedChatId: chat.id,
  activeChat: chat,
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
  getOtherParticipant: () => undefined,
  presenceMap: {},
}

function Harness({
  selected = true,
  initiallySearching = false,
  messages = [],
}: {
  selected?: boolean
  initiallySearching?: boolean
  messages?: ComponentProps<typeof ChatArea>["messages"]
}) {
  const [showSearchInChat, setShowSearchInChat] = useState(initiallySearching)
  const [searchQuery, setSearchQuery] = useState("")
  const [showChatMenu, setShowChatMenu] = useState(false)

  return (
    <>
      <button type="button" aria-label="Outside chat" />
      <ChatArea
        {...baseProps}
        selectedChatId={selected ? chat.id : null}
        activeChat={selected ? chat : null}
        messages={messages}
        showSearchInChat={showSearchInChat}
        setShowSearchInChat={setShowSearchInChat}
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        showChatMenu={showChatMenu}
        setShowChatMenu={setShowChatMenu}
      />
    </>
  )
}

function wrapper({ children }: { children: ReactNode }) {
  return (
    <StrictMode>
      <LazyMotion features={domAnimation}>{children}</LazyMotion>
    </StrictMode>
  )
}

const searchName = "messenger:searchMessages"

async function settledSearchToggle() {
  const toggle = await screen.findByRole("button", { name: searchName })
  const header = toggle.closest(".z-deep")

  expect(header).not.toBeNull()
  await waitFor(() => expect(header).toHaveStyle({ opacity: "1" }))
  return toggle
}

async function nextTwoFrames() {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve())
      })
    })
  })
}

afterEach(() => {
  state.reduced = false
})

describe("ChatArea search focus across real presence transitions", () => {
  it.each([false, true])(
    "focuses the delayed input on open and reopen, reduced motion=%s",
    async (reduced) => {
      state.reduced = reduced
      render(<Harness />, { wrapper })

      const toggle = await settledSearchToggle()
      fireEvent.click(toggle)

      // Exercise the real wait-mode lifecycle, not synchronous replacement.
      expect(toggle).toBeInTheDocument()
      expect(screen.queryByRole("textbox", { name: searchName })).toBeNull()

      const input = await screen.findByRole("textbox", { name: searchName })
      await waitFor(() => expect(input).toHaveFocus())
      expect(toggle).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole("button", { name: "common:buttons.close" }))
      const reopenedToggle = await settledSearchToggle()
      expect(input).not.toBeInTheDocument()

      fireEvent.click(reopenedToggle)
      expect(reopenedToggle).toBeInTheDocument()
      expect(screen.queryByRole("textbox", { name: searchName })).toBeNull()

      const reopenedInput = await screen.findByRole("textbox", { name: searchName })
      expect(reopenedInput).not.toBe(input)
      await waitFor(() => expect(reopenedInput).toHaveFocus())
    }
  )

  it("returns focus to the message search input after keyboard Clear", async () => {
    state.reduced = true
    const user = userEvent.setup()
    render(
      <Harness
        messages={[
          {
            id: "msg-1",
            senderId: "user-1",
            text: "Study notes",
            timestamp: "12:00",
            isMe: false,
          },
        ]}
      />,
      { wrapper }
    )
    const toggle = await settledSearchToggle()
    await user.click(toggle)
    const input = await screen.findByRole("textbox", { name: searchName })
    await waitFor(() => expect(input).toHaveFocus())

    expect(screen.getByText("Study notes")).toBeInTheDocument()
    await user.keyboard("missing")
    const clear = await screen.findByRole("button", {
      name: "messenger:noMessages.searchEmpty.clearSearch",
    })
    expect(screen.queryByText("Study notes")).not.toBeInTheDocument()
    await user.tab()
    expect(clear).toHaveFocus()
    await user.keyboard("{Enter}")

    expect(input).toHaveValue("")
    await waitFor(() => expect(clear).not.toBeInTheDocument())
    expect(screen.getByText("Study notes")).toBeInTheDocument()
    expect(input).toHaveFocus()
    await user.keyboard("notes")
    expect(input).toHaveValue("notes")
    expect(screen.getByText("Study notes")).toBeInTheDocument()
  })

  it("focuses an input that mounts after a chat becomes available", async () => {
    const { rerender } = render(<Harness selected={false} initiallySearching />, {
      wrapper,
    })

    expect(screen.queryByRole("textbox", { name: searchName })).toBeNull()

    rerender(<Harness initiallySearching />)

    const input = await screen.findByRole("textbox", { name: searchName })
    await waitFor(() => expect(input).toHaveFocus())
  })

  it("does not steal focus on a query-only rerender", async () => {
    render(<Harness initiallySearching />, { wrapper })

    const input = screen.getByRole("textbox", { name: searchName })
    await waitFor(() => expect(input).toHaveFocus())

    const outside = screen.getByRole("button", { name: "Outside chat" })
    outside.focus()
    expect(outside).toHaveFocus()

    fireEvent.change(input, { target: { value: "needle" } })
    expect(input).toHaveValue("needle")

    await nextTwoFrames()
    expect(outside).toHaveFocus()
  })

  it.each([false, true])(
    "closes search on Escape, clears the query, and restores focus to the toggle, reduced motion=%s",
    async (reduced) => {
      state.reduced = reduced
      const user = userEvent.setup()
      render(<Harness />, { wrapper })

      const toggle = await settledSearchToggle()
      expect(toggle).toHaveAttribute("id", "chat-search-toggle")
      await user.click(toggle)

      const input = await screen.findByRole("textbox", { name: searchName })
      expect(input).toHaveAttribute("id", "chat-search-input")
      await waitFor(() => expect(input).toHaveFocus())

      await user.type(input, "hello")
      expect(input).toHaveValue("hello")

      await user.keyboard("{Escape}")
      await waitFor(() => expect(input).not.toBeInTheDocument())

      const restoredToggle = await settledSearchToggle()
      expect(restoredToggle).toHaveAttribute("id", "chat-search-toggle")
      await waitFor(() => expect(restoredToggle).toHaveFocus())

      await user.click(restoredToggle)
      const reopenedInput = await screen.findByRole("textbox", { name: searchName })
      await waitFor(() => expect(reopenedInput).toHaveFocus())
      expect(reopenedInput).toHaveValue("")
    }
  )

  it.each([false, true])(
    "restores focus to the toggle when closing search with its close button, reduced motion=%s",
    async (reduced) => {
      state.reduced = reduced
      const user = userEvent.setup()
      render(<Harness />, { wrapper })

      const toggle = await settledSearchToggle()
      await user.click(toggle)

      const input = await screen.findByRole("textbox", { name: searchName })
      await waitFor(() => expect(input).toHaveFocus())

      await user.click(screen.getByRole("button", { name: "common:buttons.close" }))
      const restoredToggle = await settledSearchToggle()
      await waitFor(() => expect(restoredToggle).toHaveFocus())
    }
  )

  it("keeps search open when typing a non-Escape key in the search input", async () => {
    const user = userEvent.setup()
    render(<Harness />, { wrapper })

    const toggle = await settledSearchToggle()
    await user.click(toggle)

    const input = await screen.findByRole("textbox", { name: searchName })
    await waitFor(() => expect(input).toHaveFocus())

    await user.type(input, "notes")
    expect(input).toBeInTheDocument()
    expect(input).toHaveValue("notes")
    expect(screen.queryByRole("button", { name: searchName })).toBeNull()
  })

  it("still closes the actions menu on Escape and returns focus to its toggle", async () => {
    const user = userEvent.setup()
    render(<Harness />, { wrapper })

    await settledSearchToggle()
    const menuToggle = screen.getByRole("button", { name: "messenger:chatActions" })
    expect(menuToggle).toHaveAttribute("id", "chat-menu-toggle")

    await user.click(menuToggle)
    const menuAction = await screen.findByRole("button", { name: "messenger:viewProfile" })
    expect(menuAction).toBeInTheDocument()

    await user.keyboard("{Escape}")
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "messenger:viewProfile" })
      ).not.toBeInTheDocument()
    )
    await waitFor(() => expect(menuToggle).toHaveFocus())
  })
})
