import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { beforeEach, describe, expect, it, vi } from "vitest"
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
})

describe("ChatWindow scroll recovery after error and empty search states", () => {
  it("scrolls to latest again after recovering from an error with cached messages", () => {
    const { rerender } = render(<ChatWindow messages={history} isError={false} />, {
      wrapper: createWrapper(),
    })

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} isError />)

    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} isError={false} />)

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END, AT_END])
  })

  it("scrolls to unread divider again after recovering from an error", () => {
    const { rerender } = render(
      <ChatWindow messages={history} isError={false} firstUnreadMessageId="m-1" />,
      { wrapper: createWrapper() }
    )

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([jumpTo(1, "start")])

    rerender(<ChatWindow messages={history} isError firstUnreadMessageId="m-1" />)

    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([jumpTo(1, "start")])

    rerender(<ChatWindow messages={history} isError={false} firstUnreadMessageId="m-1" />)

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([
      jumpTo(1, "start"),
      jumpTo(1, "start"),
    ])
  })

  it("scrolls to latest when mounting the list after an initial error", () => {
    const { rerender } = render(<ChatWindow messages={history} isError />, {
      wrapper: createWrapper(),
    })

    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(virtualizerMocks.scrollToIndex).not.toHaveBeenCalled()

    rerender(<ChatWindow messages={history} isError={false} />)

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])
  })

  it("scrolls to latest again after clearing a search with no matches", () => {
    const { rerender } = render(<ChatWindow messages={history} searchQuery="" />, {
      wrapper: createWrapper(),
    })

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} searchQuery="no matching text" />)

    expect(screen.getByText("No messages found")).toBeInTheDocument()
    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} searchQuery="" />)

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END, AT_END])
  })

  it("cancels a pending unread divider on error and scrolls once on recovery", () => {
    const { rerender } = render(<ChatWindow messages={history} unreadDividerPending />, {
      wrapper: createWrapper(),
    })

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} isError unreadDividerPending />)

    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} isError firstUnreadMessageId="m-1" />)

    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END])

    rerender(<ChatWindow messages={history} isError={false} firstUnreadMessageId="m-1" />)

    expect(screen.getByRole("separator", { name: "Unread messages" })).toBeInTheDocument()
    expect(virtualizerMocks.scrollToIndex.mock.calls).toEqual([AT_END, jumpTo(1, "start")])
  })
})
