import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import type { Message } from "@/components/messenger/types"
import i18n from "@/i18n/config"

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
    scrollToIndex: vi.fn(),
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

const createOwnMessage = (overrides: Partial<Message> & Pick<Message, "id" | "text">): Message => ({
  senderId: "user-me",
  senderName: "Alex",
  senderAvatar: "",
  timestamp: "12:00",
  isMe: true,
  status: "sent",
  ...overrides,
})

const getRenderedRow = (container: HTMLElement, index: number): HTMLElement => {
  const row = container.querySelector<HTMLElement>(`[data-index="${index}"]`)
  if (!(row instanceof HTMLElement)) {
    throw new Error(`Expected virtualized row at index ${index}`)
  }
  return row
}

const ACTION_BUTTON_NAMES = [
  "Edit message",
  "Delete message",
  "Reply",
  "Forward",
  "Add reaction",
] as const

describe("ChatWindow pending message actions", () => {
  it("hides actions and reaction pills on pending messages", () => {
    const messages: Message[] = [
      createOwnMessage({
        id: "m-pending",
        text: "still sending",
        isPending: true,
        reactions: [{ emoji: "👍", count: 1, reactedByMe: true }],
      }),
      createOwnMessage({
        id: "m-confirmed",
        text: "already sent",
      }),
    ]

    const { container } = render(
      <ChatWindow
        messages={messages}
        onEditMessage={vi.fn()}
        onDeleteMessage={vi.fn()}
        onStartReply={vi.fn()}
        onForward={vi.fn()}
        onToggleReaction={vi.fn()}
      />,
      { wrapper: createWrapper() }
    )

    expect(screen.getByText("still sending")).toBeInTheDocument()
    expect(screen.getByText("already sent")).toBeInTheDocument()

    const pendingRow = getRenderedRow(container, 0)
    for (const name of ACTION_BUTTON_NAMES) {
      expect(within(pendingRow).queryByRole("button", { name })).toBeNull()
    }
    expect(within(pendingRow).queryByRole("button", { name: /toggle .* reaction/i })).toBeNull()
    expect(within(pendingRow).queryByText("👍")).toBeNull()

    const confirmedRow = getRenderedRow(container, 1)
    for (const name of ACTION_BUTTON_NAMES) {
      expect(within(confirmedRow).getByRole("button", { name })).toBeInTheDocument()
    }
  })

  it("hides read-only reaction pills on pending messages", () => {
    const messages: Message[] = [
      createOwnMessage({
        id: "m-pending",
        text: "still sending",
        isPending: true,
        reactions: [{ emoji: "👍", count: 1, reactedByMe: true }],
      }),
    ]

    render(<ChatWindow messages={messages} />, { wrapper: createWrapper() })

    expect(screen.getByText("still sending")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /toggle .* reaction/i })).toBeNull()
    expect(screen.queryByRole("button", { name: "Add reaction" })).toBeNull()
    expect(screen.queryByText("👍")).toBeNull()
  })
})
