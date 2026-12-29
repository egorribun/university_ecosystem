import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message } from "@/components/messenger/types"
import i18n from "@/i18n/config"

const virtualizerMocks = vi.hoisted(() => ({
  scrollToIndex: vi.fn(),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => false,
}))

vi.mock("@/hooks/useDebounced", () => ({
  useDebounced: <T,>(value: T) => value,
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => (
    <img alt={alt ?? ""} src={srcRaw} />
  ),
}))

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({
    count,
    getItemKey,
  }: {
    count: number
    getItemKey?: (index: number) => string | number | bigint
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        key: getItemKey ? getItemKey(index) : index,
        index,
        start: index * 80,
        end: (index + 1) * 80,
        size: 80,
        lane: 0,
      })),
    getTotalSize: () => count * 80,
    measureElement: () => undefined,
    scrollToIndex: virtualizerMocks.scrollToIndex,
  }),
}))

import { ChatWindow } from "@/components/messenger/ChatWindow"

class ControlledResizeObserver implements ResizeObserver {
  static instances: ControlledResizeObserver[] = []
  private readonly callback: ResizeObserverCallback
  private observedTarget: Element | null = null

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    ControlledResizeObserver.instances.push(this)
  }

  observe(target: Element): void {
    this.observedTarget = target
  }

  unobserve(target: Element): void {
    if (this.observedTarget === target) {
      this.observedTarget = null
    }
  }

  disconnect(): void {
    this.observedTarget = null
  }

  trigger(): void {
    if (this.observedTarget === null) return
    this.callback([], this)
  }

  static triggerAll(): void {
    for (const instance of ControlledResizeObserver.instances) {
      instance.trigger()
    }
  }

  static reset(): void {
    ControlledResizeObserver.instances = []
  }
}

const createWrapper = () => {
  const queryClient = new QueryClient()
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
  }
}

const createMessage = (overrides: Partial<Message> & Pick<Message, "id" | "text">): Message => ({
  senderId: "user-peer",
  senderName: "Alice",
  senderAvatar: "",
  timestamp: "12:00",
  isMe: false,
  ...overrides,
})

const history: Message[] = [
  createMessage({ id: "m-0", text: "already read" }),
  createMessage({ id: "m-1", text: "first unread" }),
  createMessage({ id: "m-2", text: "second unread" }),
]

const jumpTo = (index: number, align: "start" | "end") =>
  [index, expect.objectContaining({ align })] as const

const AT_END = jumpTo(history.length - 1, "end")

beforeEach(() => {
  virtualizerMocks.scrollToIndex.mockReset()
  ControlledResizeObserver.reset()
  vi.stubGlobal("ResizeObserver", ControlledResizeObserver)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("ChatWindow scroll behavior and unread divider positioning", () => {
  it.each(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "])(
    "preserves reader position after %j key scroll while unread divider is pending",
    (key) => {
      const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
        wrapper: createWrapper(),
      })

      fireEvent.keyDown(screen.getByRole("log", { name: "Chat messages" }), { key })
      rerender(<ChatWindow messages={history} firstUnreadMessageId="m-1" />)

      expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])
    }
  )

  it("does not jump to a newly resolved unread divider while message search is active", () => {
    const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
      wrapper: createWrapper(),
    })

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} unreadDividerPending searchQuery="unread" />)
    rerender(<ChatWindow messages={history} firstUnreadMessageId="m-1" searchQuery="unread" />)

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])
    expect(screen.queryByRole("separator", { name: "Unread messages" })).toBeNull()
  })

  it("opens at the unread divider when index 0 is unread", () => {
    render(<ChatWindow messages={history} firstUnreadMessageId="m-0" />, {
      wrapper: createWrapper(),
    })

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([jumpTo(0, "start")])
    expect(screen.getByRole("separator", { name: "Unread messages" })).toBeInTheDocument()
  })

  it.each([
    ["the unread divider", { firstUnreadMessageId: "m-1" }],
    ["the latest message", {}],
  ])("opens a chat at %s without scroll animation", (_target, props) => {
    render(<ChatWindow messages={history} {...props} />, { wrapper: createWrapper() })

    const calls = virtualizerMocks.scrollToIndex.mock.calls
    expect(calls).toHaveLength(1)
    expect(calls[0]?.[1]).not.toEqual(expect.objectContaining({ behavior: "smooth" }))
  })

  it("moves to a deferred unread divider at index 0 once resolved", () => {
    const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
      wrapper: createWrapper(),
    })

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} firstUnreadMessageId="m-0" />)

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END, jumpTo(0, "start")])
  })

  it("renders cleanly when ResizeObserver is undefined", () => {
    vi.stubGlobal("ResizeObserver", undefined)

    render(<ChatWindow messages={history} />, { wrapper: createWrapper() })

    expect(screen.getByRole("log", { name: "Chat messages" })).toBeInTheDocument()
    expect(screen.getByText("first unread")).toBeInTheDocument()
  })

  it("re-pins on container shrink at the exact 48px bottom threshold, ignores equal or growing resizes, and observes the list after loading completes", () => {
    const { rerender } = render(<ChatWindow messages={[]} isLoading />, {
      wrapper: createWrapper(),
    })
    expect(screen.getByRole("status", { name: "Loading messages…" })).toBeInTheDocument()

    rerender(<ChatWindow messages={history} isLoading={false} />)
    const log = screen.getByRole("log", { name: "Chat messages" })
    const box = { scrollHeight: 1000, clientHeight: 500, scrollTop: 452 }
    Object.defineProperty(log, "scrollHeight", {
      get: () => box.scrollHeight,
      configurable: true,
    })
    Object.defineProperty(log, "clientHeight", {
      get: () => box.clientHeight,
      configurable: true,
    })
    Object.defineProperty(log, "scrollTop", {
      get: () => box.scrollTop,
      set: (value: number) => {
        box.scrollTop = value
      },
      configurable: true,
    })

    // Distance from bottom is exactly 48px (1000 - 452 - 500).
    fireEvent.scroll(log)
    ControlledResizeObserver.triggerAll()
    expect(box.scrollTop).toBe(452)

    // Equal height (500 -> 500) must not force scrollTop.
    ControlledResizeObserver.triggerAll()
    expect(box.scrollTop).toBe(452)

    // Growing height (500 -> 600) must not force scrollTop.
    box.clientHeight = 600
    ControlledResizeObserver.triggerAll()
    expect(box.scrollTop).toBe(452)

    // Shrinking height (600 -> 400) while at the 48px threshold re-pins to the end.
    box.clientHeight = 400
    ControlledResizeObserver.triggerAll()
    expect(box.scrollTop).toBe(1000)

    // Distance from bottom of 49px (1000 - 451 - 500) is past the bottom threshold.
    box.clientHeight = 500
    ControlledResizeObserver.triggerAll()
    box.scrollTop = 451
    fireEvent.scroll(log)
    box.clientHeight = 400
    ControlledResizeObserver.triggerAll()
    expect(box.scrollTop).toBe(451)
  })

  it("detaches the resize scroll listener from the log on unmount", () => {
    const { unmount } = render(<ChatWindow messages={history} />, { wrapper: createWrapper() })
    const log = screen.getByRole("log", { name: "Chat messages" })

    const readScrollHeight = vi.fn(() => 1000)
    Object.defineProperty(log, "scrollHeight", {
      get: readScrollHeight,
      configurable: true,
    })

    unmount()
    readScrollHeight.mockClear()
    fireEvent.scroll(log)
    expect(readScrollHeight).not.toHaveBeenCalled()
  })

  it.each(["wheel", "touchmove"] as const)(
    "detaches reader %s listener from the previous log element during reload",
    (eventType) => {
      const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
        wrapper: createWrapper(),
      })
      const firstLog = screen.getByRole("log", { name: "Chat messages" })

      rerender(<ChatWindow messages={history} isLoading unreadDividerPending />)
      rerender(<ChatWindow messages={history} isLoading={false} unreadDividerPending />)
      expect(screen.getByRole("log", { name: "Chat messages" })).not.toBe(firstLog)

      if (eventType === "wheel") {
        fireEvent.wheel(firstLog)
      } else {
        fireEvent.touchMove(firstLog)
      }

      rerender(<ChatWindow messages={history} isLoading={false} firstUnreadMessageId="m-1" />)
      expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([
        AT_END,
        AT_END,
        jumpTo(1, "start"),
      ])
    }
  )

  it("reattaches reader scroll listeners after loading finishes so wheel scrolling keeps reader position", () => {
    const { rerender } = render(<ChatWindow messages={[]} isLoading unreadDividerPending />, {
      wrapper: createWrapper(),
    })

    rerender(<ChatWindow messages={history} isLoading={false} unreadDividerPending />)
    fireEvent.wheel(screen.getByRole("log", { name: "Chat messages" }))
    rerender(<ChatWindow messages={history} isLoading={false} firstUnreadMessageId="m-1" />)

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])
  })
})
