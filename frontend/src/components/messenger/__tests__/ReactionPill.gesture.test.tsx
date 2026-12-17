import { act, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import { reactorsQueryKey } from "@/api/hooks/messenger"
import { ReactionPill } from "@/components/messenger/ReactionPill"
import { createI18nInstance } from "@/i18n/config"

const getReactors = vi.fn()

vi.mock("@/api/chat", () => ({
  chatApi: {
    getReactors: (...args: unknown[]) => getReactors(...args),
  },
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => (
    <img alt={alt ?? ""} src={srcRaw} />
  ),
}))

function renderReactionPill(props: Parameters<typeof ReactionPill>[0]) {
  const queryClient = new QueryClient()
  const i18n = createI18nInstance("en")
  const view = render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <ReactionPill {...props} />
      </QueryClientProvider>
    </I18nextProvider>
  )
  return { ...view, queryClient }
}

describe("ReactionPill touch cancellation and omitted chat query key", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("prevents the reactor tooltip from opening when a touch press is canceled mid-gesture", () => {
    vi.useFakeTimers()
    renderReactionPill({
      chatId: "chat-1",
      messageId: "msg-1",
      emoji: "👍",
      count: 2,
      reactedByMe: false,
      onToggle: vi.fn(),
    })

    const button = screen.getByRole("button", { name: "Toggle 👍 reaction, 2" })
    fireEvent.pointerDown(button, { pointerType: "touch" })
    act(() => {
      vi.advanceTimersByTime(250)
    })
    fireEvent.pointerCancel(button, { pointerType: "touch" })
    act(() => {
      vi.advanceTimersByTime(500)
    })

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument()
    expect(getReactors).not.toHaveBeenCalled()
  })

  it("registers the empty-chat reactor query key without fetching when chatId is omitted", () => {
    const { queryClient } = renderReactionPill({
      messageId: "msg-1",
      emoji: "👍",
      count: 1,
      reactedByMe: false,
      onToggle: vi.fn(),
    })

    const entry = queryClient.getQueryCache().find({
      queryKey: reactorsQueryKey("", "msg-1", "👍"),
      exact: true,
    })

    expect(entry).toBeDefined()
    expect(getReactors).not.toHaveBeenCalled()
  })
})
