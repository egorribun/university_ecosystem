import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import { MessengerSidebar } from "@/components/messenger/MessengerSidebar"
import type { Contact } from "@/components/messenger/types"
import { createI18nInstance } from "@/i18n/config"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => <img alt={alt} src={srcRaw} />,
}))

const contacts: Contact[] = [
  {
    id: "chat-1",
    name: "Alice Student",
    avatar: "",
    lastMessage: "See you after lecture",
    lastMessageTime: "11:00",
    unread: 0,
    online: true,
  },
]

describe("MessengerSidebar pagination defaults and error state", () => {
  it("hides the load-more button and error alert when pagination flags are omitted", () => {
    const i18n = createI18nInstance("en")
    render(
      <I18nextProvider i18n={i18n}>
        <MessengerSidebar
          isMobile={false}
          contacts={contacts}
          selectedChatId={null}
          setIsNewChatModalOpen={vi.fn()}
          onLoadMoreChats={vi.fn(async () => undefined)}
        />
      </I18nextProvider>
    )

    expect(
      screen.queryByRole("button", { name: "Load more conversations" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Loading more conversations…" })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("renders an enabled load-more button and no alert when only hasMoreChats is provided", () => {
    const i18n = createI18nInstance("en")
    const onLoadMoreChats = vi.fn(async () => undefined)
    render(
      <I18nextProvider i18n={i18n}>
        <MessengerSidebar
          isMobile={false}
          contacts={contacts}
          selectedChatId={null}
          setIsNewChatModalOpen={vi.fn()}
          hasMoreChats
          onLoadMoreChats={onLoadMoreChats}
        />
      </I18nextProvider>
    )

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    const loadMoreButton = screen.getByRole("button", { name: "Load more conversations" })
    expect(loadMoreButton).toBeEnabled()

    fireEvent.click(loadMoreButton)
    expect(onLoadMoreChats).toHaveBeenCalledTimes(1)
  })

  it("shows the pagination error alert and retry button when loading more conversations fails", () => {
    const i18n = createI18nInstance("en")
    const onLoadMoreChats = vi.fn(async () => undefined)
    render(
      <I18nextProvider i18n={i18n}>
        <MessengerSidebar
          isMobile={false}
          contacts={contacts}
          selectedChatId={null}
          setIsNewChatModalOpen={vi.fn()}
          hasMoreChats
          moreChatsError
          onLoadMoreChats={onLoadMoreChats}
        />
      </I18nextProvider>
    )

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn't load more conversations. Try again."
    )
    const retryButton = screen.getByRole("button", { name: "Try again" })
    expect(retryButton).toBeEnabled()

    fireEvent.click(retryButton)
    expect(onLoadMoreChats).toHaveBeenCalledTimes(1)
  })
})
