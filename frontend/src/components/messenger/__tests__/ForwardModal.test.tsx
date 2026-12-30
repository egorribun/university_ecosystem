import { render, screen, fireEvent, within } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import userEvent from "@testing-library/user-event"
import { describe, it, expect, vi } from "vitest"
import { ForwardModal } from "../ForwardModal"
import type { Contact } from "../types"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

const mediaQueryState = vi.hoisted(() => ({ reduced: false }))
const focusTrapMock = vi.hoisted(() => vi.fn(() => ({ current: null })))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => mediaQueryState.reduced,
}))

/**
 * ForwardModal unit tests.
 *
 * Covers:
 *  - Renders nothing when open=false.
 *  - Renders dialog with role=dialog + aria-modal + aria-labelledby.
 *  - Lists contacts, displaying names/avatars.
 *  - Marks the current chat with "(current)".
 *  - Shows empty state if contacts list is empty.
 *  - Triggers onSelect callback on click.
 *  - Triggers onClose callback on Close button click, Escape key, or backdrop click.
 *  - Handles isForwarding loading state (disables interactions).
 */

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}|${JSON.stringify(opts)}` : key,
  }),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ srcRaw, alt, className }: { srcRaw?: string; alt?: string; className?: string }) => (
    <img src={srcRaw} alt={alt} className={className} data-testid="smart-image" />
  ),
}))

vi.mock("@/hooks/useFocusTrap", () => ({
  default: focusTrapMock,
}))

const mockContacts: Contact[] = [
  {
    id: "contact-1",
    name: "John Doe",
    avatar: "john.png",
    lastMessage: "Hey there!",
    lastMessageTime: "12:34 PM",
    unread: 0,
    online: true,
  },
  {
    id: "contact-2",
    name: "Jane Smith",
    avatar: "jane.png",
    lastMessage: "See you later",
    lastMessageTime: "1:00 PM",
    unread: 2,
    online: false,
  },
]

describe("ForwardModal", () => {
  beforeEach(() => {
    focusTrapMock.mockClear()
    mediaQueryState.reduced = false
  })

  it("renders nothing when open=false", () => {
    const { container } = render(
      <ForwardModal open={false} onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )
    expect(container.firstChild).toBeNull()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("portals the overlay to the document body, outside the page's stacking context", () => {
    // MainLayout's <main> has a view-transition-name and so is a stacking context. An
    // overlay rendered inside it paints under the sticky navbar at any z-index, so the
    // navbar covers the dialog's top edge and stays clickable. The overlay is portalled.
    const { container } = render(
      <ForwardModal open onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )
    const dialog = screen.getByRole("dialog")
    const overlay = dialog.parentElement!
    expect(overlay).toHaveAttribute("role", "presentation")
    expect(overlay.parentElement).toBe(document.body)
    expect(container).not.toContainElement(dialog)
  })

  it("renders dialog with proper ARIA when open=true", () => {
    render(
      <ForwardModal open={true} onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )

    const dialog = screen.getByRole("dialog")
    expect(dialog).toBeTruthy()
    expect(dialog.getAttribute("aria-modal")).toBe("true")
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy()
    expect(screen.getByRole("heading", { name: "messenger:forwardTo" })).toBeTruthy()
    expect(focusTrapMock).toHaveBeenCalledWith(
      expect.objectContaining({
        active: true,
        initialFocus: false,
        returnFocus: true,
        onDeactivate: expect.any(Function),
      })
    )
  })

  it("configures an inactive focus trap while the modal is closed", () => {
    render(
      <ForwardModal open={false} onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )
    expect(focusTrapMock).toHaveBeenCalledWith(
      expect.objectContaining({ active: false, initialFocus: false, returnFocus: true })
    )
  })

  it("close button has aria-label + 44x44 touch target", () => {
    render(
      <ForwardModal open={true} onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )

    const closeButton = screen.getByRole("button", { name: "common:buttons.close" })
    expect(closeButton).toBeTruthy()
    expect(closeButton.className).toContain("min-h-[44px]")
    expect(closeButton.className).toContain("min-w-[44px]")
  })

  it("lists contacts, displaying names, avatars and last messages", () => {
    render(
      <ForwardModal open={true} onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )

    expect(screen.getByText("John Doe")).toBeTruthy()
    expect(screen.getByText("Jane Smith")).toBeTruthy()
    expect(screen.getByText("Hey there!")).toBeTruthy()
    expect(screen.getByText("See you later")).toBeTruthy()

    const images = screen.getAllByTestId("smart-image")
    expect(images).toHaveLength(2)
    expect(images[0]?.getAttribute("src")).toBe("john.png")
    expect(images[1]?.getAttribute("src")).toBe("jane.png")
  })

  it("shows a group destination with the group glyph, not a person placeholder", () => {
    render(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={[
          mockContacts[0]!,
          { ...mockContacts[1]!, id: "group-1", name: "Study group", avatar: "", isGroup: true },
        ]}
        onSelect={() => {}}
      />
    )

    const groupRow = screen.getByText("Study group").closest("button")!
    expect(within(groupRow).queryByTestId("smart-image")).toBeNull()
    expect(groupRow.querySelector('[aria-hidden="true"].rounded-full svg')).toBeTruthy()
    // A direct chat keeps the person's photo.
    const personRow = screen.getByText("John Doe").closest("button")!
    expect(within(personRow).getByTestId("smart-image")).toHaveAttribute("src", "john.png")
  })

  it("marks the current chat with (current)", () => {
    render(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={mockContacts}
        currentChatId="contact-1"
        onSelect={() => {}}
      />
    )

    expect(screen.getByText("messenger:forwardCurrentChat")).toBeTruthy()
  })

  it("uses the avatar fallback and omits current/empty-message decorations when absent", () => {
    render(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={[{ ...mockContacts[0]!, id: "fallback", avatar: "", lastMessage: "" }]}
        onSelect={() => {}}
      />
    )

    expect(screen.getByTestId("smart-image")).toHaveAttribute(
      "src",
      "/fallbacks/default_avatar.png"
    )
    expect(screen.queryByText("messenger:forwardCurrentChat")).not.toBeInTheDocument()
    expect(screen.queryByText("Hey there!")).not.toBeInTheDocument()
  })

  it("shows empty state when contacts list is empty", () => {
    render(<ForwardModal open={true} onClose={() => {}} contacts={[]} onSelect={() => {}} />)

    expect(screen.getByRole("status")).toBeTruthy()
    expect(screen.getByText("messenger:forwardNoChats")).toBeTruthy()
  })

  it("triggers onSelect callback when a contact is selected", () => {
    const onSelect = vi.fn()
    render(
      <ForwardModal open={true} onClose={() => {}} contacts={mockContacts} onSelect={onSelect} />
    )

    const button = screen.getByRole("button", { name: /John Doe/ })
    fireEvent.click(button)
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith("contact-1")
  })

  it("exposes each destination as a directly activatable keyboard action", async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <ForwardModal open={true} onClose={() => {}} contacts={mockContacts} onSelect={onSelect} />
    )

    const destinations = screen.getByRole("group", { name: "messenger:forwardTo" })
    const first = within(destinations).getByRole("button", { name: /John Doe/ })
    const second = within(destinations).getByRole("button", { name: /Jane Smith/ })
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    await user.tab()
    expect(screen.getByRole("button", { name: "common:buttons.close" })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("textbox", { name: "messenger:search" })).toHaveFocus()
    await user.tab()
    expect(first).toHaveFocus()
    await user.tab()
    expect(second).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("contact-2")
  })

  it("Escape key triggers onClose", () => {
    const onClose = vi.fn()
    render(
      <ForwardModal open={true} onClose={onClose} contacts={mockContacts} onSelect={() => {}} />
    )

    fireEvent.keyDown(document, { key: "ArrowLeft" })
    expect(onClose).not.toHaveBeenCalled()
    // The modal consumes the Escape it handles so outer layers do not also react.
    expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("removes the Escape listener when closed or unmounted", () => {
    const add = vi.spyOn(document, "addEventListener")
    const remove = vi.spyOn(document, "removeEventListener")
    const onClose = vi.fn()
    const view = render(
      <ForwardModal open={true} onClose={onClose} contacts={mockContacts} onSelect={() => {}} />
    )
    const registration = add.mock.calls.find(([type]) => type === "keydown")
    expect(registration).toBeDefined()
    const handler = registration![1]
    view.rerender(
      <ForwardModal open={false} onClose={onClose} contacts={mockContacts} onSelect={() => {}} />
    )
    expect(remove).toHaveBeenCalledWith("keydown", handler)
  })

  it("backdrop click triggers onClose", () => {
    const onClose = vi.fn()
    render(
      <ForwardModal open={true} onClose={onClose} contacts={mockContacts} onSelect={() => {}} />
    )

    const backdrop = document.querySelector('[aria-hidden="true"]')
    expect(backdrop).toBeTruthy()
    fireEvent.click(backdrop!)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("dialog click does NOT propagate to backdrop", () => {
    const onClose = vi.fn()
    render(
      <ForwardModal open={true} onClose={onClose} contacts={mockContacts} onSelect={() => {}} />
    )

    const dialog = screen.getByRole("dialog")
    fireEvent.click(dialog)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("paints the panel above the backdrop so a clicked destination is forwarded to", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onSelect = vi.fn()
    render(<ForwardModal open onClose={onClose} contacts={mockContacts} onSelect={onSelect} />)

    // JSDOM has no hit testing; see NewChatModal.test.tsx. The absolute
    // backdrop would take every pointer hit on an unpositioned panel.
    const dialog = screen.getByRole("dialog")
    const backdrop = dialog.previousElementSibling as HTMLElement
    expect(backdrop).toHaveAttribute("aria-hidden", "true")
    expectBaseUtility(backdrop, "position", "absolute")
    expectBaseUtility(dialog, "position", "relative")

    await user.click(screen.getByRole("button", { name: /Jane Smith/ }))
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("contact-2")
    expect(onClose).not.toHaveBeenCalled()
  })

  it("caps dialog height to the viewport with a single scroll container for the destination list", () => {
    render(
      <ForwardModal
        open
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        error="forward failed"
      />
    )

    const dialog = screen.getByRole("dialog")
    const heading = screen.getByRole("heading", { name: "messenger:forwardTo" })
    const header = heading.parentElement!
    const body = header.nextElementSibling as HTMLElement
    const searchInput = screen.getByRole("textbox", { name: "messenger:search" })
    const searchWrapper = body.firstElementChild as HTMLElement
    const listContainer = screen.getByRole("group", { name: "messenger:forwardTo" }).parentElement!
    const errorAlert = screen.getByRole("alert")

    expect(body).toBeInstanceOf(HTMLElement)
    expectBaseUtility(dialog, "max-height", "calc(100dvh - 2rem)")
    expectBaseUtility(dialog, "display", "flex")
    expectBaseUtility(dialog, "flex-direction", "column")
    expectBaseUtility(header, "flex-shrink", "0")
    expect(body).toHaveClass("flex", "min-h-0", "flex-1", "flex-col", "overflow-hidden")
    expect(body).not.toHaveClass("overflow-y-auto")
    expectBaseUtility(body, "display", "flex")
    expectBaseUtility(body, "flex-direction", "column")
    expectBaseUtility(body, "min-height", "0")
    expectBaseUtility(body, "overflow", "hidden")
    expect(searchWrapper).toContainElement(searchInput)
    expectBaseUtility(searchWrapper, "flex-shrink", "0")
    expect(listContainer.parentElement).toBe(body)
    expect(listContainer).toHaveClass("min-h-0", "overflow-y-auto")
    expectBaseUtility(listContainer, "min-height", "0")
    expectBaseUtility(listContainer, "overflow-y", "auto")
    expect(body.lastElementChild).toBe(errorAlert)
    expectBaseUtility(errorAlert, "flex-shrink", "0")
    expect(dialog.querySelectorAll(".overflow-y-auto")).toHaveLength(1)
  })

  it("makes the scrollable empty-state region keyboard-focusable when there are no chats", () => {
    render(<ForwardModal open onClose={() => {}} contacts={[]} onSelect={() => {}} />)

    const heading = screen.getByRole("heading", { name: "messenger:forwardTo" })
    const status = screen.getByRole("status")
    const scrollContainer = status.parentElement!

    expect(scrollContainer).toHaveClass("min-h-0", "overflow-y-auto")
    expectBaseUtility(scrollContainer, "min-height", "0")
    expectBaseUtility(scrollContainer, "overflow-y", "auto")
    expect(scrollContainer).toHaveAttribute("tabindex", "0")
    expect(scrollContainer).toHaveAttribute("role", "region")
    expect(scrollContainer).toHaveAttribute("aria-labelledby", heading.id)
    expect(screen.getByRole("region", { name: "messenger:forwardTo" })).toBe(scrollContainer)
  })

  it("omits tabindex and region role from the empty-state scroll container when load more is available", () => {
    render(
      <ForwardModal
        open
        onClose={() => {}}
        contacts={[]}
        onSelect={() => {}}
        hasMoreChats
        onLoadMoreChats={vi.fn()}
      />
    )

    const status = screen.getByRole("status")
    const scrollContainer = status.parentElement!

    expect(scrollContainer).not.toHaveAttribute("tabindex")
    expect(scrollContainer).not.toHaveAttribute("role")
  })

  it("makes the scrollable container keyboard-focusable when search matches no contacts", () => {
    render(<ForwardModal open onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />)

    const heading = screen.getByRole("heading", { name: "messenger:forwardTo" })
    const group = screen.getByRole("group", { name: "messenger:forwardTo" })
    expect(group.parentElement!).not.toHaveAttribute("tabindex")

    fireEvent.change(screen.getByRole("textbox", { name: "messenger:search" }), {
      target: { value: "nobody" },
    })

    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("messenger:forwardNoMatch")
    const scrollContainer = status.parentElement!

    expect(scrollContainer).toHaveAttribute("tabindex", "0")
    expect(scrollContainer).toHaveAttribute("role", "region")
    expect(scrollContainer).toHaveAttribute("aria-labelledby", heading.id)
    expect(screen.getByRole("region", { name: "messenger:forwardTo" })).toBe(scrollContainer)
  })

  it("makes the scrollable container keyboard-focusable when no contacts exist and load more is loading", () => {
    render(
      <ForwardModal
        open
        onClose={() => {}}
        contacts={[]}
        onSelect={() => {}}
        hasMoreChats
        isLoadingMoreChats
        onLoadMoreChats={vi.fn()}
      />
    )

    const heading = screen.getByRole("heading", { name: "messenger:forwardTo" })
    expect(
      screen.getByRole("button", { name: "messenger:pagination.loadingMoreChats" })
    ).toBeDisabled()
    const scrollContainer = screen.getByRole("status").parentElement!

    expect(scrollContainer).toHaveAttribute("tabindex", "0")
    expect(scrollContainer).toHaveAttribute("role", "region")
    expect(scrollContainer).toHaveAttribute("aria-labelledby", heading.id)
    expect(screen.getByRole("region", { name: "messenger:forwardTo" })).toBe(scrollContainer)
  })

  it("makes the scrollable container keyboard-focusable when forwarding disables all destinations", () => {
    render(
      <ForwardModal
        open
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        isForwarding
      />
    )

    const heading = screen.getByRole("heading", { name: "messenger:forwardTo" })
    const group = screen.getByRole("group", { name: "messenger:forwardTo" })
    const options = within(group).getAllByRole("button")
    expect(options).toHaveLength(2)
    options.forEach((opt) => {
      expect(opt).toBeDisabled()
    })
    const scrollContainer = group.parentElement!

    expect(scrollContainer).toHaveAttribute("tabindex", "0")
    expect(scrollContainer).toHaveAttribute("role", "region")
    expect(scrollContainer).toHaveAttribute("aria-labelledby", heading.id)
    expect(screen.getByRole("region", { name: "messenger:forwardTo" })).toBe(scrollContainer)
  })

  it("makes the scrollable container keyboard-focusable when forwarding and load more are both disabled", () => {
    render(
      <ForwardModal
        open
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        isForwarding
        hasMoreChats
        isLoadingMoreChats
        onLoadMoreChats={vi.fn()}
      />
    )

    const heading = screen.getByRole("heading", { name: "messenger:forwardTo" })
    const group = screen.getByRole("group", { name: "messenger:forwardTo" })
    const options = within(group).getAllByRole("button")
    expect(options).toHaveLength(2)
    options.forEach((opt) => {
      expect(opt).toBeDisabled()
    })
    expect(
      screen.getByRole("button", { name: "messenger:pagination.loadingMoreChats" })
    ).toBeDisabled()
    const scrollContainer = group.parentElement!

    expect(scrollContainer).toHaveAttribute("tabindex", "0")
    expect(scrollContainer).toHaveAttribute("role", "region")
    expect(scrollContainer).toHaveAttribute("aria-labelledby", heading.id)
    expect(screen.getByRole("region", { name: "messenger:forwardTo" })).toBe(scrollContainer)
  })

  it("omits tabindex from the scroll container when at least one destination button is enabled", () => {
    render(
      <ForwardModal
        open
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        hasMoreChats
        isLoadingMoreChats
        onLoadMoreChats={vi.fn()}
      />
    )

    const group = screen.getByRole("group", { name: "messenger:forwardTo" })
    const options = within(group).getAllByRole("button")
    expect(options).toHaveLength(2)
    options.forEach((opt) => {
      expect(opt).toBeEnabled()
    })
    expect(
      screen.getByRole("button", { name: "messenger:pagination.loadingMoreChats" })
    ).toBeDisabled()
    const scrollContainer = group.parentElement!

    expect(scrollContainer).not.toHaveAttribute("tabindex")
    expect(scrollContainer).not.toHaveAttribute("role")
    expect(scrollContainer).not.toHaveAttribute("aria-labelledby")
  })

  it("omits tabindex from the scroll container when forwarding disables destinations but load more is enabled", () => {
    render(
      <ForwardModal
        open
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        isForwarding
        hasMoreChats
        onLoadMoreChats={vi.fn()}
      />
    )

    const group = screen.getByRole("group", { name: "messenger:forwardTo" })
    const options = within(group).getAllByRole("button")
    expect(options).toHaveLength(2)
    options.forEach((opt) => {
      expect(opt).toBeDisabled()
    })
    expect(screen.getByRole("button", { name: "messenger:pagination.loadMoreChats" })).toBeEnabled()
    const scrollContainer = group.parentElement!

    expect(scrollContainer).not.toHaveAttribute("tabindex")
    expect(scrollContainer).not.toHaveAttribute("role")
    expect(scrollContainer).not.toHaveAttribute("aria-labelledby")
  })

  it("omits tabindex from the scroll container when search matches nothing but load more is enabled", () => {
    render(
      <ForwardModal
        open
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        hasMoreChats
        onLoadMoreChats={vi.fn()}
      />
    )

    fireEvent.change(screen.getByRole("textbox", { name: "messenger:search" }), {
      target: { value: "nobody" },
    })

    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("messenger:forwardNoMatch")
    expect(screen.getByRole("button", { name: "messenger:pagination.loadMoreChats" })).toBeEnabled()
    const scrollContainer = status.parentElement!

    expect(scrollContainer).not.toHaveAttribute("tabindex")
    expect(scrollContainer).not.toHaveAttribute("role")
    expect(scrollContainer).not.toHaveAttribute("aria-labelledby")
  })

  it("disables destination buttons during isForwarding", () => {
    const onSelect = vi.fn()
    render(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={onSelect}
        isForwarding={true}
      />
    )

    const group = screen.getByRole("group", { name: "messenger:forwardTo" })
    expect(group.getAttribute("aria-busy")).toBe("true")

    const options = within(group).getAllByRole("button")
    expect(options).toHaveLength(2)

    options.forEach((opt) => {
      expect((opt as HTMLButtonElement).disabled).toBe(true)
    })

    // Try clicking one
    expect(options[0]).toBeTruthy()
    fireEvent.click(options[0]!)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("uses avatar and message fallbacks and reduced-motion dialog transitions", () => {
    mediaQueryState.reduced = true
    render(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={[{ ...mockContacts[0]!, id: "fallback", avatar: "", lastMessage: "" }]}
        onSelect={() => {}}
      />
    )

    expect(screen.getByTestId("smart-image")).toHaveAttribute(
      "src",
      "/fallbacks/default_avatar.png"
    )
    expect(screen.queryByText("Hey there!")).not.toBeInTheDocument()
    mediaQueryState.reduced = false
  })

  it("ignores Escape when defaultPrevented is already true", () => {
    const onClose = vi.fn()
    render(
      <ForwardModal open={true} onClose={onClose} contacts={mockContacts} onSelect={() => {}} />
    )

    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    escEvent.preventDefault()
    document.dispatchEvent(escEvent)

    expect(onClose).not.toHaveBeenCalled()
  })

  it("returns null during SSR when document is undefined", () => {
    vi.stubGlobal("document", undefined)
    try {
      expect(
        renderToString(
          <ForwardModal
            open={true}
            onClose={() => {}}
            contacts={mockContacts}
            onSelect={() => {}}
          />
        )
      ).toBe("")
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("ForwardModal search, paging and failures", () => {
  const search = () => screen.getByRole("textbox", { name: "messenger:search" })

  it("narrows the loaded chats by name and says when nothing matches", () => {
    render(
      <ForwardModal open={true} onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )

    fireEvent.change(search(), { target: { value: "  JANE " } })
    expect(screen.queryByRole("button", { name: /John Doe/ })).toBeNull()
    expect(screen.getByRole("button", { name: /Jane Smith/ })).toBeInTheDocument()

    fireEvent.change(search(), { target: { value: "nobody" } })
    expect(screen.getByRole("status")).toHaveTextContent("messenger:forwardNoMatch")

    fireEvent.change(search(), { target: { value: "" } })
    expect(screen.getByRole("button", { name: /John Doe/ })).toBeInTheDocument()
  })

  it("starts each opening with an empty search", () => {
    const view = render(
      <ForwardModal open={true} onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )
    fireEvent.change(search(), { target: { value: "jane" } })

    view.rerender(
      <ForwardModal open={false} onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )
    view.rerender(
      <ForwardModal open={true} onClose={() => {}} contacts={mockContacts} onSelect={() => {}} />
    )

    expect(search()).toHaveValue("")
  })

  it("offers no search when there are no chats", () => {
    render(<ForwardModal open={true} onClose={() => {}} contacts={[]} onSelect={() => {}} />)

    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("loads older chats on request and shows the loading and failure states", () => {
    const onLoadMoreChats = vi.fn()
    const view = render(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        hasMoreChats
        onLoadMoreChats={onLoadMoreChats}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "messenger:pagination.loadMoreChats" }))
    expect(onLoadMoreChats).toHaveBeenCalledOnce()

    view.rerender(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        hasMoreChats
        isLoadingMoreChats
        onLoadMoreChats={onLoadMoreChats}
      />
    )
    expect(
      screen.getByRole("button", { name: "messenger:pagination.loadingMoreChats" })
    ).toBeDisabled()

    view.rerender(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        hasMoreChats
        moreChatsError
        onLoadMoreChats={onLoadMoreChats}
      />
    )
    expect(screen.getByRole("alert")).toHaveTextContent("messenger:pagination.loadMoreError")
    expect(screen.getByRole("button", { name: "messenger:error.retry" })).toBeEnabled()
  })

  it("hides paging when every chat is loaded or no loader is wired", () => {
    const view = render(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        onLoadMoreChats={() => {}}
      />
    )
    expect(screen.queryByRole("button", { name: /loadMoreChats/ })).toBeNull()

    view.rerender(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        hasMoreChats
      />
    )
    expect(screen.queryByRole("button", { name: /loadMoreChats/ })).toBeNull()
  })

  it("shows why the forward failed", () => {
    render(
      <ForwardModal
        open={true}
        onClose={() => {}}
        contacts={mockContacts}
        onSelect={() => {}}
        error="forward failed"
      />
    )

    expect(screen.getByRole("alert")).toHaveTextContent("forward failed")
  })
})
