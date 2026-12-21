import { useState } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import { ContactList } from "@/components/messenger/ContactList"
import type { Contact } from "@/components/messenger/types"
import { createI18nInstance } from "@/i18n/config"

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: {
    count: number
    getItemKey: (index: number) => string | number | bigint
    estimateSize: () => number
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: Math.min(options.count, 10) }, (_, index) => ({
        index,
        key: options.getItemKey(index),
        start: index * options.estimateSize(),
      })),
    getTotalSize: () => options.count * options.estimateSize(),
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => <img alt={alt} src={srcRaw} />,
}))

const buildContact = (id: string, name: string): Contact => ({
  id,
  name,
  avatar: "",
  lastMessage: "Latest message",
  lastMessageTime: "10:15",
  unread: 0,
  online: false,
})

const buildContacts = (count: number): Contact[] =>
  Array.from({ length: count }, (_, index) =>
    buildContact(`contact-${index}`, `Conversation ${index}`)
  )

describe("ContactList virtualization and focus preservation", () => {
  it("renders all 50 contacts inline and virtualizes once the list exceeds 50 items", () => {
    const i18n = createI18nInstance("en")
    const onSelect = vi.fn()

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ContactList contacts={buildContacts(50)} selectedId={null} onSelect={onSelect} />
      </I18nextProvider>
    )

    expect(screen.getByRole("list", { name: "Conversations" })).toBeInTheDocument()
    const inlineItems = screen.getAllByRole("listitem")
    expect(inlineItems).toHaveLength(50)

    rerender(
      <I18nextProvider i18n={i18n}>
        <ContactList contacts={buildContacts(51)} selectedId={null} onSelect={onSelect} />
      </I18nextProvider>
    )

    const virtualizedItems = screen.getAllByRole("listitem")
    expect(virtualizedItems).toHaveLength(10)
  })

  it('does not steal focus to a contact whose id is "null" when no navigation is pending', () => {
    const i18n = createI18nInstance("en")

    function Harness() {
      const [showList, setShowList] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setShowList(true)}>
            Show conversations
          </button>
          {showList ? (
            <ContactList
              contacts={[buildContact("null", "Archive")]}
              selectedId={null}
              onSelect={vi.fn()}
            />
          ) : null}
        </div>
      )
    }

    render(
      <I18nextProvider i18n={i18n}>
        <Harness />
      </I18nextProvider>
    )

    const trigger = screen.getByRole("button", { name: "Show conversations" })
    trigger.focus()
    expect(trigger).toHaveFocus()

    fireEvent.click(trigger)

    expect(screen.getByRole("button", { name: /Archive/ })).toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })
})
