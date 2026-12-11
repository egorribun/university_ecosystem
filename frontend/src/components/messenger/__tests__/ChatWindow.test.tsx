import { render, screen, fireEvent, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react"

import { ChatWindow } from "@/components/messenger/ChatWindow"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { Message } from "@/components/messenger/types"

/**
 * Wave 185 SW2 (Path F1) — ChatWindow unit tests for W184 SW1-SW3 render paths.
 *
 * Closes W184 §Honesty test coverage deferral. W183 SW8-SW13 baseline coverage
 * (~80 tests across 6 messenger test files) covered the existing render
 * surface BEFORE W184 added 3 new render paths (search-filter + skeleton +
 * error-state). This file fills that gap.
 *
 * In-scope:
 *  - W184 SW1 search-filter (4 tests): filteredMessages substring filter,
 *    debounce via useDebounced "search" preset 200ms, search-empty render
 *    with SearchX + Clear-search CTA, search query interpolation.
 *  - W184 SW2 loading skeleton (3 tests): 6 alternating left/right bubbles,
 *    deterministic width-jitter `45 + ((idx * 13) % 35)`, skeleton NOT
 *    renders when isLoading=false.
 *  - W184 SW3 error-state (3 tests): TriangleAlert + Retry CTA + role=alert,
 *    Retry callback fires, branch order (error BEFORE no-messages-yet).
 *  - Branch order priority (2 tests): isError takes priority over isLoading
 *    + isLoading takes priority over no-messages-yet.
 *  - Baseline ARIA (2 tests): role="log" + aria-live="polite" on virtualized
 *    list, aria-label from i18n.
 */

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, className }: { alt?: string; className?: string }) => (
    <img alt={alt} className={className} />
  ),
}))

type MotionFields = {
  initial?: unknown
  animate?: unknown
  transition?: unknown
}

type MotionDivProps = HTMLAttributes<HTMLDivElement> & MotionFields

type MotionButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
  MotionFields & {
    whileHover?: unknown
    whileTap?: unknown
  }

const motionMocks = vi.hoisted(() => ({
  divInitials: [] as unknown[],
  buttonAriaLabels: [] as Array<string | undefined>,
}))

// Keep motion deterministic in jsdom and retain the transient `initial` values
// from both renders around an append effect. The final DOM alone cannot expose
// whether only the appended row received an entrance animation before the
// animation boundary advanced.
vi.mock("framer-motion", () => ({
  m: {
    div: ({ initial, animate, transition, ...props }: MotionDivProps) => {
      motionMocks.divInitials.push(initial)
      void animate
      void transition
      return <div {...props} />
    },
    button: ({
      initial,
      animate,
      transition,
      whileHover,
      whileTap,
      ...props
    }: MotionButtonProps) => {
      motionMocks.buttonAriaLabels.push(
        typeof props["aria-label"] === "string" ? props["aria-label"] : undefined
      )
      void initial
      void animate
      void transition
      void whileHover
      void whileTap
      return <button {...props} />
    },
  },
}))

const hookMocks = vi.hoisted(() => ({
  useDebounced: vi.fn((value: unknown) => value),
  useMediaQuery: vi.fn(() => false),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: hookMocks.useMediaQuery,
}))

// Wave 185 SW2 — mock useDebounced to be a pass-through so search-filter
// tests don't need fake timers + 200ms advance to trigger the debounce
// boundary. ChatWindow's filteredMessages useMemo depends on the debounced
// value, not the raw searchQuery, so mocking the hook to return value
// immediately exercises the filter logic without timing concerns.
vi.mock("@/hooks/useDebounced", () => ({
  useDebounced: hookMocks.useDebounced,
}))

// Wave 185 SW2 — mock useVirtualizer to render all rows. In jsdom the
// container has scrollHeight=0 (no real layout), so the real virtualizer
// returns empty virtualItems → message text doesn't render → text-content
// assertions fail. Mock returns all rows as if container had unlimited
// height. This lets us assert ACTUAL rendered text for filter verification.
const virtualizerMock = vi.hoisted(() => ({
  options: undefined as
    | {
        count: number
        getScrollElement?: () => HTMLElement | null
        estimateSize?: () => number
        getItemKey?: (index: number) => string | number | bigint
        anchorTo?: "start" | "end"
        followOnAppend?: boolean | "auto" | "smooth" | "instant"
        scrollEndThreshold?: number
      }
    | undefined,
  scrollToIndex: vi.fn(),
  scrollToEnd: vi.fn(),
}))

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: NonNullable<typeof virtualizerMock.options>) => {
    virtualizerMock.options = options
    return {
      getVirtualItems: () =>
        Array.from({ length: options.count }, (_, idx) => ({
          key: options.getItemKey?.(idx) ?? idx,
          index: idx,
          start: idx * 80,
          end: (idx + 1) * 80,
          size: 80,
          lane: 0,
        })),
      getTotalSize: () => options.count * 80,
      measureElement: () => {},
      scrollToIndex: virtualizerMock.scrollToIndex,
      scrollToEnd: virtualizerMock.scrollToEnd,
      isAtEnd: () => false,
      getDistanceFromEnd: () => 500,
    }
  },
}))

const queryClient = new QueryClient()

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
)

const makeMessage = (overrides: Partial<Message> & Pick<Message, "id" | "text">): Message => ({
  senderId: "user-1",
  senderName: "Alice",
  senderAvatar: "",
  timestamp: "12:00",
  isMe: false,
  ...overrides,
})

const mockMessages: Message[] = [
  makeMessage({ id: "1", text: "Hello world", senderName: "Alice" }),
  makeMessage({ id: "2", text: "Good morning everyone", senderName: "Bob" }),
  makeMessage({ id: "3", text: "Have a nice day", senderName: "Carol" }),
]

beforeEach(() => {
  hookMocks.useDebounced.mockClear()
  hookMocks.useMediaQuery.mockClear()
  motionMocks.divInitials.length = 0
  motionMocks.buttonAriaLabels.length = 0
  virtualizerMock.options = undefined
  virtualizerMock.scrollToIndex.mockReset()
  virtualizerMock.scrollToEnd.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ChatWindow — the latest message stays in view when the list shrinks", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const renderMeasuredLog = () => {
    let notifyResize: () => void = () => undefined
    const disconnect = vi.fn()
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          notifyResize = callback
        }
        observe() {}
        unobserve() {}
        disconnect = disconnect
      }
    )
    const view = render(<ChatWindow messages={mockMessages} />, { wrapper })
    const log = screen.getByRole("log")
    const box = { clientHeight: 500, scrollTop: 500 }
    Object.defineProperty(log, "scrollHeight", { get: () => 1000, configurable: true })
    Object.defineProperty(log, "clientHeight", { get: () => box.clientHeight, configurable: true })
    Object.defineProperty(log, "scrollTop", {
      get: () => box.scrollTop,
      set: (value: number) => {
        box.scrollTop = value
      },
      configurable: true,
    })
    fireEvent.scroll(log)
    // The observer reports the measured box first, as a browser does on observe().
    notifyResize()
    return { ...view, log, box, resize: () => notifyResize(), disconnect }
  }

  it("re-pins a reader at the latest message when the composer grows", () => {
    const { box, resize } = renderMeasuredLog()
    box.clientHeight = 400
    resize()
    expect(box.scrollTop).toBe(1000)
  })

  it("leaves a reader who scrolled up where they are", () => {
    const { log, box, resize } = renderMeasuredLog()
    box.scrollTop = 100
    fireEvent.scroll(log)
    box.clientHeight = 400
    resize()
    expect(box.scrollTop).toBe(100)
  })

  it("stops observing when the list unmounts", () => {
    const { unmount, disconnect } = renderMeasuredLog()
    unmount()
    expect(disconnect).toHaveBeenCalled()
  })
})

describe("ChatWindow — stable end-anchored virtualization", () => {
  it("keys rows by message id and enables end-only append following", () => {
    render(<ChatWindow messages={mockMessages} />, { wrapper })

    expect(virtualizerMock.options?.getItemKey?.(0)).toBe("1")
    expect(virtualizerMock.options?.getItemKey?.(2)).toBe("3")
    expect(virtualizerMock.options?.getScrollElement?.()).toBe(screen.getByRole("log"))
    expect(virtualizerMock.options?.estimateSize?.()).toBe(80)
    expect(virtualizerMock.options).toMatchObject({
      anchorTo: "end",
      followOnAppend: "auto",
      scrollEndThreshold: 48,
    })
  })

  it("delegates appended-message following to the virtualizer instead of forcing scroll", () => {
    const { rerender } = render(<ChatWindow messages={mockMessages} />, { wrapper })
    virtualizerMock.scrollToIndex.mockClear()
    virtualizerMock.scrollToEnd.mockClear()

    rerender(
      <ChatWindow
        messages={[...mockMessages, makeMessage({ id: "4", text: "new while reading" })]}
      />
    )

    expect(virtualizerMock.scrollToIndex).not.toHaveBeenCalled()
    expect(virtualizerMock.scrollToEnd).not.toHaveBeenCalled()
  })

  it("scrolls exactly to the initial tail and re-arms after history becomes empty", () => {
    const { rerender } = render(<ChatWindow messages={[]} />, { wrapper })
    expect(virtualizerMock.scrollToIndex).not.toHaveBeenCalled()

    rerender(<ChatWindow messages={mockMessages} />)
    expect(virtualizerMock.scrollToIndex).toHaveBeenNthCalledWith(1, mockMessages.length - 1, {
      align: "end",
      behavior: "auto",
    })

    rerender(<ChatWindow messages={[]} />)
    rerender(<ChatWindow messages={[mockMessages[0]!]} />)
    expect(virtualizerMock.scrollToIndex).toHaveBeenNthCalledWith(2, 0, {
      align: "end",
      behavior: "auto",
    })
    expect(virtualizerMock.scrollToIndex).toHaveBeenCalledTimes(2)
  })

  it("defers the initial tail scroll until message search is inactive", () => {
    const { rerender } = render(<ChatWindow messages={mockMessages} searchQuery="Hello" />, {
      wrapper,
    })
    expect(virtualizerMock.scrollToIndex).not.toHaveBeenCalled()

    rerender(<ChatWindow messages={mockMessages} searchQuery="" />)
    expect(virtualizerMock.scrollToIndex).toHaveBeenCalledOnce()
    expect(virtualizerMock.scrollToIndex).toHaveBeenCalledWith(mockMessages.length - 1, {
      align: "end",
      behavior: "auto",
    })
  })

  it("animates only the appended row before advancing the replay boundary", () => {
    const first = makeMessage({ id: "append-first", text: "first" })
    const second = makeMessage({ id: "append-second", text: "second" })
    const { rerender } = render(<ChatWindow messages={[first]} />, { wrapper })
    motionMocks.divInitials.length = 0

    rerender(<ChatWindow messages={[first, second]} />)

    expect(motionMocks.divInitials).toContainEqual({ opacity: 0, y: 10, scale: 0.95 })
    expect(motionMocks.divInitials.slice(-2)).toEqual([false, false])
  })

  it("does not replay arrivals that were already incorporated while search was active", () => {
    const first = makeMessage({ id: "searched-first", text: "first" })
    const second = makeMessage({ id: "searched-second", text: "second" })
    const { rerender } = render(<ChatWindow messages={[first]} />, { wrapper })

    rerender(<ChatWindow messages={[first, second]} searchQuery="first" />)
    motionMocks.divInitials.length = 0
    rerender(<ChatWindow messages={[first, second]} searchQuery="" />)

    expect(motionMocks.divInitials).not.toContainEqual({ opacity: 0, y: 10, scale: 0.95 })
  })

  it("re-bases the animation boundary after contraction so a later append animates", () => {
    const first = makeMessage({ id: "contract-first", text: "first" })
    const removed = makeMessage({ id: "contract-removed", text: "removed" })
    const appended = makeMessage({ id: "contract-appended", text: "appended" })
    const { rerender } = render(<ChatWindow messages={[first, removed]} />, { wrapper })

    rerender(<ChatWindow messages={[first]} />)
    motionMocks.divInitials.length = 0
    rerender(<ChatWindow messages={[first, appended]} />)

    expect(motionMocks.divInitials).toContainEqual({ opacity: 0, y: 10, scale: 0.95 })
    expect(motionMocks.divInitials.slice(-2)).toEqual([false, false])
  })

  it("never renders a transient jump button at the initial bottom position", () => {
    render(<ChatWindow messages={[makeMessage({ id: "initial-bottom", text: "bottom" })]} />, {
      wrapper,
    })

    expect(motionMocks.buttonAriaLabels).not.toContain("messenger:aria.jumpToLatest")
  })

  it("clears jump visibility before returning from an early render branch", () => {
    const message = makeMessage({ id: "jump-reset", text: "bottom" })
    const { rerender } = render(<ChatWindow messages={[message]} />, { wrapper })
    const log = screen.getByRole("log")
    Object.defineProperty(log, "scrollHeight", { value: 1000, configurable: true })
    Object.defineProperty(log, "clientHeight", { value: 300, configurable: true })
    Object.defineProperty(log, "scrollTop", { value: 100, configurable: true })
    fireEvent.scroll(log)
    expect(screen.getByRole("button", { name: "messenger:aria.jumpToLatest" })).toBeInTheDocument()

    rerender(<ChatWindow messages={[message]} isLoading />)
    motionMocks.buttonAriaLabels.length = 0
    rerender(<ChatWindow messages={[message]} />)

    expect(motionMocks.buttonAriaLabels).not.toContain("messenger:aria.jumpToLatest")
  })

  it("re-evaluates the jump button when the visible history changes while scrolled up", () => {
    const first = makeMessage({ id: "history-1", text: "older" })
    const { rerender } = render(<ChatWindow messages={[first]} />, { wrapper })
    const log = screen.getByRole("log")
    Object.defineProperty(log, "scrollHeight", { get: () => 1000, configurable: true })
    Object.defineProperty(log, "clientHeight", { get: () => 300, configurable: true })
    Object.defineProperty(log, "scrollTop", {
      get: () => 100,
      set: () => undefined,
      configurable: true,
    })
    expect(screen.queryByRole("button", { name: "messenger:aria.jumpToLatest" })).toBeNull()

    rerender(<ChatWindow messages={[first, makeMessage({ id: "history-2", text: "newer" })]} />)

    expect(screen.getByRole("button", { name: "messenger:aria.jumpToLatest" })).toBeInTheDocument()
  })

  it("rebinds one passive scroll listener and removes the exact handler", () => {
    const first = makeMessage({ id: "listener-first", text: "first" })
    const second = makeMessage({ id: "listener-second", text: "second" })
    const { rerender, unmount } = render(<ChatWindow messages={[first]} />, { wrapper })
    const log = screen.getByRole("log")
    const addSpy = vi.spyOn(log, "addEventListener")
    const removeSpy = vi.spyOn(log, "removeEventListener")

    rerender(<ChatWindow messages={[first, second]} />)

    const scrollAdd = addSpy.mock.calls.find(([type]) => type === "scroll")
    expect(scrollAdd).toBeDefined()
    expect(scrollAdd?.[2]).toEqual({ passive: true })
    expect(removeSpy.mock.calls.some(([type]) => type === "scroll")).toBe(true)

    const reboundHandler = scrollAdd?.[1]
    unmount()
    expect(removeSpy).toHaveBeenCalledWith("scroll", reboundHandler)
  })

  it("keeps scroll ownership attached to the loading-state container", () => {
    render(
      <ChatWindow messages={[makeMessage({ id: "loading-owner", text: "pending" })]} isLoading />,
      { wrapper }
    )

    expect(virtualizerMock.options?.getScrollElement?.()).toBe(screen.getByRole("status"))
  })

  it("exposes a keyboard-accessible older-history action", () => {
    const onLoadOlder = vi.fn()
    render(<ChatWindow messages={mockMessages} hasMore onLoadOlder={onLoadOlder} />, { wrapper })

    fireEvent.click(screen.getByRole("button", { name: "messenger:history.loadOlder" }))
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
  })

  it("shows the pending and failed older-history states", () => {
    render(
      <ChatWindow
        messages={mockMessages}
        hasMore
        onLoadOlder={vi.fn()}
        isLoadingOlder
        olderMessagesError
      />,
      { wrapper }
    )

    expect(screen.getByRole("button", { name: "messenger:history.loadingOlder" })).toBeDisabled()
    expect(screen.getByRole("alert")).toHaveTextContent("messenger:history.loadOlderError")
  })

  it("keeps both optional older-history states disabled by default", () => {
    const onLoadOlder = vi.fn()
    const { rerender } = render(<ChatWindow messages={mockMessages} onLoadOlder={onLoadOlder} />, {
      wrapper,
    })

    expect(screen.queryByRole("button", { name: "messenger:history.loadOlder" })).toBeFalsy()

    rerender(<ChatWindow messages={mockMessages} hasMore onLoadOlder={onLoadOlder} />)
    expect(screen.getByRole("button", { name: "messenger:history.loadOlder" })).toBeTruthy()
    expect(screen.queryByRole("alert")).toBeFalsy()
  })
})

describe("ChatWindow — W184 SW1 search-filter render path", () => {
  it("passes the exact reduced-motion query and search debounce preset to shared hooks", () => {
    render(<ChatWindow messages={mockMessages} searchQuery="Hello" />, { wrapper })

    expect(hookMocks.useMediaQuery).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)")
    expect(hookMocks.useDebounced).toHaveBeenCalledWith("Hello", "search")
  })

  it("filters messages by case-insensitive substring on text field", () => {
    render(<ChatWindow messages={mockMessages} searchQuery="HELLO" />, { wrapper })

    // Only the "Hello world" message matches (case-insensitive)
    expect(screen.queryByText("Hello world")).toBeTruthy()
    expect(screen.queryByText("Good morning everyone")).toBeFalsy()
    expect(screen.queryByText("Have a nice day")).toBeFalsy()
  })

  it("renders search-empty state when isSearchActive && filteredMessages.length === 0", () => {
    render(<ChatWindow messages={mockMessages} searchQuery="xyz" />, { wrapper })

    // SearchX-anchored empty state with interpolated query
    expect(screen.getByText("messenger:noMessages.searchEmpty.title")).toBeTruthy()
    // Interpolation preserved — mock serializes opts as JSON
    expect(
      screen.getByText('messenger:noMessages.searchEmpty.description|{"query":"xyz"}')
    ).toBeTruthy()
  })

  it("'Clear search' CTA in search-empty fires onClearSearch", () => {
    const onClearSearch = vi.fn()
    render(<ChatWindow messages={mockMessages} searchQuery="xyz" onClearSearch={onClearSearch} />, {
      wrapper,
    })

    const cta = screen.getByRole("button", { name: /messenger:noMessages.searchEmpty.clearSearch/ })
    fireEvent.click(cta)
    expect(onClearSearch).toHaveBeenCalledTimes(1)
  })

  it("empty searchQuery does NOT filter — renders all messages", () => {
    // Note: virtualizer in jsdom mounts but may not render all rows without
    // measureElement firing real heights. The presence of role="log" container
    // + virtualizer-driven inner structure confirms the non-empty branch fired
    // (rather than search-empty / no-messages-yet branches).
    const { container } = render(<ChatWindow messages={mockMessages} searchQuery="" />, {
      wrapper,
    })

    // No search-empty branch (we'd see searchEmpty.title key)
    expect(screen.queryByText("messenger:noMessages.searchEmpty.title")).toBeFalsy()
    // No no-messages-yet branch (we'd see noMessages.title key)
    expect(screen.queryByText("messenger:noMessages.title")).toBeFalsy()
    // role="log" virtualized list container present
    const logEl = container.querySelector('[role="log"]')
    expect(logEl).toBeTruthy()
  })

  it("treats whitespace-only search as inactive and preserves the source array fast path", () => {
    const messages = [...mockMessages]
    const filter = vi.fn(messages.filter.bind(messages))
    Object.defineProperty(messages, "filter", { value: filter })

    render(<ChatWindow messages={messages} searchQuery="   " />, { wrapper })

    expect(filter).not.toHaveBeenCalled()
    expect(screen.queryByText("messenger:noMessages.searchEmpty.title")).toBeFalsy()
    expect(virtualizerMock.options?.count).toBe(messages.length)
  })
})

describe("ChatWindow — W184 SW2 loading skeleton render path", () => {
  it("renders 6 alternating left/right skeleton bubbles when isLoading=true", () => {
    const { container } = render(<ChatWindow messages={[]} isLoading />, { wrapper })

    // role="status" + aria-live="polite" on skeleton wrapper (W184 SW2)
    const statusEl = container.querySelector('[role="status"][aria-live="polite"]')
    expect(statusEl).toBeTruthy()

    // 6 skeleton bubbles per SKELETON_BUBBLE_COUNT const
    const skeletons = container.querySelectorAll(".animate-pulse.bg-surface-hover")
    // Each skeleton row has 2 flat pulse placeholders (avatar + bubble),
    // so 6 rows × 2 = 12 total. Verify avatar circles are 6.
    const avatarSkeletons = container.querySelectorAll(".animate-pulse.size-9.rounded-full")
    expect(avatarSkeletons.length).toBe(6)
    expect(skeletons.length).toBe(12)
  })

  it("skeleton width jitter follows deterministic formula 45 + ((idx * 13) % 35)", () => {
    const { container } = render(<ChatWindow messages={[]} isLoading />, { wrapper })

    // Bubble skeletons (NOT avatar circles) carry the inline style with widthPct
    const bubbleSkeletons = container.querySelectorAll<HTMLDivElement>(
      ".animate-pulse.min-h-\\[44px\\]"
    )
    expect(bubbleSkeletons.length).toBe(6)

    bubbleSkeletons.forEach((el, idx) => {
      const expectedWidthPct = 45 + ((idx * 13) % 35)
      expect(el.style.width).toBe(`${expectedWidthPct}%`)
    })
  })

  it("skeleton does NOT render when isLoading=false (falls through to no-messages-yet)", () => {
    const { container } = render(<ChatWindow messages={[]} isLoading={false} />, { wrapper })

    // Skeleton wrapper (role=status) absent
    const statusEl = container.querySelector('[role="status"][aria-live="polite"]')
    expect(statusEl).toBeFalsy()

    // Falls through to W183 SW5 no-messages-yet branch (MessageCircleHeart icon
    // + noMessages.title key)
    expect(screen.getByText("messenger:noMessages.title")).toBeTruthy()
    expect(screen.getByText("messenger:noMessages.description")).toBeTruthy()
  })
})

describe("ChatWindow — W184 SW3 error-state render path", () => {
  it("renders TriangleAlert + Retry CTA + role=alert when isError=true", () => {
    const onRetry = vi.fn()
    const { container } = render(<ChatWindow messages={mockMessages} isError onRetry={onRetry} />, {
      wrapper,
    })

    // role="alert" + aria-live="assertive" on error wrapper
    const alertEl = container.querySelector('[role="alert"][aria-live="assertive"]')
    expect(alertEl).toBeTruthy()

    // Error i18n keys present
    expect(screen.getByText("messenger:error.failedToLoadMessages")).toBeTruthy()
    expect(screen.getByText("messenger:error.failedToLoadMessagesHint")).toBeTruthy()

    // Retry CTA button present with i18n label
    const retryBtn = screen.getByRole("button", { name: /messenger:error.retry/ })
    expect(retryBtn).toBeTruthy()
    expect(retryBtn).toHaveClass("bg-brand-solid", "text-on-brand")
    expect(retryBtn.classList.contains("messenger-send-btn")).toBe(false)
  })

  it("Retry CTA fires onRetry callback on click", () => {
    const onRetry = vi.fn()
    render(<ChatWindow messages={mockMessages} isError onRetry={onRetry} />, { wrapper })

    const retryBtn = screen.getByRole("button", { name: /messenger:error.retry/ })
    fireEvent.click(retryBtn)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("error renders without Retry button when onRetry undefined", () => {
    render(<ChatWindow messages={mockMessages} isError />, { wrapper })

    // Error title still present
    expect(screen.getByText("messenger:error.failedToLoadMessages")).toBeTruthy()
    // No Retry button when callback absent
    expect(screen.queryByRole("button", { name: /messenger:error.retry/ })).toBeFalsy()
  })
})

describe("ChatWindow — branch order priority", () => {
  it("isError takes priority over isLoading (error shows, skeleton does NOT)", () => {
    const { container } = render(
      <ChatWindow messages={[]} isError isLoading onRetry={() => {}} />,
      { wrapper }
    )

    // Error branch fires
    expect(screen.getByText("messenger:error.failedToLoadMessages")).toBeTruthy()
    expect(container.querySelector('[role="alert"]')).toBeTruthy()

    // Skeleton branch does NOT fire (no role=status, no skeleton class)
    expect(container.querySelector('[role="status"][aria-live="polite"]')).toBeFalsy()
    expect(container.querySelectorAll(".animate-pulse").length).toBe(0)
  })

  it("isLoading takes priority over no-messages-yet (skeleton shows, 'say hi' does NOT)", () => {
    const { container } = render(<ChatWindow messages={[]} isLoading />, { wrapper })

    // Skeleton branch fires
    expect(container.querySelector('[role="status"][aria-live="polite"]')).toBeTruthy()
    expect(container.querySelectorAll(".animate-pulse").length).toBeGreaterThan(0)

    // No-messages-yet branch does NOT fire
    expect(screen.queryByText("messenger:noMessages.title")).toBeFalsy()
  })
})

describe("ChatWindow — baseline ARIA shape", () => {
  it("virtualized list renders with role='log' + aria-live='polite' + aria-label", () => {
    const { container } = render(<ChatWindow messages={mockMessages} />, { wrapper })

    const logEl = container.querySelector('[role="log"]')
    expect(logEl).toBeTruthy()
    expect(logEl?.getAttribute("aria-live")).toBe("polite")
    expect(logEl?.getAttribute("aria-label")).toBe("messenger:aria.messageList")
  })

  it("no-messages-yet branch also has role='log' (W183 SW5 baseline)", () => {
    const { container } = render(<ChatWindow messages={[]} />, { wrapper })

    const logEl = container.querySelector('[role="log"]')
    expect(logEl).toBeTruthy()
    expect(logEl?.getAttribute("aria-live")).toBe("polite")
  })
})

describe("ChatWindow — W203 read-receipt seen marker", () => {
  it("renders the 'Seen · HH:MM' marker on the last read sent message", () => {
    const messages: Message[] = [
      makeMessage({ id: "1", text: "Hi", isMe: false }),
      makeMessage({
        id: "2",
        text: "All set",
        isMe: true,
        status: "read",
        readAt: "2026-05-30T14:32:00+00:00",
        readAtLabel: "14:32",
        isLastRead: true,
      }),
    ]
    render(<ChatWindow messages={messages} />, { wrapper })
    // i18n mock echoes `key|JSON(opts)` → time interpolation preserved.
    expect(screen.getByText('messenger:seen|{"time":"14:32"}')).toBeTruthy()
  })

  it("renders the marker on ONLY the last read sent message (not earlier read ones)", () => {
    const messages: Message[] = [
      makeMessage({
        id: "1",
        text: "first",
        isMe: true,
        status: "read",
        readAtLabel: "14:30",
        isLastRead: false,
      }),
      makeMessage({
        id: "2",
        text: "second",
        isMe: true,
        status: "read",
        readAtLabel: "14:32",
        isLastRead: true,
      }),
    ]
    render(<ChatWindow messages={messages} />, { wrapper })
    expect(screen.queryByText('messenger:seen|{"time":"14:30"}')).toBeFalsy()
    expect(screen.getByText('messenger:seen|{"time":"14:32"}')).toBeTruthy()
  })

  it("never renders the marker on a received message (isMe=false suppresses it)", () => {
    const messages: Message[] = [
      makeMessage({ id: "1", text: "theirs", isMe: false, readAtLabel: "14:32", isLastRead: true }),
    ]
    render(<ChatWindow messages={messages} />, { wrapper })
    expect(screen.queryByText(/^messenger:seen/)).toBeFalsy()
  })

  it("does NOT render the marker when readAtLabel is absent (unread sent message)", () => {
    const messages: Message[] = [
      makeMessage({ id: "1", text: "pending", isMe: true, status: "sent", isLastRead: false }),
    ]
    render(<ChatWindow messages={messages} />, { wrapper })
    expect(screen.queryByText(/^messenger:seen/)).toBeFalsy()
  })

  it("still renders the ✓✓ read-status icon (role=img) on a read sent message", () => {
    const messages: Message[] = [
      makeMessage({
        id: "1",
        text: "read msg",
        isMe: true,
        status: "read",
        readAtLabel: "14:32",
        isLastRead: true,
      }),
    ]
    render(<ChatWindow messages={messages} />, { wrapper })
    // W183 SW6 status-icon wrapper — unchanged by W203's marker addition.
    expect(screen.getByRole("img", { name: "messenger:aria.messageRead" })).toBeTruthy()
  })
})

describe("ChatWindow — W205 SW6 edit/delete affordance + tombstone + inline editor", () => {
  const makeOwn = (overrides: Partial<Message> = {}): Message =>
    makeMessage({ id: "m1", text: "my message", isMe: true, ...overrides })

  it("renders the edit + delete affordance on an own, non-deleted message", () => {
    render(<ChatWindow messages={[makeOwn()]} />, { wrapper })
    expect(screen.getByRole("button", { name: "messenger:editMessage" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "messenger:deleteMessage" })).toBeTruthy()
  })

  it("does NOT render the affordance on a received message", () => {
    render(<ChatWindow messages={[makeMessage({ id: "r1", text: "theirs", isMe: false })]} />, {
      wrapper,
    })
    expect(screen.queryByRole("button", { name: "messenger:editMessage" })).toBeFalsy()
    expect(screen.queryByRole("button", { name: "messenger:deleteMessage" })).toBeFalsy()
  })

  it("the edit button fires onEditMessage(id, text)", () => {
    const onEditMessage = vi.fn()
    render(
      <ChatWindow
        messages={[makeOwn({ id: "m9", text: "edit me" })]}
        onEditMessage={onEditMessage}
      />,
      { wrapper }
    )
    fireEvent.click(screen.getByRole("button", { name: "messenger:editMessage" }))
    expect(onEditMessage).toHaveBeenCalledWith("m9", "edit me")
  })

  it("the delete button fires onDeleteMessage(id)", () => {
    const onDeleteMessage = vi.fn()
    render(<ChatWindow messages={[makeOwn({ id: "m9" })]} onDeleteMessage={onDeleteMessage} />, {
      wrapper,
    })
    fireEvent.click(screen.getByRole("button", { name: "messenger:deleteMessage" }))
    expect(onDeleteMessage).toHaveBeenCalledWith("m9")
  })

  it("renders the '(edited)' label when editedAt is set and the message is not deleted", () => {
    render(
      <ChatWindow
        messages={[makeOwn({ editedAt: "2026-05-30T15:00:00+00:00", editedAtLabel: "15:00" })]}
      />,
      { wrapper }
    )
    expect(screen.getByText("messenger:edited")).toBeTruthy()
  })

  it("does NOT render the '(edited)' label when editedAt is absent", () => {
    render(<ChatWindow messages={[makeOwn()]} />, { wrapper })
    expect(screen.queryByText("messenger:edited")).toBeFalsy()
  })

  it("renders the deleted tombstone (messageDeleted) and drops content + affordance", () => {
    render(
      <ChatWindow
        messages={[makeOwn({ text: "secret", deletedAt: "2026-05-30T15:01:00+00:00" })]}
      />,
      { wrapper }
    )
    expect(screen.getByText("messenger:messageDeleted")).toBeTruthy()
    expect(screen.queryByText("secret")).toBeFalsy()
    expect(screen.queryByRole("button", { name: "messenger:editMessage" })).toBeFalsy()
    expect(screen.queryByRole("button", { name: "messenger:deleteMessage" })).toBeFalsy()
  })

  it("suppresses the 'Seen' marker AND the '(edited)' label on a deleted message", () => {
    render(
      <ChatWindow
        messages={[
          makeOwn({
            deletedAt: "2026-05-30T15:01:00+00:00",
            editedAt: "2026-05-30T15:00:00+00:00",
            editedAtLabel: "15:00",
            status: "read",
            readAtLabel: "15:02",
            isLastRead: true,
          }),
        ]}
      />,
      { wrapper }
    )
    expect(screen.queryByText(/^messenger:seen/)).toBeFalsy()
    expect(screen.queryByText("messenger:edited")).toBeFalsy()
  })

  it("renders the inline editor (textarea seeded + Save/Cancel) when editingMessageId matches", () => {
    render(
      <ChatWindow
        messages={[makeOwn({ id: "edit-1", text: "original" })]}
        editingMessageId="edit-1"
        editingMessageContent="draft text"
      />,
      { wrapper }
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    expect(textarea.value).toBe("draft text")
    expect(screen.getByRole("button", { name: "common:buttons.save" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "common:buttons.cancel" })).toBeTruthy()
    // the normal bubble content is replaced by the editor while editing
    expect(screen.queryByText("original")).toBeFalsy()
  })

  it("uses an empty controlled editor value when editing content is omitted", () => {
    render(
      <ChatWindow messages={[makeOwn({ id: "edit-default" })]} editingMessageId="edit-default" />,
      { wrapper }
    )

    expect(screen.getByRole("textbox")).toHaveValue("")
  })

  it("Save fires onSaveEdit(id), Cancel fires onCancelEdit, typing fires onEditingContentChange", () => {
    const onSaveEdit = vi.fn()
    const onCancelEdit = vi.fn()
    const onEditingContentChange = vi.fn()
    render(
      <ChatWindow
        messages={[makeOwn({ id: "edit-2", text: "x" })]}
        editingMessageId="edit-2"
        editingMessageContent="hello"
        onSaveEdit={onSaveEdit}
        onCancelEdit={onCancelEdit}
        onEditingContentChange={onEditingContentChange}
      />,
      { wrapper }
    )
    const textarea = screen.getByRole("textbox")
    fireEvent.change(textarea, { target: { value: "hello!" } })
    expect(onEditingContentChange).toHaveBeenCalledWith("hello!")
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
    expect(onSaveEdit).toHaveBeenCalledWith("edit-2")
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(onCancelEdit).toHaveBeenCalledTimes(1)
  })

  it("Enter (no shift) in the editor saves; Escape cancels", () => {
    const onSaveEdit = vi.fn()
    const onCancelEdit = vi.fn()
    render(
      <ChatWindow
        messages={[makeOwn({ id: "edit-3" })]}
        editingMessageId="edit-3"
        editingMessageContent="z"
        onSaveEdit={onSaveEdit}
        onCancelEdit={onCancelEdit}
      />,
      { wrapper }
    )
    const textarea = screen.getByRole("textbox")
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })
    expect(onSaveEdit).toHaveBeenCalledWith("edit-3")
    fireEvent.keyDown(textarea, { key: "Escape" })
    expect(onCancelEdit).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(textarea, { key: "ArrowLeft" })
    expect(onSaveEdit).toHaveBeenCalledTimes(1)
    expect(onCancelEdit).toHaveBeenCalledTimes(1)
  })

  it("consumes Enter and Escape in the editor but keeps Shift+Enter as a newline", () => {
    render(
      <ChatWindow
        messages={[makeOwn({ id: "edit-4" })]}
        editingMessageId="edit-4"
        editingMessageContent="draft"
        onSaveEdit={vi.fn()}
        onCancelEdit={vi.fn()}
      />,
      { wrapper }
    )
    const textarea = screen.getByRole("textbox")

    expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false })).toBe(false)
    expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(true)
    expect(fireEvent.keyDown(textarea, { key: "Escape" })).toBe(false)
  })
})

describe("ChatWindow — messenger controls meet the 44px hit-area contract", () => {
  it("keeps every message action and reaction control at least 44x44", () => {
    const own = makeMessage({
      id: "hitbox-own",
      text: "hello",
      isMe: true,
      reactions: [{ emoji: "👍", count: 1, reactedByMe: false }],
    })
    render(
      <ChatWindow
        messages={[own]}
        onStartReply={() => {}}
        onForward={() => {}}
        onEditMessage={() => {}}
        onDeleteMessage={() => {}}
        onToggleReaction={() => {}}
      />,
      { wrapper }
    )

    const actionLabels = [
      "messenger:reply",
      "messenger:forward",
      "messenger:editMessage",
      "messenger:deleteMessage",
      "messenger:reactions.add",
    ]
    for (const label of actionLabels) {
      expect(screen.getByRole("button", { name: label })).toHaveClass(
        "min-h-[44px]",
        "min-w-[44px]"
      )
    }

    expect(
      screen.getByRole("button", {
        name: 'messenger:reactions.tally|{"emoji":"👍","count":1}',
      })
    ).toHaveClass("min-h-[44px]", "min-w-[44px]")

    fireEvent.click(screen.getByRole("button", { name: "messenger:reactions.add" }))
    const pickerButton = screen.getByRole("button", {
      name: 'messenger:reactions.react|{"emoji":"👍"}',
    })
    expect(pickerButton).toHaveClass("min-h-[44px]", "min-w-[44px]")
  })
})

describe("ChatWindow — W206 reactions (pills + +react picker)", () => {
  const withReactions = (
    reactions: Message["reactions"],
    overrides: Partial<Message> = {}
  ): Message =>
    makeMessage({ id: "rx1", text: "react to me", isMe: false, reactions, ...overrides })

  it("renders a reaction pill (emoji + count + aria-pressed) for each aggregate", () => {
    render(
      <ChatWindow messages={[withReactions([{ emoji: "👍", count: 2, reactedByMe: false }])]} />,
      {
        wrapper,
      }
    )
    const pill = screen.getByRole("button", {
      name: 'messenger:reactions.tally|{"emoji":"👍","count":2}',
    })
    expect(pill.getAttribute("aria-pressed")).toBe("false")
    expect(pill.textContent).toContain("👍")
    expect(pill.textContent).toContain("2")
  })

  it("marks a reactedByMe pill aria-pressed=true", () => {
    render(
      <ChatWindow messages={[withReactions([{ emoji: "❤️", count: 1, reactedByMe: true }])]} />,
      {
        wrapper,
      }
    )
    const pill = screen.getByRole("button", {
      name: 'messenger:reactions.tally|{"emoji":"❤️","count":1}',
    })
    expect(pill.getAttribute("aria-pressed")).toBe("true")
  })

  it("clicking a pill fires onToggleReaction(messageId, emoji)", () => {
    const onToggleReaction = vi.fn()
    render(
      <ChatWindow
        messages={[withReactions([{ emoji: "👍", count: 1, reactedByMe: false }], { id: "msg-7" })]}
        onToggleReaction={onToggleReaction}
      />,
      { wrapper }
    )
    fireEvent.click(
      screen.getByRole("button", { name: 'messenger:reactions.tally|{"emoji":"👍","count":1}' })
    )
    expect(onToggleReaction).toHaveBeenCalledWith("msg-7", "👍")
  })

  it("renders the +react affordance only when onToggleReaction is provided", () => {
    const { rerender } = render(<ChatWindow messages={[withReactions([])]} />, { wrapper })
    expect(screen.queryByRole("button", { name: "messenger:reactions.add" })).toBeFalsy()
    rerender(<ChatWindow messages={[withReactions([])]} onToggleReaction={() => {}} />)
    expect(screen.getByRole("button", { name: "messenger:reactions.add" })).toBeTruthy()
  })

  it("opens the emoji picker on +react and fires onToggleReaction on selection (then closes)", () => {
    const onToggleReaction = vi.fn()
    render(
      <ChatWindow
        messages={[withReactions([], { id: "msg-9" })]}
        onToggleReaction={onToggleReaction}
      />,
      { wrapper }
    )
    const pickerName = 'messenger:reactions.react|{"emoji":"👍"}'
    // picker closed initially
    expect(screen.queryByRole("button", { name: pickerName })).toBeFalsy()
    // open it
    fireEvent.click(screen.getByRole("button", { name: "messenger:reactions.add" }))
    const thumbsUp = screen.getByRole("button", { name: pickerName })
    // select → toggle + close
    fireEvent.click(thumbsUp)
    expect(onToggleReaction).toHaveBeenCalledWith("msg-9", "👍")
    expect(screen.queryByRole("button", { name: pickerName })).toBeFalsy()
  })

  it("returns focus to the reaction opener after selecting an emoji", async () => {
    const user = userEvent.setup()
    const onToggleReaction = vi.fn()
    render(
      <ChatWindow
        messages={[withReactions([], { id: "msg-focus" })]}
        onToggleReaction={onToggleReaction}
      />,
      { wrapper }
    )

    const opener = screen.getByRole("button", { name: "messenger:reactions.add" })
    await user.click(opener)
    const thumbsUp = await screen.findByRole("button", {
      name: 'messenger:reactions.react|{"emoji":"👍"}',
    })
    await user.click(thumbsUp)

    expect(onToggleReaction).toHaveBeenCalledWith("msg-focus", "👍")
    expect(screen.queryByRole("button", { name: thumbsUp.getAttribute("aria-label")! })).toBeNull()
    expect(opener).toHaveFocus()
  })

  it("returns focus to the reaction opener when Escape closes the picker", async () => {
    const user = userEvent.setup()
    render(
      <ChatWindow
        messages={[withReactions([], { id: "msg-escape-focus" })]}
        onToggleReaction={() => {}}
      />,
      { wrapper }
    )

    const opener = screen.getByRole("button", { name: "messenger:reactions.add" })
    await user.click(opener)
    const thumbsUp = await screen.findByRole("button", {
      name: 'messenger:reactions.react|{"emoji":"👍"}',
    })
    thumbsUp.focus()
    expect(thumbsUp).toHaveFocus()

    await user.keyboard("{Escape}")

    expect(screen.queryByRole("button", { name: thumbsUp.getAttribute("aria-label")! })).toBeNull()
    expect(opener).toHaveFocus()
  })

  it("keeps focus on the outside target when a click closes the picker", async () => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button">outside action</button>
        <ChatWindow
          messages={[withReactions([], { id: "msg-outside-focus" })]}
          onToggleReaction={() => {}}
        />
      </>,
      { wrapper }
    )

    const opener = screen.getByRole("button", { name: "messenger:reactions.add" })
    const outsideTarget = screen.getByRole("button", { name: "outside action" })
    await user.click(opener)
    await user.click(outsideTarget)

    expect(screen.queryByRole("group", { name: "messenger:reactions.add" })).toBeNull()
    expect(outsideTarget).toHaveFocus()
  })

  it("does NOT render reactions footer or picker on a deleted message", () => {
    render(
      <ChatWindow
        messages={[
          makeMessage({
            id: "del-1",
            text: "gone",
            isMe: true,
            deletedAt: "2026-05-31T10:00:00+00:00",
            reactions: [{ emoji: "👍", count: 3, reactedByMe: false }],
          }),
        ]}
        onToggleReaction={() => {}}
      />,
      { wrapper }
    )
    expect(screen.getByText("messenger:messageDeleted")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "messenger:reactions.add" })).toBeFalsy()
    expect(screen.queryByRole("button", { name: /messenger:reactions\.tally/ })).toBeFalsy()
  })
})

describe("ChatWindow — W208 SW5 date dividers + sender grouping render", () => {
  it("renders the date-divider label above a message flagged showDateDivider", () => {
    render(
      <ChatWindow
        messages={[
          makeMessage({
            id: "d1",
            text: "today msg",
            showDateDivider: true,
            dateLabel: "messenger:dateDivider.today",
          }),
          makeMessage({ id: "d2", text: "same day", showDateDivider: false }),
        ]}
      />,
      { wrapper }
    )
    // dateLabel is rendered verbatim (pre-resolved in the transform — ChatWindow
    // does not call t() for it). Only the divider-flagged message shows it.
    expect(screen.getAllByText("messenger:dateDivider.today")).toHaveLength(1)
  })

  it("renders no date divider when showDateDivider is absent (optimistic / standalone)", () => {
    render(<ChatWindow messages={[makeMessage({ id: "n1", text: "hi" })]} />, { wrapper })
    expect(screen.queryByText("messenger:dateDivider.today")).toBeFalsy()
    expect(screen.queryByText("messenger:dateDivider.yesterday")).toBeFalsy()
  })

  it("shows the avatar for a group-start message and hides it (spacer) for a grouped one", () => {
    render(
      <ChatWindow
        messages={[
          makeMessage({ id: "g1", text: "first", senderName: "GroupStart", isGroupStart: true }),
          makeMessage({ id: "g2", text: "second", senderName: "Grouped", isGroupStart: false }),
        ]}
      />,
      { wrapper }
    )
    // The mocked SmartImage renders <img alt={senderName}>; isGroupStart=false
    // swaps it for an aria-hidden spacer (no avatar img for that sender).
    expect(screen.queryByAltText("GroupStart")).toBeTruthy()
    expect(screen.queryByAltText("Grouped")).toBeFalsy()
  })

  it("shows the avatar when isGroupStart is undefined (default — no grouping applied)", () => {
    render(<ChatWindow messages={[makeMessage({ id: "u1", text: "hi", senderName: "Solo" })]} />, {
      wrapper,
    })
    expect(screen.queryByAltText("Solo")).toBeTruthy()
  })
})

describe("ChatWindow — group chats name the author of every message", () => {
  const rowOf = (text: string) => screen.getByText(text).closest(".group") as HTMLElement
  const groupHistory = [
    makeMessage({ id: "a1", text: "first from Anna", senderName: "Анна", isGroupStart: true }),
    makeMessage({ id: "a2", text: "second from Anna", senderName: "Анна", isGroupStart: false }),
    makeMessage({ id: "b1", text: "from Boris", senderName: "Борис" }),
    makeMessage({
      id: "me1",
      text: "my reply",
      senderName: "Test User",
      senderId: "me",
      isMe: true,
      isGroupStart: true,
    }),
  ]

  it("labels the first bubble of each member's run and keeps the name for screen readers on the rest", () => {
    render(<ChatWindow messages={groupHistory} isGroupChat />, { wrapper })

    const firstLabel = within(rowOf("first from Anna")).getByText("Анна")
    expect(firstLabel).not.toHaveClass("sr-only")
    expect(firstLabel).toHaveClass("truncate", "text-micro", "font-semibold")
    // A run's later bubbles drop the visible label, not the attribution.
    expect(within(rowOf("second from Anna")).getByText("Анна")).toHaveClass("sr-only")
    // Messages without grouping data start a run of their own.
    expect(within(rowOf("from Boris")).getByText("Борис")).not.toHaveClass("sr-only")
  })

  it("attributes the reader's own messages without a visible label", () => {
    render(<ChatWindow messages={groupHistory} isGroupChat />, { wrapper })

    const ownRow = rowOf("my reply")
    expect(within(ownRow).getByText("messenger:senderYou")).toHaveClass("sr-only")
    expect(within(ownRow).queryByText("Test User")).toBeNull()
  })

  it("leaves avatars unnamed so the author is announced once", () => {
    render(<ChatWindow messages={groupHistory} isGroupChat />, { wrapper })

    for (const avatar of screen.getAllByRole("presentation")) {
      expect(avatar).toHaveAttribute("alt", "")
    }
    expect(screen.queryByAltText("Анна")).toBeNull()
    expect(screen.queryByAltText("Test User")).toBeNull()
  })

  it("names a member whose profile is unavailable as an unknown user", () => {
    render(
      <ChatWindow
        messages={[
          makeMessage({ id: "x1", text: "visible", senderName: "", isGroupStart: true }),
          makeMessage({ id: "x2", text: "grouped", senderName: "", isGroupStart: false }),
        ]}
        isGroupChat
      />,
      { wrapper }
    )

    expect(within(rowOf("visible")).getByText("messenger:unknownUser")).not.toHaveClass("sr-only")
    expect(within(rowOf("grouped")).getByText("messenger:unknownUser")).toHaveClass("sr-only")
  })

  it("keeps direct messages unlabelled, with the avatar naming the peer", () => {
    render(<ChatWindow messages={groupHistory} />, { wrapper })

    expect(within(rowOf("first from Anna")).queryByText("Анна")).toBeNull()
    expect(screen.queryByText("messenger:senderYou")).toBeNull()
    expect(screen.getByAltText("Анна")).toBeInTheDocument()
  })
})

describe("ChatWindow — unread messages divider", () => {
  const history = [
    makeMessage({ id: "read", text: "already read" }),
    makeMessage({ id: "unread-1", text: "first unread" }),
    makeMessage({ id: "unread-2", text: "second unread" }),
  ]

  it("separates the history before the first unread message", () => {
    render(<ChatWindow messages={history} firstUnreadMessageId="unread-1" />, { wrapper })

    const divider = screen.getByRole("separator", { name: "messenger:unreadDivider" })
    const firstUnread = screen.getByText("first unread")
    expect(screen.getAllByRole("separator")).toHaveLength(1)
    expect(
      divider.compareDocumentPosition(firstUnread) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      divider.compareDocumentPosition(screen.getByText("already read")) &
        Node.DOCUMENT_POSITION_PRECEDING
    ).toBeTruthy()
    // The visible pill repeats the label; assistive tech reads it once, from the separator.
    expect(within(divider).getByText("messenger:unreadDivider")).toHaveAttribute(
      "aria-hidden",
      "true"
    )
  })

  it("sits below the date divider of the same message", () => {
    render(
      <ChatWindow
        messages={[
          makeMessage({
            id: "today-1",
            text: "today unread",
            showDateDivider: true,
            dateLabel: "messenger:dateDivider.today",
          }),
        ]}
        firstUnreadMessageId="today-1"
      />,
      { wrapper }
    )

    const divider = screen.getByRole("separator", { name: "messenger:unreadDivider" })
    expect(
      divider.compareDocumentPosition(screen.getByText("messenger:dateDivider.today")) &
        Node.DOCUMENT_POSITION_PRECEDING
    ).toBeTruthy()
  })

  it("is absent without unread messages", () => {
    render(<ChatWindow messages={history} />, { wrapper })

    expect(screen.queryByRole("separator")).toBeNull()
  })

  it("is hidden while search results replace the history", () => {
    const { rerender } = render(
      <ChatWindow messages={history} firstUnreadMessageId="unread-1" searchQuery="unread" />,
      { wrapper }
    )
    expect(screen.getByText("first unread")).toBeInTheDocument()
    expect(screen.queryByRole("separator")).toBeNull()

    rerender(<ChatWindow messages={history} firstUnreadMessageId="unread-1" searchQuery="" />)
    expect(screen.getByRole("separator", { name: "messenger:unreadDivider" })).toBeInTheDocument()
  })
})

describe("ChatWindow — a chat with unread messages opens at the divider", () => {
  const history = [
    makeMessage({ id: "read", text: "already read" }),
    makeMessage({ id: "unread-1", text: "first unread" }),
    makeMessage({ id: "unread-2", text: "second unread" }),
  ]
  const AT_DIVIDER = [1, { align: "start", behavior: "auto" }] as const
  const AT_END = [history.length - 1, { align: "end", behavior: "auto" }] as const

  afterEach(() => {
    hookMocks.useMediaQuery.mockReturnValue(false)
  })

  it("tops the view with the divider so the first unread message shows below it", () => {
    render(<ChatWindow messages={history} firstUnreadMessageId="unread-1" />, { wrapper })

    expect(virtualizerMock.scrollToIndex.mock.calls).toEqual([AT_DIVIDER])
  })

  it("jumps without smooth scrolling for readers who prefer reduced motion", () => {
    hookMocks.useMediaQuery.mockReturnValue(true)

    render(<ChatWindow messages={history} firstUnreadMessageId="unread-1" />, { wrapper })

    expect(virtualizerMock.scrollToIndex.mock.calls).toEqual([AT_DIVIDER])
  })

  it("opens at the latest message when nothing was unread", () => {
    render(<ChatWindow messages={history} firstUnreadMessageId={null} />, { wrapper })

    expect(virtualizerMock.scrollToIndex.mock.calls).toEqual([AT_END])
  })

  it("moves to a divider resolved after the history opened at its end", () => {
    const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
      wrapper,
    })
    expect(virtualizerMock.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} firstUnreadMessageId="unread-1" />)
    expect(virtualizerMock.scrollToIndex.mock.calls).toEqual([AT_END, AT_DIVIDER])

    // Later arrivals are the virtualizer's to follow, as before.
    rerender(
      <ChatWindow
        messages={[...history, makeMessage({ id: "arrived", text: "arrived" })]}
        firstUnreadMessageId="unread-1"
      />
    )
    expect(virtualizerMock.scrollToIndex).toHaveBeenCalledTimes(2)
  })

  it("stays at the end when the resolved visit has no divider", () => {
    const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
      wrapper,
    })

    rerender(<ChatWindow messages={history} firstUnreadMessageId={null} />)

    expect(virtualizerMock.scrollToIndex.mock.calls).toEqual([AT_END])
  })

  it.each([
    ["wheel", (log: HTMLElement) => fireEvent.wheel(log)],
    ["touch", (log: HTMLElement) => fireEvent.touchMove(log)],
    ["scrollbar", (log: HTMLElement) => fireEvent.pointerDown(log)],
    ["keyboard", (log: HTMLElement) => fireEvent.keyDown(log, { key: "PageUp" })],
  ])("leaves a reader who scrolled by %s while the divider resolved", (_input, scroll) => {
    const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
      wrapper,
    })

    scroll(screen.getByRole("log"))
    rerender(<ChatWindow messages={history} firstUnreadMessageId="unread-1" />)

    expect(virtualizerMock.scrollToIndex.mock.calls).toEqual([AT_END])
  })

  it("does not count typing or clicking a message as scrolling", () => {
    const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
      wrapper,
    })
    const log = screen.getByRole("log")
    const field = document.createElement("textarea")
    log.append(field)
    fireEvent.keyDown(field, { key: " " })
    fireEvent.keyDown(log, { key: "a" })
    fireEvent.pointerDown(screen.getByText("first unread"))
    field.remove()

    rerender(<ChatWindow messages={history} firstUnreadMessageId="unread-1" />)

    expect(virtualizerMock.scrollToIndex.mock.calls).toEqual([AT_END, AT_DIVIDER])
  })

  it("opens at the divider once search results give way to the history", () => {
    const { rerender } = render(
      <ChatWindow messages={history} firstUnreadMessageId="unread-1" searchQuery="unread" />,
      { wrapper }
    )
    expect(virtualizerMock.scrollToIndex).not.toHaveBeenCalled()

    rerender(<ChatWindow messages={history} firstUnreadMessageId="unread-1" searchQuery="" />)

    expect(virtualizerMock.scrollToIndex.mock.calls).toEqual([AT_DIVIDER])
  })
})
