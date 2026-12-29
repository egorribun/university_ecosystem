import type { ComponentProps, ReactNode, Ref } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { createInstance, type i18n as I18nInstance } from "i18next"
import { I18nextProvider } from "react-i18next"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat } from "@/api/chat"
import type { ChatParticipant } from "@/api/generated"
import enCommon from "@/i18n/locales/en/common.json"
import enMessenger from "@/i18n/locales/en/messenger.json"

const state = vi.hoisted(() => ({
  reduced: false,
}))

vi.mock("framer-motion", async () => {
  const React = await import("react")
  type MotionProps = { children?: ReactNode; ref?: Ref<HTMLElement>; [key: string]: unknown }
  const motionOnly = new Set(["initial", "animate", "exit", "transition", "whileHover", "whileTap"])
  const serialize = (value: unknown) => (value === undefined ? "undefined" : JSON.stringify(value))
  function Motion({ children, ref, ...props }: MotionProps) {
    const tag = typeof props["data-motion-tag"] === "string" ? props["data-motion-tag"] : "div"
    const cleaned: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(props)) {
      if (key === "data-motion-tag" || motionOnly.has(key)) continue
      cleaned[key] = value
    }
    return React.createElement(
      tag,
      {
        ...cleaned,
        ref,
        "data-motion-while-hover": serialize(props.whileHover),
        "data-motion-while-tap": serialize(props.whileTap),
      },
      children
    )
  }
  const motionComponents = new Map<string, (props: MotionProps) => ReactNode>()
  const motion = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (typeof key !== "string") return undefined

        let component = motionComponents.get(key)
        if (!component) {
          component = function MotionElement(props: MotionProps) {
            return React.createElement(Motion, { ...props, "data-motion-tag": key })
          }
          motionComponents.set(key, component)
        }
        return component
      },
    }
  )
  return {
    m: motion,
    motion,
    AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
  }
})

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => state.reduced,
}))

vi.mock("@/contexts/MessengerContext", () => ({
  useMessenger: () => ({
    getTypingUsersForChat: () => [],
    sendTyping: () => undefined,
  }),
}))

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useRouter: () => ({ history: { back: vi.fn() } }),
  useRouterState: ({
    select,
  }: {
    select: (value: { location: { state: { messengerOpenedFromList?: boolean } } }) => unknown
  }) => select({ location: { state: {} } }),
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

type ChatAreaProps = ComponentProps<typeof ChatArea>

const createParticipant = (id: string, fullName: string): ChatParticipant => ({
  id,
  full_name: fullName,
  avatar_url: "",
  email: "",
  is_active: true,
})

const createChat = (id: string, peerName: string): Chat => ({
  id,
  participants: [createParticipant("user-me", "Me"), createParticipant(`peer-${id}`, peerName)],
  unread_count: 0,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
})

const chatOne = createChat("chat-1", "Alice")
const chatTwo = createChat("chat-2", "Bob")

const createBaseProps = (overrides: Partial<ChatAreaProps> = {}): ChatAreaProps => {
  const activeChat = overrides.activeChat === undefined ? chatOne : overrides.activeChat
  return {
    isMobile: false,
    selectedChatId: activeChat ? activeChat.id : null,
    activeChat,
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
    getOtherParticipant: (chat) => chat.participants.find((member) => member.id !== "user-me"),
    presenceMap: {},
    ...overrides,
  }
}

let i18n: I18nInstance

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
)

beforeAll(async () => {
  i18n = createInstance()
  await i18n.init({
    lng: "en",
    resources: {
      en: { messenger: enMessenger, common: enCommon },
    },
    interpolation: { escapeValue: false },
  })
})

beforeEach(() => {
  state.reduced = false
})

describe("ChatArea edge cases", () => {
  it("does not focus the search toggle on initial mount", () => {
    render(<ChatArea {...createBaseProps({ activeChat: chatOne, showSearchInChat: false })} />, {
      wrapper,
    })

    expect(screen.getByRole("button", { name: "Search messages..." })).not.toHaveFocus()
  })

  it("does not focus a different chat's search toggle after closing search before remount", () => {
    const setShowSearchInChat = vi.fn()
    const setSearchQuery = vi.fn()
    const { rerender } = render(
      <ChatArea
        {...createBaseProps({
          activeChat: chatOne,
          selectedChatId: chatOne.id,
          showSearchInChat: true,
          searchQuery: "needle",
          setShowSearchInChat,
          setSearchQuery,
        })}
      />,
      { wrapper }
    )

    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    rerender(
      <ChatArea
        {...createBaseProps({
          activeChat: chatTwo,
          selectedChatId: chatTwo.id,
          showSearchInChat: false,
          setShowSearchInChat,
          setSearchQuery,
        })}
      />
    )

    expect(screen.getByRole("button", { name: "Search messages..." })).not.toHaveFocus()
  })

  it("clears pending search-toggle focus restoration after restoring focus once", () => {
    const renderWithOutside = (overrides: Partial<ChatAreaProps>) => (
      <>
        <button type="button">Outside chat</button>
        <ChatArea {...createBaseProps(overrides)} />
      </>
    )

    const { rerender } = render(
      renderWithOutside({
        activeChat: chatOne,
        selectedChatId: chatOne.id,
        showSearchInChat: true,
      }),
      { wrapper }
    )

    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    rerender(
      renderWithOutside({
        activeChat: chatOne,
        selectedChatId: chatOne.id,
        showSearchInChat: false,
      })
    )
    expect(screen.getByRole("button", { name: "Search messages..." })).toHaveFocus()

    const outside = screen.getByRole("button", { name: "Outside chat" })
    outside.focus()
    expect(outside).toHaveFocus()

    rerender(
      renderWithOutside({
        activeChat: chatTwo,
        selectedChatId: chatTwo.id,
        showSearchInChat: false,
      })
    )
    rerender(
      renderWithOutside({
        activeChat: chatOne,
        selectedChatId: chatOne.id,
        showSearchInChat: false,
      })
    )

    expect(outside).toHaveFocus()
    expect(screen.getByRole("button", { name: "Search messages..." })).not.toHaveFocus()
  })

  it("restores focus to the search toggle after switching to a different chat", () => {
    const { rerender } = render(
      <ChatArea
        {...createBaseProps({
          activeChat: chatOne,
          selectedChatId: chatOne.id,
          showSearchInChat: false,
        })}
      />,
      { wrapper }
    )

    rerender(
      <ChatArea
        {...createBaseProps({
          activeChat: chatTwo,
          selectedChatId: chatTwo.id,
          showSearchInChat: true,
        })}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    rerender(
      <ChatArea
        {...createBaseProps({
          activeChat: chatTwo,
          selectedChatId: chatTwo.id,
          showSearchInChat: false,
        })}
      />
    )

    expect(screen.getByRole("button", { name: "Search messages..." })).toHaveFocus()
  })

  it("prevents default and stops propagation for Escape in search input", () => {
    const parentKeyDown = vi.fn()
    const setShowSearchInChat = vi.fn()
    const setSearchQuery = vi.fn()
    const setShowChatMenu = vi.fn()
    const outer = document.createElement("div")
    const root = document.createElement("div")
    outer.appendChild(root)
    document.body.appendChild(outer)
    outer.addEventListener("keydown", parentKeyDown)

    try {
      render(
        <ChatArea
          {...createBaseProps({
            activeChat: chatOne,
            selectedChatId: chatOne.id,
            showSearchInChat: true,
            searchQuery: "needle",
            setShowSearchInChat,
            setSearchQuery,
            showChatMenu: true,
            setShowChatMenu,
          })}
        />,
        { container: root, wrapper }
      )

      const input = screen.getByRole("textbox", { name: "Search messages..." })
      const enterNotPrevented = fireEvent.keyDown(input, { key: "Enter" })
      expect(enterNotPrevented).toBe(true)
      expect(parentKeyDown).toHaveBeenCalledTimes(1)
      expect(setShowSearchInChat).not.toHaveBeenCalled()

      parentKeyDown.mockClear()
      const escapeNotPrevented = fireEvent.keyDown(input, { key: "Escape" })
      expect(escapeNotPrevented).toBe(false)
      expect(parentKeyDown).not.toHaveBeenCalled()
      expect(setShowChatMenu).not.toHaveBeenCalled()
      expect(setShowSearchInChat).toHaveBeenCalledWith(false)
      expect(setSearchQuery).toHaveBeenCalledWith("")
    } finally {
      outer.remove()
    }
  })

  it.each(["loading", "error", "unavailable"] as const)(
    "keeps the empty prompt when selectedChatId is null even if singleChatStatus is %s",
    (singleChatStatus) => {
      render(
        <ChatArea
          {...createBaseProps({
            isMobile: true,
            selectedChatId: null,
            activeChat: null,
            singleChatStatus,
            onRetrySingleChat: vi.fn(),
          })}
        />,
        { wrapper }
      )

      expect(
        screen.getByRole("status", { name: "Select a chat to start messaging" })
      ).toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: "Back to conversations" })
      ).not.toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
    }
  )

  it("labels the single-chat loading status with an accessible name", () => {
    render(
      <ChatArea
        {...createBaseProps({
          selectedChatId: "chat-loading",
          activeChat: null,
          singleChatStatus: "loading",
        })}
      />,
      { wrapper }
    )

    expect(screen.getByRole("status", { name: "Loading conversation…" })).toHaveAttribute(
      "aria-busy",
      "true"
    )
  })

  it("omits single-chat hover and tap motion when reduced motion is preferred", () => {
    const { rerender } = render(
      <ChatArea
        {...createBaseProps({
          isMobile: true,
          selectedChatId: "chat-error",
          activeChat: null,
          singleChatStatus: "error",
          onRetrySingleChat: vi.fn(),
        })}
      />,
      { wrapper }
    )

    const backButton = screen.getByRole("button", { name: "Back to conversations" })
    const retryButton = screen.getByRole("button", { name: "Try again" })
    expect(backButton.getAttribute("data-motion-while-tap")).not.toBe("undefined")
    expect(backButton.getAttribute("data-motion-while-tap")).not.toBe("{}")
    expect(retryButton.getAttribute("data-motion-while-hover")).not.toBe("undefined")
    expect(retryButton.getAttribute("data-motion-while-hover")).not.toBe("{}")
    expect(retryButton.getAttribute("data-motion-while-tap")).not.toBe("undefined")
    expect(retryButton.getAttribute("data-motion-while-tap")).not.toBe("{}")

    state.reduced = true
    rerender(
      <ChatArea
        {...createBaseProps({
          isMobile: true,
          selectedChatId: "chat-error",
          activeChat: null,
          singleChatStatus: "error",
          onRetrySingleChat: vi.fn(),
        })}
      />
    )

    const reducedBack = screen.getByRole("button", { name: "Back to conversations" })
    const reducedRetry = screen.getByRole("button", { name: "Try again" })
    expect(reducedBack.getAttribute("data-motion-while-tap")).toBe("undefined")
    expect(reducedRetry.getAttribute("data-motion-while-hover")).toBe("undefined")
    expect(reducedRetry.getAttribute("data-motion-while-tap")).toBe("undefined")
  })
})
