import { useState } from "react"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { ForwardModal } from "../ForwardModal"
import type { Contact } from "../types"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => true }))
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("@/components/media/SmartImage", () => ({ default: () => null }))

it("keeps actual trap navigation on destination buttons and activates them with Space", async () => {
  const rects = vi
    .spyOn(HTMLElement.prototype, "getClientRects")
    .mockReturnValue([new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList)
  const onSelect = vi.fn()
  const contacts: Contact[] = [
    {
      id: "one",
      name: "First chat",
      avatar: "",
      lastMessage: "",
      lastMessageTime: "",
      unread: 0,
      online: true,
    },
    {
      id: "two",
      name: "Second chat",
      avatar: "",
      lastMessage: "",
      lastMessageTime: "",
      unread: 0,
      online: false,
    },
  ]
  function Harness() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open picker
        </button>
        <button type="button">Outside</button>
        <ForwardModal
          open={open}
          onClose={() => setOpen(false)}
          contacts={contacts}
          onSelect={onSelect}
        />
      </>
    )
  }
  const view = render(<Harness />)
  try {
    const user = userEvent.setup()
    const trigger = screen.getByRole("button", { name: "Open picker" })
    await user.click(trigger)
    await user.tab()
    expect(screen.getByRole("button", { name: "common:buttons.close" })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("textbox", { name: "messenger:search" })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("button", { name: "First chat" })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("button", { name: "Second chat" })).toHaveFocus()
    await user.keyboard(" ")
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("two")
    await user.tab()
    expect(screen.getByRole("button", { name: "common:buttons.close" })).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole("button", { name: "Second chat" })).toHaveFocus()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  } finally {
    view.unmount()
    rects.mockRestore()
  }
})
