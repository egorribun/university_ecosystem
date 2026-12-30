import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Message } from "@/components/messenger/types"
import i18n from "@/i18n/config"

const mocks = vi.hoisted(() => ({
  scrollToIndex: vi.fn(),
  divInitials: [] as unknown[],
}))

vi.mock("framer-motion", () => ({
  m: {
    div: ({
      initial,
      animate,
      transition,
      ...props
    }: HTMLAttributes<HTMLDivElement> & {
      initial?: unknown
      animate?: unknown
      transition?: unknown
    }) => {
      mocks.divInitials.push(initial)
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
    }: ButtonHTMLAttributes<HTMLButtonElement> & {
      initial?: unknown
      animate?: unknown
      transition?: unknown
      whileHover?: unknown
      whileTap?: unknown
    }) => {
      void initial
      void animate
      void transition
      void whileHover
      void whileTap
      return <button {...props} />
    },
  },
}))

vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("@/hooks/useDebounced", () => ({ useDebounced: <T,>(value: T) => value }))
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
    scrollToIndex: mocks.scrollToIndex,
  }),
}))

import { ChatWindow, getMessageEntranceMotion } from "@/components/messenger/ChatWindow"

class InertResizeObserver implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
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
  mocks.scrollToIndex.mockReset()
  mocks.divInitials.length = 0
  vi.stubGlobal("ResizeObserver", InertResizeObserver)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("ChatWindow scroll and animation edges", () => {
  it("re-bases the animation boundary while the list is hidden by an error state", () => {
    const first = createMessage({ id: "error-rebase-first", text: "first" })
    const removed = createMessage({ id: "error-rebase-removed", text: "removed" })
    const appended = createMessage({ id: "error-rebase-appended", text: "appended" })
    const { rerender } = render(<ChatWindow messages={[first, removed]} />, {
      wrapper: createWrapper(),
    })

    rerender(<ChatWindow messages={[first]} isError />)
    mocks.divInitials.length = 0
    rerender(<ChatWindow messages={[first, appended]} isError={false} />)

    expect(mocks.divInitials.slice(0, 2)).toEqual([false, getMessageEntranceMotion(true).initial])
    expect(mocks.divInitials.slice(-2)).toEqual([false, false])
  })

  it("resets prior reader scroll across a reload so a deferred unread divider still opens", () => {
    const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
      wrapper: createWrapper(),
    })

    fireEvent.wheel(screen.getByRole("log", { name: "Chat messages" }))
    rerender(<ChatWindow messages={history} isLoading unreadDividerPending />)
    rerender(<ChatWindow messages={history} isLoading={false} unreadDividerPending />)
    rerender(<ChatWindow messages={history} isLoading={false} firstUnreadMessageId="m-1" />)

    expect(mocks.scrollToIndex.mock.calls).toEqual([AT_END, AT_END, jumpTo(1, "start")])
  })
})
