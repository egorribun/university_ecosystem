import { render, screen, fireEvent } from "@testing-library/react"
import { describe, it, expect, vi } from "vitest"
import type { ComponentProps, ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

import { MessengerSidebar } from "@/components/messenger/MessengerSidebar"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

/**
 * Wave 202 SW7 — MessengerSidebar unit tests (one of the 3 previously untested
 * messenger wrappers). Focus: the sidebar's own rendering + wiring — title,
 * new-chat button → setIsNewChatModalOpen, and the W183 SW1 client-side search
 * → filteredContacts forwarded to ContactList, plus the W184 isLoading/isError
 * pass-through. ContactList's internal behavior is covered by ContactList.test.tsx;
 * it's stubbed here (mirroring the ChatArea.test.tsx vi.importActual recipe) and
 * surfaces the props the sidebar forwards as data-attributes.
 */

const mocks = vi.hoisted(() => ({
  translation: vi.fn(),
  motion: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: (...args: unknown[]) => {
    mocks.translation(...args)
    return {
      t: (key: string, opts?: Record<string, unknown>) =>
        opts ? `${key}|${JSON.stringify(opts)}` : key,
    }
  },
}))

vi.mock("framer-motion", () => ({
  m: {
    div: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => {
      mocks.motion("div", props)
      return <div>{children}</div>
    },
    button: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => {
      const { whileHover, whileTap, ...domProps } = props
      mocks.motion("button", props)
      void whileHover
      void whileTap
      return <button {...domProps}>{children}</button>
    },
  },
}))

const { mediaQueryMock } = vi.hoisted(() => ({
  mediaQueryMock: vi.fn((_query?: string) => false),
}))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => mediaQueryMock(query),
}))

const navigateMock = vi.fn()
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
}))

vi.mock("@/components/messenger", async () => {
  const actual =
    await vi.importActual<typeof import("@/components/messenger")>("@/components/messenger")
  return {
    ...actual,
    ContactList: (props: {
      contacts?: unknown[]
      isLoading?: boolean
      isError?: boolean
      isSearchActive?: boolean
      searchQuery?: string
      onSelect?: (id: string) => void
      onClearSearch?: () => void
      onRetry?: () => void
    }) => (
      <div>
        <div
          data-testid="mock-contact-list"
          data-count={props.contacts?.length ?? 0}
          data-loading={String(!!props.isLoading)}
          data-error={String(!!props.isError)}
          data-search-active={String(!!props.isSearchActive)}
          data-search-query={props.searchQuery ?? ""}
        />
        <button type="button" onClick={() => props.onSelect?.("c2")}>
          mock-select-contact
        </button>
        <button type="button" onClick={props.onClearSearch}>
          mock-clear-search
        </button>
        <button type="button" onClick={props.onRetry}>
          mock-retry
        </button>
      </div>
    ),
  }
})

type SidebarProps = ComponentProps<typeof MessengerSidebar>

// Minimal Contact fixtures — MessengerSidebar's search filter reads only
// `name` + `lastMessage`. Cast via the production prop type (mirrors the
// ChatArea.test.tsx `as unknown as` partial-fixture pattern).
const makeContacts = (): SidebarProps["contacts"] =>
  [
    { id: "c1", name: "Alice", lastMessage: "hey there" },
    { id: "c2", name: "Bob", lastMessage: "see you soon" },
  ] as unknown as SidebarProps["contacts"]

const queryClient = new QueryClient()
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
)

const baseProps: SidebarProps = {
  isMobile: false,
  contacts: makeContacts(),
  selectedChatId: null,
  setIsNewChatModalOpen: vi.fn(),
  isLoading: false,
  isError: false,
  onRetry: vi.fn(),
}

describe("MessengerSidebar", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.translation.mockClear()
    mocks.motion.mockClear()
    mediaQueryMock.mockReturnValue(false)
  })

  it("renders the messenger title", () => {
    render(<MessengerSidebar {...baseProps} />, { wrapper })
    expect(screen.getByText("messenger:title")).toBeTruthy()
    expect(mediaQueryMock).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)")
  })

  it("opens the new-chat modal when the new-chat button is clicked", () => {
    const setIsNewChatModalOpen = vi.fn()
    render(<MessengerSidebar {...baseProps} setIsNewChatModalOpen={setIsNewChatModalOpen} />, {
      wrapper,
    })
    fireEvent.click(screen.getByRole("button", { name: "messenger:newChat" }))
    expect(setIsNewChatModalOpen).toHaveBeenCalledWith(true)
  })

  it("paints the new-chat and load-more actions with the brand foreground", () => {
    render(
      <MessengerSidebar
        {...baseProps}
        hasMoreChats
        isLoadingMoreChats
        onLoadMoreChats={vi.fn(async () => undefined)}
      />,
      { wrapper }
    )

    // --msg-sidebar-active is the active row's background (blue-50 in the light
    // theme); used as a foreground it left the new-chat icon at ~1.15:1.
    // tokenContrast.test.ts proves the brand pair in both themes.
    const newChat = screen.getByRole("button", { name: "messenger:newChat" })
    expect(newChat).not.toBeDisabled()
    expect(newChat).toHaveClass("text-brand", "bg-surface", "border", "border-border-subtle")
    expect(newChat.className).not.toContain("msg-active")
    expectBaseUtility(newChat, "color", "var(--color-brand)")
    expectBaseUtility(newChat, "background-color", "var(--color-surface)")

    const loadMore = screen.getByRole("button", {
      name: "messenger:pagination.loadingMoreChats",
    })
    expect(loadMore).toBeDisabled()
    expect(loadMore).toHaveClass("text-brand", "disabled:opacity-medium")
    expect(loadMore.className).not.toContain("msg-active")
    expectBaseUtility(loadMore, "color", "var(--color-brand)")
  })

  it("stretches the search input across the sidebar content width", () => {
    render(<MessengerSidebar {...baseProps} />, { wrapper })
    // The input itself must be full width: TextField's default leaves the
    // <input> at `w-auto` (about 20ch), short of the sidebar's right padding.
    const search = screen.getByPlaceholderText("messenger:search")
    expect(search).toHaveAttribute("id", "messenger-sidebar-search")
    expect(search).toHaveClass("w-full", "min-h-11", "py-2.5")
    expect(search).not.toHaveClass("w-auto")
    expectBaseUtility(search, "width", "100%")
    expect(search.parentElement?.parentElement).toHaveClass("w-full")
  })

  it("forwards all contacts to ContactList when search is empty", () => {
    render(<MessengerSidebar {...baseProps} />, { wrapper })
    const list = screen.getByTestId("mock-contact-list")
    expect(list.getAttribute("data-count")).toBe("2")
    expect(list.getAttribute("data-search-active")).toBe("false")
  })

  it("preserves the contacts fast path when the search is empty", () => {
    const contacts = makeContacts()
    const filterSpy = vi.spyOn(contacts, "filter")

    render(<MessengerSidebar {...baseProps} contacts={contacts} />, { wrapper })

    expect(filterSpy).not.toHaveBeenCalled()
  })

  it("filters contacts by name as the user types a search query", () => {
    render(<MessengerSidebar {...baseProps} />, { wrapper })
    fireEvent.change(screen.getByPlaceholderText("messenger:search"), {
      target: { value: "ali" },
    })
    const list = screen.getByTestId("mock-contact-list")
    expect(list.getAttribute("data-count")).toBe("1")
    expect(list.getAttribute("data-search-active")).toBe("true")
  })

  it("navigates to a selected chat and clears an active search", () => {
    render(<MessengerSidebar {...baseProps} />, { wrapper })
    fireEvent.change(screen.getByPlaceholderText("messenger:search"), {
      target: { value: "ali" },
    })
    fireEvent.click(screen.getByRole("button", { name: "mock-select-contact" }))
    expect(navigateMock).toHaveBeenCalledWith({
      to: "/messenger/$chatId",
      params: { chatId: "c2" },
      replace: false,
      state: { messengerOpenedFromList: true },
    })

    fireEvent.click(screen.getByRole("button", { name: "mock-clear-search" }))
    expect(screen.getByTestId("mock-contact-list")).toHaveAttribute("data-search-active", "false")
  })

  it("replaces the open chat when switching chats so back returns to the list", () => {
    navigateMock.mockClear()
    render(<MessengerSidebar {...baseProps} selectedChatId="c1" />, { wrapper })
    fireEvent.click(screen.getByRole("button", { name: "mock-select-contact" }))
    expect(navigateMock).toHaveBeenCalledWith({
      to: "/messenger/$chatId",
      params: { chatId: "c2" },
      replace: true,
      state: { messengerOpenedFromList: true },
    })
  })

  it("forwards loading + error flags to ContactList", () => {
    const onRetry = vi.fn()
    render(<MessengerSidebar {...baseProps} isLoading isError onRetry={onRetry} />, { wrapper })
    const list = screen.getByTestId("mock-contact-list")
    expect(list.getAttribute("data-loading")).toBe("true")
    expect(list.getAttribute("data-error")).toBe("true")
    fireEvent.click(screen.getByRole("button", { name: "mock-retry" }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it("uses reduced-motion-safe sidebar transition values on mobile", () => {
    mediaQueryMock.mockReturnValue(true)
    render(<MessengerSidebar {...baseProps} isMobile />, { wrapper })
    expect(screen.getByRole("button", { name: "messenger:newChat" })).toBeInTheDocument()
  })

  it("removes mobile slide and button transforms when reduced motion is preferred", () => {
    mediaQueryMock.mockReturnValue(true)
    render(<MessengerSidebar {...baseProps} isMobile />)

    const sidebar = mocks.motion.mock.calls.find(
      ([tag, props]) => tag === "div" && props.className?.includes("md:w-(--layout-max-sidebar)")
    )
    expect(sidebar?.[1]).toMatchObject({
      initial: undefined,
      animate: { x: 0, opacity: 1 },
      exit: undefined,
      transition: { duration: 0 },
    })
    const newChat = mocks.motion.mock.calls.find(
      ([tag, props]) => tag === "button" && props.id === "messenger-new-chat-btn"
    )
    expect(newChat?.[1]).toMatchObject({ whileHover: undefined, whileTap: undefined })
  })

  it("keeps the sidebar stationary on desktop and searches message previews", () => {
    render(<MessengerSidebar {...baseProps} isMobile={false} />)

    const sidebar = mocks.motion.mock.calls.find(
      ([tag, props]) => tag === "div" && props.className?.includes("md:w-(--layout-max-sidebar)")
    )
    expect(sidebar?.[1]).toMatchObject({
      initial: undefined,
      animate: { x: 0, opacity: 1 },
      exit: undefined,
    })

    fireEvent.change(screen.getByPlaceholderText("messenger:search"), {
      target: { value: "  SOON  " },
    })
    const list = screen.getByTestId("mock-contact-list")
    expect(list).toHaveAttribute("data-count", "1")
    expect(list).toHaveAttribute("data-search-active", "true")
    expect(list).toHaveAttribute("data-search-query", "SOON")
  })

  it("uses the exact sidebar motion contracts when reduced motion is disabled", () => {
    render(<MessengerSidebar {...baseProps} isMobile />)
    expect(mocks.translation).toHaveBeenCalledWith(["messenger", "common"])
    const sidebar = mocks.motion.mock.calls.find(
      ([tag, props]) => tag === "div" && props.className?.includes("md:w-(--layout-max-sidebar)")
    )
    expect(sidebar?.[1]).toMatchObject({
      initial: { x: -300, opacity: 0 },
      animate: { x: 0, opacity: 1 },
      exit: { x: -300, opacity: 0 },
      transition: { duration: 0.4, ease: [0.22, 1, 0.36, 1] },
    })
    // Flat sidebar: a solid surface with a 1px divider.
    expect(sidebar?.[1].className).toContain("bg-surface")
    expect(sidebar?.[1].className).toContain("border-r")
    const newChat = mocks.motion.mock.calls.find(
      ([tag, props]) => tag === "button" && props.id === "messenger-new-chat-btn"
    )
    expect(newChat?.[1]).toMatchObject({
      whileHover: { scale: 1.08 },
      whileTap: { scale: 0.94 },
    })
  })

  it("passes trimmed search text and default loading/error flags to ContactList", () => {
    const { isLoading: _loading, isError: _error, onRetry: _retry, ...withoutFlags } = baseProps
    render(<MessengerSidebar {...withoutFlags} />)
    fireEvent.change(screen.getByPlaceholderText("messenger:search"), {
      target: { value: "  soon  " },
    })
    const list = screen.getByTestId("mock-contact-list")
    expect(list).toHaveAttribute("data-search-query", "soon")
    expect(list).toHaveAttribute("data-loading", "false")
    expect(list).toHaveAttribute("data-error", "false")
  })

  it("uses animated mobile transitions while filtering valid contacts", () => {
    mediaQueryMock.mockReturnValue(false)
    render(<MessengerSidebar {...baseProps} isMobile />, { wrapper })
    fireEvent.change(screen.getByPlaceholderText("messenger:search"), {
      target: { value: "soon" },
    })
    expect(screen.getByTestId("mock-contact-list")).toHaveAttribute("data-count", "1")
  })
})
