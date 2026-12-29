import { createEvent, render, screen, fireEvent, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { createElement, forwardRef, type ReactNode } from "react"

import { ContactList, getContactNavigationIndex } from "@/components/messenger/ContactList"
import { GroupAvatar } from "@/components/messenger/GroupAvatar"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

/**
 * ContactList unit tests.
 *
 * Covers regression guards for ContactList behaviour beyond
 * the existing MessengerVisuals.test.tsx (which covers populated-list render
 * + className invariants).
 *
 * In-scope:
 *  empty state when contacts.length === 0 (with + without
 *    isSearchActive).
 *  "Start new conversation" CTA fires onStartNewChat.
 *  "Clear search" CTA fires onClearSearch.
 *  Arrow Up/Down/Home/End keyboard navigation between rows.
 *  - role="status" + aria-live="polite" on empty state.
 */

const { translationMock, mediaQueryMock } = vi.hoisted(() => ({
  translationMock: vi.fn(),
  mediaQueryMock: vi.fn(),
}))

// jsdom has no scrolling layout. Model a 10-row viewport while keeping the
// component's count, stable-key and bounded-render contracts observable.
const virtualizerMock = vi.hoisted(() => ({
  startIndex: 0,
  options: undefined as
    | {
        count: number
        getItemKey: (index: number) => string | number | bigint
        estimateSize: () => number
      }
    | undefined,
  scrollToIndex: vi.fn(),
}))

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: NonNullable<typeof virtualizerMock.options>) => {
    virtualizerMock.options = options
    return {
      getVirtualItems: () =>
        Array.from(
          { length: Math.min(options.count - virtualizerMock.startIndex, 10) },
          (_, offset) => {
            const index = virtualizerMock.startIndex + offset
            return { index, key: options.getItemKey(index), start: index * options.estimateSize() }
          }
        ),
      getTotalSize: () => options.count * options.estimateSize(),
      measureElement: () => {},
      scrollToIndex: (index: number, options: { align: string }) => {
        virtualizerMock.startIndex = Math.max(index - 9, 0)
        virtualizerMock.scrollToIndex(index, options)
      },
    }
  },
}))

vi.mock("react-i18next", () => ({
  useTranslation: (...namespaces: unknown[]) => {
    translationMock(...namespaces)
    return {
      t: (key: string, opts?: Record<string, unknown>) =>
        opts ? `${key}|${JSON.stringify(opts)}` : key,
    }
  },
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw, fallback }: { alt?: string; srcRaw?: string; fallback?: string }) => (
    <img alt={alt} src={srcRaw} data-fallback={fallback} />
  ),
}))

const { mockReducedMotion } = vi.hoisted(() => ({
  mockReducedMotion: vi.fn(() => false),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    mediaQueryMock(query)
    return mockReducedMotion()
  },
}))

vi.mock("framer-motion", () => {
  const motionComponent = (Tag: "div" | "button" | "span") => {
    const Component = forwardRef<HTMLElement, Record<string, unknown> & { children?: ReactNode }>(
      ({ children, ...props }, ref) => {
        const { initial, animate, exit, transition, whileHover, whileTap, ...domProps } = props
        const motionAttrs = {
          "data-motion-initial": initial === undefined ? undefined : JSON.stringify(initial),
          "data-motion-animate": animate === undefined ? undefined : JSON.stringify(animate),
          "data-motion-exit": exit === undefined ? undefined : JSON.stringify(exit),
          "data-motion-transition":
            transition === undefined ? undefined : JSON.stringify(transition),
          "data-motion-while-hover":
            whileHover === undefined ? undefined : JSON.stringify(whileHover),
          "data-motion-while-tap": whileTap === undefined ? undefined : JSON.stringify(whileTap),
        }
        return createElement(Tag, { ...domProps, ...motionAttrs, ref }, children as ReactNode)
      }
    )
    Component.displayName = `Motion(${Tag})`
    return Component
  }

  const motionProxy = {
    div: motionComponent("div"),
    button: motionComponent("button"),
    span: motionComponent("span"),
  }

  return {
    AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
    m: motionProxy,
    motion: motionProxy,
  }
})

const queryClient = new QueryClient()

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
)

afterEach(() => {
  virtualizerMock.startIndex = 0
  virtualizerMock.scrollToIndex.mockClear()
  mockReducedMotion.mockReturnValue(false)
  translationMock.mockClear()
  mediaQueryMock.mockClear()
})

const mockContacts = [
  {
    id: "1",
    name: "Alice",
    avatar: "",
    lastMessage: "Hello",
    lastMessageTime: "12:00",
    unread: 0,
    online: true,
  },
  {
    id: "2",
    name: "Bob",
    avatar: "",
    lastMessage: "Hi there",
    lastMessageTime: "13:00",
    unread: 2,
    online: false,
  },
  {
    id: "3",
    name: "Carol",
    avatar: "",
    lastMessage: "Hey",
    lastMessageTime: "14:00",
    unread: 0,
    online: false,
  },
]

describe("ContactList — empty state", () => {
  beforeEach(() => {
    mockReducedMotion.mockReturnValue(false)
  })

  it("binds the canonical translation namespace, media query, and empty-search default", () => {
    render(<ContactList contacts={[]} selectedId={null} onSelect={() => {}} isSearchActive />, {
      wrapper,
    })

    expect(translationMock).toHaveBeenCalledWith(["messenger"])
    expect(mediaQueryMock).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)")
    expect(
      screen.getByText('messenger:noChats.searchEmpty.description|{"query":""}')
    ).toBeInTheDocument()
  })

  it("preserves the empty-state motion contract and theme tokens", () => {
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} />,
      { wrapper }
    )

    const entrance = container.querySelector("[data-motion-animate]")
    expect(entrance).toBeInTheDocument()
    expect(entrance).toHaveAttribute(
      "data-motion-initial",
      JSON.stringify({ scale: 0.92, opacity: 0, y: 8 })
    )
    expect(entrance).toHaveAttribute(
      "data-motion-transition",
      JSON.stringify({ duration: 0.45, ease: [0.22, 1, 0.36, 1] })
    )

    const iconContainer = container.querySelector(".bg-surface-hover.text-brand")
    expect(iconContainer).toHaveClass("size-16", "rounded-full")
    expect(iconContainer).not.toHaveAttribute("style")
    expect(iconContainer?.querySelector("svg")).not.toHaveAttribute("style")
    expect(entrance).toHaveAttribute(
      "data-motion-animate",
      JSON.stringify({ scale: 1, opacity: 1, y: 0 })
    )
  })

  it("omits empty-state animation objects under reduced motion while keeping the state visible", () => {
    mockReducedMotion.mockReturnValue(true)
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} />,
      { wrapper }
    )

    const animated = container.querySelector("[data-motion-animate]")
    expect(animated).not.toHaveAttribute("data-motion-initial")
    expect(animated).toHaveAttribute("data-motion-transition", JSON.stringify({ duration: 0 }))
    expect(screen.getByRole("status")).toBeInTheDocument()
  })

  it("renders no-chats empty state when contacts is empty and !isSearchActive", () => {
    render(<ContactList contacts={[]} selectedId={null} onSelect={() => {}} />, { wrapper })

    // Title key + description key visible
    expect(screen.getByText("messenger:noChats.title")).toBeTruthy()
    expect(screen.getByText("messenger:noChats.description")).toBeTruthy()
  })

  it("renders search-empty state when contacts is empty and isSearchActive", () => {
    render(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        isSearchActive
        searchQuery="qwerty"
      />,
      { wrapper }
    )

    expect(screen.getByText("messenger:noChats.searchEmpty.title")).toBeTruthy()
    // Interpolation preserved — mock serializes opts as JSON
    expect(
      screen.getByText('messenger:noChats.searchEmpty.description|{"query":"qwerty"}')
    ).toBeTruthy()
  })

  it("'Start new conversation' CTA fires onStartNewChat", () => {
    const onStartNewChat = vi.fn()
    render(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        onStartNewChat={onStartNewChat}
      />,
      { wrapper }
    )

    const cta = screen.getByRole("button", { name: /messenger:noChats.cta/ })
    fireEvent.click(cta)
    expect(onStartNewChat).toHaveBeenCalledTimes(1)
  })

  it("'Clear search' CTA fires onClearSearch (search-empty variant)", () => {
    const onClearSearch = vi.fn()
    render(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        isSearchActive
        searchQuery="qwerty"
        onClearSearch={onClearSearch}
      />,
      { wrapper }
    )

    const cta = screen.getByRole("button", {
      name: /messenger:noChats.searchEmpty.clearSearch/,
    })
    fireEvent.click(cta)
    expect(onClearSearch).toHaveBeenCalledTimes(1)
  })

  it("uses the same CTA motion contract for search-clear and start-chat actions", () => {
    const onClearSearch = vi.fn()
    const onStartNewChat = vi.fn()
    const { rerender } = render(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        isSearchActive
        onClearSearch={onClearSearch}
      />,
      { wrapper }
    )

    const clear = screen.getByRole("button", {
      name: /messenger:noChats.searchEmpty.clearSearch/,
    })
    expect(clear).toHaveAttribute("data-motion-while-hover", JSON.stringify({ scale: 1.04 }))
    expect(clear).toHaveAttribute("data-motion-while-tap", JSON.stringify({ scale: 0.96 }))

    rerender(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        onStartNewChat={onStartNewChat}
      />
    )
    const start = screen.getByRole("button", { name: /messenger:noChats.cta/ })
    expect(start).toHaveAttribute("data-motion-while-hover", JSON.stringify({ scale: 1.04 }))
    expect(start).toHaveAttribute("data-motion-while-tap", JSON.stringify({ scale: 0.96 }))
  })

  it("omits the optional empty-state callbacks when they are not provided", () => {
    const { rerender } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} />,
      { wrapper }
    )
    expect(screen.queryByRole("button")).toBeFalsy()

    rerender(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        isSearchActive
        searchQuery="missing"
      />
    )
    expect(screen.queryByRole("button")).toBeFalsy()
  })

  it("renders the animated error state without an optional retry callback", () => {
    render(<ContactList contacts={[]} selectedId={null} onSelect={() => {}} isError />, { wrapper })
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(screen.queryByRole("button")).toBeFalsy()
  })

  it("empty state has role=status + aria-live=polite", () => {
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} />,
      { wrapper }
    )

    const status = container.querySelector('[role="status"][aria-live="polite"]')
    expect(status).toBeTruthy()
  })

  it("uses reduced-motion transitions and omits the optional CTA", () => {
    mockReducedMotion.mockReturnValue(true)
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} isSearchActive />,
      { wrapper }
    )

    expect(container.querySelector('[role="status"]')).toBeTruthy()
    expect(screen.queryByRole("button")).toBeFalsy()
  })

  it("keeps reduced-motion CTAs present without hover/tap animations", () => {
    mockReducedMotion.mockReturnValue(true)
    const onRetry = vi.fn()
    const onClearSearch = vi.fn()
    const onStartNewChat = vi.fn()

    const { rerender } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} isError onRetry={onRetry} />,
      { wrapper }
    )
    fireEvent.click(screen.getByRole("button", { name: /messenger:error.retry/ }))

    rerender(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        isSearchActive
        onClearSearch={onClearSearch}
      />
    )
    fireEvent.click(
      screen.getByRole("button", { name: /messenger:noChats.searchEmpty.clearSearch/ })
    )

    rerender(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        onStartNewChat={onStartNewChat}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: /messenger:noChats.cta/ }))

    expect(onRetry).toHaveBeenCalledOnce()
    expect(onClearSearch).toHaveBeenCalledOnce()
    expect(onStartNewChat).toHaveBeenCalledOnce()
  })

  it("exposes the error motion, icon, and retry contracts when motion is enabled", () => {
    const onRetry = vi.fn()
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} isError onRetry={onRetry} />,
      { wrapper }
    )

    const panel = container.querySelector("[data-motion-animate]")
    expect(panel).toHaveAttribute(
      "data-motion-initial",
      JSON.stringify({ scale: 0.92, opacity: 0, y: 8 })
    )
    expect(panel).toHaveAttribute(
      "data-motion-animate",
      JSON.stringify({ scale: 1, opacity: 1, y: 0 })
    )
    expect(panel).toHaveAttribute(
      "data-motion-transition",
      JSON.stringify({ duration: 0.45, ease: [0.22, 1, 0.36, 1] })
    )

    const iconContainer = container.querySelector(".bg-surface-hover.text-brand")
    expect(iconContainer).toHaveClass("size-16", "rounded-full")
    expect(iconContainer).not.toHaveAttribute("style")
    expect(iconContainer?.querySelector("svg")).not.toHaveAttribute("style")

    const retry = screen.getByRole("button", { name: /messenger:error.retry/ })
    expect(retry).toHaveAttribute("data-motion-while-hover", JSON.stringify({ scale: 1.04 }))
    expect(retry).toHaveAttribute("data-motion-while-tap", JSON.stringify({ scale: 0.96 }))
  })

  it("uses a zero-duration transition for the reduced-motion error state", () => {
    mockReducedMotion.mockReturnValue(true)
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} isError />,
      { wrapper }
    )

    const panel = container.querySelector("[data-motion-animate]")
    expect(panel).toHaveAttribute("data-motion-transition", JSON.stringify({ duration: 0 }))
  })

  it("removes retry hover/tap animation objects under reduced motion", () => {
    mockReducedMotion.mockReturnValue(true)
    render(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        isError
        onRetry={() => {}}
      />,
      { wrapper }
    )

    const retry = screen.getByRole("button", { name: /messenger:error.retry/ })
    expect(retry).not.toHaveAttribute("data-motion-while-hover")
    expect(retry).not.toHaveAttribute("data-motion-while-tap")
  })
})

describe("ContactList — keyboard navigation", () => {
  it("renders a bounded number of rows for 1000 conversations", () => {
    const contacts = Array.from({ length: 1000 }, (_, index) => ({
      ...mockContacts[0]!,
      id: `conversation-${index}`,
      name: `Conversation ${index}`,
    }))

    const { container } = render(
      <ContactList contacts={contacts} selectedId={null} onSelect={() => {}} />,
      { wrapper }
    )

    expect(virtualizerMock.options?.count).toBe(1000)
    expect(virtualizerMock.options?.getItemKey(999)).toBe("conversation-999")
    expect(virtualizerMock.options?.estimateSize()).toBe(80)
    expect(
      screen.getByRole("list", { name: "messenger:aria.conversationList" })
    ).toBeInTheDocument()
    expect(screen.getAllByRole("listitem")).toHaveLength(10)
    expect(screen.getAllByRole("listitem")[0]).toHaveAttribute("aria-posinset", "1")
    expect(screen.getAllByRole("listitem")[0]).toHaveAttribute("aria-setsize", "1000")
    expect(container.querySelectorAll('[id^="messenger-contact-"]').length).toBeLessThan(30)
    expect(document.getElementById("messenger-contact-conversation-0")).toBeInTheDocument()
    expect(document.getElementById("messenger-contact-conversation-999")).not.toBeInTheDocument()
  })

  it("positions virtualized rows absolutely and leaves the bottom spacing to their wrapper", () => {
    const contacts = Array.from({ length: 51 }, (_, index) => ({
      ...mockContacts[0]!,
      id: `conversation-${index}`,
    }))

    render(<ContactList contacts={contacts} selectedId={null} onSelect={() => {}} />, { wrapper })

    const [firstItem, secondItem] = screen.getAllByRole("listitem")
    expect(firstItem).toHaveClass("absolute", "top-0", "left-0", "w-full", "pb-1")
    expect(firstItem?.style.transform).toBe("translateY(0px)")
    expect(secondItem?.style.transform).toBe("translateY(80px)")
    const row = document.getElementById("messenger-contact-conversation-0")!
    expect(row).not.toHaveClass("mb-1")
  })

  it("stacks plain rows in the normal flow with a bottom margin", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })

    for (const item of screen.getAllByRole("listitem")) {
      expect(item).not.toHaveAttribute("class")
      expect(item).not.toHaveAttribute("style")
    }
    for (const contact of mockContacts) {
      const row = document.getElementById(`messenger-contact-${contact.id}`)!
      expect(row).toHaveClass("mb-1")
    }
  })

  it("scrolls to and restores focus on a virtualized End target", () => {
    const contacts = Array.from({ length: 1000 }, (_, index) => ({
      ...mockContacts[0]!,
      id: `conversation-${index}`,
    }))
    const props = { contacts, selectedId: null, onSelect: vi.fn() }
    const { rerender } = render(<ContactList {...props} />, { wrapper })
    const first = document.getElementById("messenger-contact-conversation-0")!
    first.focus()

    fireEvent.keyDown(first, { key: "End" })
    expect(virtualizerMock.scrollToIndex).toHaveBeenCalledWith(999, { align: "auto" })

    // Real Virtual Core issues a render when its observed range changes.
    // The jsdom mock has no observer, so trigger that render explicitly.
    rerender(<ContactList {...props} selectedId="conversation-999" />)
    expect(document.activeElement).toBe(
      document.getElementById("messenger-contact-conversation-999")
    )
  })

  it("keeps pending focus until the virtualized target row is actually mounted", () => {
    const contacts = Array.from({ length: 1000 }, (_, index) => ({
      ...mockContacts[0]!,
      id: `conversation-${index}`,
    }))
    const props = { contacts, selectedId: null, onSelect: vi.fn() }
    const { rerender } = render(<ContactList {...props} />, { wrapper })
    const first = document.getElementById("messenger-contact-conversation-0")!
    first.focus()

    fireEvent.keyDown(first, { key: "End" })
    virtualizerMock.startIndex = 0
    rerender(<ContactList {...props} selectedId="not-yet-mounted" />)
    expect(document.activeElement).toBe(first)

    virtualizerMock.startIndex = 990
    rerender(<ContactList {...props} selectedId="conversation-999" />)
    expect(document.activeElement).toBe(
      document.getElementById("messenger-contact-conversation-999")
    )
  })

  it("clamps every navigation target to the contact list bounds", () => {
    expect(getContactNavigationIndex(2, "ArrowDown", 3)).toBe(2)
    expect(getContactNavigationIndex(0, "ArrowUp", 3)).toBe(0)
    expect(getContactNavigationIndex(1, "ArrowDown", 3)).toBe(2)
    expect(getContactNavigationIndex(1, "Home", 3)).toBe(0)
    expect(getContactNavigationIndex(1, "End", 3)).toBe(2)
    expect(getContactNavigationIndex(1, "PageDown", 3)).toBe(1)
  })

  it("renders unread badges without entrance motion when reduced motion is enabled", () => {
    mockReducedMotion.mockReturnValue(true)
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })

    expect(screen.getByLabelText(/messenger:aria.unread/)).toHaveTextContent("2")
  })

  it("ArrowDown focuses next contact row", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })

    const aliceRow = document.getElementById("messenger-contact-1")!
    const bobRow = document.getElementById("messenger-contact-2")!

    aliceRow.focus()
    expect(document.activeElement).toBe(aliceRow)

    fireEvent.keyDown(aliceRow, { key: "ArrowDown" })
    expect(document.activeElement).toBe(bobRow)
  })

  it("ArrowUp focuses previous contact row", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })

    const bobRow = document.getElementById("messenger-contact-2")!
    const aliceRow = document.getElementById("messenger-contact-1")!

    bobRow.focus()
    fireEvent.keyDown(bobRow, { key: "ArrowUp" })
    expect(document.activeElement).toBe(aliceRow)
  })

  it("ArrowUp from the last contact focuses the immediate predecessor", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })

    const carolRow = document.getElementById("messenger-contact-3")!
    const bobRow = document.getElementById("messenger-contact-2")!
    carolRow.focus()
    fireEvent.keyDown(carolRow, { key: "ArrowUp" })
    expect(document.activeElement).toBe(bobRow)
  })

  it("Home jumps focus to first contact", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })

    const carolRow = document.getElementById("messenger-contact-3")!
    const aliceRow = document.getElementById("messenger-contact-1")!

    carolRow.focus()
    fireEvent.keyDown(carolRow, { key: "Home" })
    expect(document.activeElement).toBe(aliceRow)
  })

  it("End jumps focus to last contact", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })

    const aliceRow = document.getElementById("messenger-contact-1")!
    const carolRow = document.getElementById("messenger-contact-3")!

    aliceRow.focus()
    fireEvent.keyDown(aliceRow, { key: "End" })
    expect(document.activeElement).toBe(carolRow)
  })

  it("leaves focus unchanged for an unrelated key", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })
    const aliceRow = document.getElementById("messenger-contact-1")!
    aliceRow.focus()

    fireEvent.keyDown(aliceRow, { key: "PageDown" })

    expect(document.activeElement).toBe(aliceRow)
  })

  it("does not consume unrelated key events", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })
    const aliceRow = document.getElementById("messenger-contact-1")!
    aliceRow.focus()
    const event = createEvent.keyDown(aliceRow, {
      key: "PageDown",
      bubbles: true,
      cancelable: true,
    })

    fireEvent(aliceRow, event)

    expect(event.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(aliceRow)
  })

  it("ArrowDown at last contact does NOT wrap around (Slack-style)", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })

    const carolRow = document.getElementById("messenger-contact-3")!

    carolRow.focus()
    fireEvent.keyDown(carolRow, { key: "ArrowDown" })
    expect(document.activeElement).toBe(carolRow) // stays on last
  })

  it("ArrowUp at first contact does NOT wrap around", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })

    const aliceRow = document.getElementById("messenger-contact-1")!

    aliceRow.focus()
    fireEvent.keyDown(aliceRow, { key: "ArrowUp" })
    expect(document.activeElement).toBe(aliceRow) // stays on first
  })

  it("Enter on a contact row fires onSelect", () => {
    const onSelect = vi.fn()
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={onSelect} />, {
      wrapper,
    })

    const bobRow = document.getElementById("messenger-contact-2")!

    fireEvent.keyDown(bobRow, { key: "Enter" })
    expect(onSelect).toHaveBeenCalledWith("2")
  })

  it("supports Space activation and clamps keyboard navigation to list bounds", () => {
    const onSelect = vi.fn()
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={onSelect} />, {
      wrapper,
    })

    const bobRow = document.getElementById("messenger-contact-2")!
    fireEvent.keyDown(bobRow, { key: " " })
    expect(onSelect).toHaveBeenCalledWith("2")

    const carolRow = document.getElementById("messenger-contact-3")!
    carolRow.focus()
    fireEvent.keyDown(carolRow, { key: "ArrowDown" })
    expect(document.activeElement).toBe(carolRow)
  })
})

describe("ContactList — skeleton + error states", () => {
  beforeEach(() => {
    mockReducedMotion.mockReturnValue(false)
  })

  it("renders 6 skeleton rows when isLoading=true (role=status + aria-live)", () => {
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} isLoading />,
      { wrapper }
    )

    // role="status" + aria-live="polite" + i18n aria-label
    const statusEl = container.querySelector('[role="status"][aria-live="polite"]')
    expect(statusEl).toBeTruthy()
    expect(statusEl?.getAttribute("aria-label")).toBe("messenger:loading.contacts")

    // 6 skeleton rows per SKELETON_ROW_COUNT (each row has avatar circle + 2 text lines)
    const avatarSkeletons = container.querySelectorAll(".animate-pulse.size-12.rounded-full")
    expect(avatarSkeletons.length).toBe(6)

    // Each row has 2 text-line skeletons (title + subtitle) → 12 total flat pulse lines
    const titleSkeletons = container.querySelectorAll<HTMLDivElement>(".animate-pulse.h-3\\.5")
    const subtitleSkeletons = container.querySelectorAll<HTMLDivElement>(".animate-pulse.h-3")
    expect(titleSkeletons.length).toBe(6)
    expect(subtitleSkeletons.length).toBe(6)
    for (const skeleton of container.querySelectorAll(".animate-pulse")) {
      expect(skeleton).toHaveClass("bg-surface-hover", "motion-reduce:animate-none")
    }
    expect(container.querySelector(".messenger-skeleton")).toBeNull()
  })

  it("skeleton width jitter follows deterministic formulas", () => {
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} isLoading />,
      { wrapper }
    )

    // Title line: 65 + ((idx * 11) % 25)%
    const titleSkeletons = container.querySelectorAll<HTMLDivElement>(".animate-pulse.h-3\\.5")
    titleSkeletons.forEach((el, idx) => {
      const expectedTitleWidth = 65 + ((idx * 11) % 25)
      expect(el.style.width).toBe(`${expectedTitleWidth}%`)
    })

    // Subtitle line: 45 + ((idx * 7) % 35)%
    const subtitleSkeletons = container.querySelectorAll<HTMLDivElement>(".animate-pulse.h-3")
    subtitleSkeletons.forEach((el, idx) => {
      const expectedSubtitleWidth = 45 + ((idx * 7) % 35)
      expect(el.style.width).toBe(`${expectedSubtitleWidth}%`)
    })
  })

  it("renders TriangleAlert + role=alert + Retry CTA when isError=true", () => {
    const onRetry = vi.fn()
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} isError onRetry={onRetry} />,
      { wrapper }
    )

    // role="alert" + aria-live="assertive" on error wrapper
    const alertEl = container.querySelector('[role="alert"][aria-live="assertive"]')
    expect(alertEl).toBeTruthy()

    // Error i18n keys present
    expect(screen.getByText("messenger:error.failedToLoadChats")).toBeTruthy()
    expect(screen.getByText("messenger:error.failedToLoadChatsHint")).toBeTruthy()

    // Retry CTA button present with i18n label
    const retryBtn = screen.getByRole("button", { name: /messenger:error.retry/ })
    expect(retryBtn).toBeTruthy()
  })

  it("Retry CTA fires onRetry callback on click", () => {
    const onRetry = vi.fn()
    render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} isError onRetry={onRetry} />,
      { wrapper }
    )

    const retryBtn = screen.getByRole("button", { name: /messenger:error.retry/ })
    fireEvent.click(retryBtn)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("branch order: isLoading takes priority over isError + empty contacts", () => {
    // When BOTH isLoading=true AND isError=true, the isLoading branch fires first
    // (code order at ContactList.tsx:117 vs :155). This matches ChatWindow's
    // priority (test "isError takes priority over isLoading" — different
    // priority because ChatWindow checks isError FIRST, ContactList checks
    // isLoading FIRST). Document the actual order via empirical test.
    const { container } = render(
      <ContactList
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        isLoading
        isError
        onRetry={() => {}}
      />,
      { wrapper }
    )

    // Skeleton branch fires (isLoading checked FIRST in ContactList)
    expect(container.querySelector('[role="status"][aria-live="polite"]')).toBeTruthy()
    expect(container.querySelectorAll(".animate-pulse.size-12").length).toBe(6)

    // Error branch does NOT fire
    expect(container.querySelector('[role="alert"]')).toBeFalsy()
    expect(screen.queryByText("messenger:error.failedToLoadChats")).toBeFalsy()
  })

  it("renders the reduced-motion error branch without a retry callback", () => {
    mockReducedMotion.mockReturnValue(true)
    const { container } = render(
      <ContactList contacts={[]} selectedId={null} onSelect={() => {}} isError />,
      { wrapper }
    )

    expect(container.querySelector('[role="alert"]')).toBeTruthy()
    expect(screen.queryByRole("button")).toBeFalsy()
  })
})

describe("ContactList — populated contacts", () => {
  beforeEach(() => {
    mockReducedMotion.mockReturnValue(false)
  })

  it("renders active group rows and handles click and Space activation", () => {
    const onSelect = vi.fn()
    render(
      <ContactList
        contacts={[{ ...mockContacts[1]!, isGroup: true, memberCount: 4, unread: 120 }]}
        selectedId="2"
        onSelect={onSelect}
      />,
      { wrapper }
    )

    const row = document.getElementById("messenger-contact-2")!
    expect(row).toHaveAttribute("aria-current", "true")
    expect(screen.getByLabelText('messenger:aria.unread|{"count":120}')).toHaveTextContent("99+")
    fireEvent.click(row)
    fireEvent.keyDown(row, { key: " " })
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(screen.queryByAltText("Bob")).toBeFalsy()
  })

  it("renders a flat, theme-token group avatar with custom sizing", () => {
    const { container } = render(<GroupAvatar className="size-14" iconSize={28} />)

    const avatar = container.firstElementChild
    expect(avatar).toHaveClass(
      "size-14",
      "rounded-full",
      "flex",
      "items-center",
      "bg-surface-hover",
      "text-brand"
    )
    expect(avatar).toHaveAttribute("aria-hidden", "true")
    expect(avatar).not.toHaveAttribute("style")
    expect(avatar).not.toHaveClass("shadow-sm")
    const icon = avatar?.querySelector("svg")
    expect(icon).toHaveAttribute("width", "28")
    expect(icon).toHaveAttribute("height", "28")
    expect(icon).not.toHaveClass("text-(--color-white)")
  })

  it("uses the documented compact defaults for a standalone group avatar", () => {
    const { container } = render(<GroupAvatar />)
    const avatar = container.firstElementChild!
    const icon = avatar.querySelector("svg")!
    expect(avatar).toHaveClass("w-12", "h-12")
    expect(icon).toHaveAttribute("width", "22")
    expect(icon).toHaveAttribute("height", "22")
  })

  it("names a row once and shows a truncated name in full on hover", () => {
    const longName = "Konstantin Konstantinopolsky-Magnificent Alexandrovich von Strudelberger"
    render(
      <ContactList
        contacts={[{ ...mockContacts[0]!, name: longName, avatar: "alice.jpg", unread: 0 }]}
        selectedId={null}
        onSelect={() => {}}
      />,
      { wrapper }
    )

    const row = document.getElementById(`messenger-contact-${mockContacts[0]!.id}`)!
    // The photo is decorative beside the visible name, so the name is read once.
    expect(row.querySelector("img")).toHaveAttribute("alt", "")
    expect(row).toHaveAccessibleName(new RegExp(`^${longName}`, "u"))
    expect(row).not.toHaveAccessibleName(new RegExp(`${longName}.*${longName}`, "u"))
    expect(screen.getByRole("heading", { name: longName })).toHaveAttribute("title", longName)
  })

  it("renders DM avatar fallback, presence, unread boundary and active styling", () => {
    render(
      <ContactList
        contacts={[
          { ...mockContacts[0]!, avatar: "alice.jpg", unread: 0, online: true },
          { ...mockContacts[1]!, avatar: "", unread: 99, online: false },
          { ...mockContacts[2]!, avatar: "", unread: 100, online: false },
        ]}
        selectedId="1"
        onSelect={() => {}}
      />,
      { wrapper }
    )

    const alice = document.getElementById("messenger-contact-1")!
    const bob = document.getElementById("messenger-contact-2")!
    expect(alice).toHaveAttribute("aria-current", "true")
    expect(alice).toHaveClass("bg-brand-subtle-bg")
    expect(alice).not.toHaveClass("hover:bg-surface-hover")
    expect(alice.querySelector("img")).toHaveAttribute("src", "alice.jpg")
    expect(alice.querySelector(".bg-msg-online")).toHaveClass("rounded-full", "border-surface")
    expect(alice.querySelector('[aria-label*="unread"]')).not.toBeInTheDocument()

    expect(bob.querySelector("img")).toHaveAttribute("src", "/fallbacks/default_avatar.png")
    expect(bob.querySelector(".bg-msg-online")).not.toBeInTheDocument()
    expect(screen.getByLabelText('messenger:aria.unread|{"count":99}')).toHaveTextContent(/^99$/)
    expect(screen.getByLabelText('messenger:aria.unread|{"count":99}')).toHaveClass(
      "bg-brand",
      "text-inverse-text",
      "font-semibold"
    )
    expect(screen.getByLabelText('messenger:aria.unread|{"count":100}')).toHaveTextContent("99+")
  })

  it("keeps non-active row semantics, focus ring, row motion, and unread entrance exact", () => {
    render(
      <ContactList
        contacts={[
          { ...mockContacts[0]!, unread: 0 },
          { ...mockContacts[1]!, unread: 2 },
        ]}
        selectedId="1"
        onSelect={() => {}}
      />,
      { wrapper }
    )

    const active = document.getElementById("messenger-contact-1")!
    const inactive = document.getElementById("messenger-contact-2")!
    expect(active).toHaveClass("bg-brand-subtle-bg", "focus-visible:ring-2")
    expect(inactive).toHaveClass("hover:bg-surface-hover", "focus-visible:ring-2")
    expect(inactive).not.toHaveClass("bg-brand-subtle-bg")
    expect(inactive).not.toHaveAttribute("aria-current")
    expect(inactive).toHaveAttribute("data-motion-while-hover", JSON.stringify({ x: 4 }))
    expect(inactive).toHaveAttribute("data-motion-while-tap", JSON.stringify({ scale: 0.98 }))

    const unread = screen.getByLabelText('messenger:aria.unread|{"count":2}')
    expect(unread).toHaveAttribute("data-motion-initial", JSON.stringify({ scale: 0 }))
    expect(unread).toHaveAttribute("data-motion-animate", JSON.stringify({ scale: 1 }))
    expect(unread).not.toHaveAttribute("data-motion-transition")
  })

  it("disables contact-row and unread entrance motion under reduced motion", () => {
    mockReducedMotion.mockReturnValue(true)
    render(<ContactList contacts={mockContacts} selectedId="1" onSelect={() => {}} />, {
      wrapper,
    })

    const row = document.getElementById("messenger-contact-2")!
    expect(row).not.toHaveAttribute("data-motion-while-hover")
    expect(row).not.toHaveAttribute("data-motion-while-tap")
    const unread = screen.getByLabelText('messenger:aria.unread|{"count":2}')
    expect(unread).toHaveAttribute("data-motion-initial", "false")
    expect(unread).toHaveAttribute("data-motion-transition", JSON.stringify({ duration: 0 }))
  })

  it("uses the current row as a safe fallback when a keyboard target is missing", () => {
    const contacts = [mockContacts[0]!, mockContacts[1]!]
    render(<ContactList contacts={contacts} selectedId={null} onSelect={() => {}} />, { wrapper })
    const firstRow = document.getElementById("messenger-contact-1")!
    firstRow.focus()

    fireEvent.keyDown(firstRow, { key: "ArrowUp" })
    expect(document.activeElement).toBe(firstRow)
  })

  it("keeps focus on the current row when the target data or DOM node disappears", () => {
    const contacts = [mockContacts[0]!, mockContacts[1]!]
    render(<ContactList contacts={contacts} selectedId={null} onSelect={() => {}} />, { wrapper })
    const firstRow = document.getElementById("messenger-contact-1")!
    firstRow.focus()

    // A concurrent list update can remove the target DOM node before the
    // keyboard event is delivered; the current row is the safe focus fallback.
    document.getElementById("messenger-contact-2")?.remove()
    fireEvent.keyDown(firstRow, { key: "ArrowDown" })
    expect(document.activeElement).toBe(firstRow)

    // The same race can leave a sparse snapshot while the old event handler is
    // still alive. Keep the navigation operation total for that malformed
    // transient input as well.
    ;(contacts as unknown as Array<unknown>)[1] = undefined
    fireEvent.keyDown(firstRow, { key: "ArrowDown" })
    expect(document.activeElement).toBe(firstRow)
  })

  it("clamps keyboard navigation at both list boundaries", () => {
    const contacts = [mockContacts[0]!, mockContacts[1]!]
    render(<ContactList contacts={contacts} selectedId={null} onSelect={() => {}} />, { wrapper })

    const firstRow = document.getElementById("messenger-contact-1")!
    const lastRow = document.getElementById("messenger-contact-2")!

    lastRow.focus()
    fireEvent.keyDown(lastRow, { key: "ArrowDown" })
    expect(document.activeElement).toBe(lastRow)

    firstRow.focus()
    fireEvent.keyDown(firstRow, { key: "ArrowUp" })
    expect(document.activeElement).toBe(firstRow)
  })

  it("consumes activation and navigation keys so the page does not scroll", () => {
    render(<ContactList contacts={mockContacts} selectedId={null} onSelect={() => {}} />, {
      wrapper,
    })
    const bobRow = document.getElementById("messenger-contact-2")!

    expect(fireEvent.keyDown(bobRow, { key: " " })).toBe(false)
    expect(fireEvent.keyDown(bobRow, { key: "Enter" })).toBe(false)
    expect(fireEvent.keyDown(bobRow, { key: "ArrowDown" })).toBe(false)
    expect(fireEvent.keyDown(bobRow, { key: "End" })).toBe(false)
  })

  it("keeps non-virtualized list items owned by the list", () => {
    const contacts = [mockContacts[0]!, mockContacts[1]!]
    render(<ContactList contacts={contacts} selectedId={null} onSelect={() => {}} />, { wrapper })

    const list = screen.getByRole("list")
    const items = within(list).getAllByRole("listitem")
    expect(items.length).toBeGreaterThan(0)
    for (const item of items) {
      const parent = item.parentElement
      const isDirectChild = parent === list
      const isPresentationalWrapperChild =
        parent !== null &&
        ["presentation", "none"].includes(parent.getAttribute("role") ?? "") &&
        parent.parentElement === list
      expect(isDirectChild || isPresentationalWrapperChild).toBe(true)
    }
  })

  it("keeps virtualized list items owned by the list", () => {
    // Above the 50-contact virtualization threshold so virtualized rendering is active.
    const contacts = Array.from({ length: 51 }, (_, index) => ({
      ...mockContacts[0]!,
      id: `conversation-${index}`,
      name: `Conversation ${index}`,
    }))
    render(<ContactList contacts={contacts} selectedId={null} onSelect={() => {}} />, { wrapper })

    const list = screen.getByRole("list")
    const items = within(list).getAllByRole("listitem")
    expect(items.length).toBeGreaterThan(0)
    expect(items.length).toBeLessThan(contacts.length)
    for (const item of items) {
      const parent = item.parentElement
      const isDirectChild = parent === list
      const isPresentationalWrapperChild =
        parent !== null &&
        ["presentation", "none"].includes(parent.getAttribute("role") ?? "") &&
        parent.parentElement === list
      expect(isDirectChild || isPresentationalWrapperChild).toBe(true)
    }
  })
})
