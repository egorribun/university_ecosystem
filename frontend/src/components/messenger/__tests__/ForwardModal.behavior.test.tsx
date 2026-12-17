import { useLayoutEffect } from "react"
import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ForwardModal } from "@/components/messenger/ForwardModal"
import type { Contact } from "@/components/messenger/types"
import { createI18nInstance } from "@/i18n/config"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => <img alt={alt} src={srcRaw} />,
}))

const sampleContacts: Contact[] = [
  {
    id: "chat-1",
    name: "John Doe",
    avatar: "",
    lastMessage: "See you in class",
    lastMessageTime: "09:30",
    unread: 0,
    online: true,
  },
  {
    id: "chat-2",
    name: "Jane Smith",
    avatar: "",
    lastMessage: "Notes uploaded",
    lastMessageTime: "10:00",
    unread: 1,
    online: false,
  },
]

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ForwardModal accessibility and state preservation", () => {
  it("exposes the dialog accessible description and search placeholder in English", () => {
    const i18n = createI18nInstance("en")
    render(
      <I18nextProvider i18n={i18n}>
        <ForwardModal open onClose={vi.fn()} contacts={sampleContacts} onSelect={vi.fn()} />
      </I18nextProvider>
    )

    const dialog = screen.getByRole("dialog", { name: "Forward to…" })
    expect(dialog).toHaveAccessibleDescription("Forward to…")

    const searchBox = screen.getByRole("textbox", { name: "Search" })
    expect(searchBox).toHaveAttribute("placeholder", "Search")
  })

  it("preserves search text typed during initial layout when opening", () => {
    const i18n = createI18nInstance("en")

    function OpenWithLayoutTyping() {
      useLayoutEffect(() => {
        const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Search" })
        const valueSetter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value"
        )?.set
        valueSetter?.call(input, "Jane")
        input.dispatchEvent(new Event("input", { bubbles: true }))
      }, [])

      return <ForwardModal open onClose={vi.fn()} contacts={sampleContacts} onSelect={vi.fn()} />
    }

    render(
      <I18nextProvider i18n={i18n}>
        <OpenWithLayoutTyping />
      </I18nextProvider>
    )

    expect(screen.getByRole("textbox", { name: "Search" })).toHaveValue("Jane")
    expect(screen.getByRole("button", { name: /Jane Smith/ })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /John Doe/ })).not.toBeInTheDocument()
  })
})
