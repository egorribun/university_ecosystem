import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

type FocusTrapModule = typeof import("focus-trap")

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<FocusTrapModule>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { ...options?.tabbableOptions, displayCheck: "none" },
      }),
  }
})
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { Dialog, DialogContent } from "@/components/settings/ui/Dialogs"

describe("Settings Dialog with a kept focus trap", () => {
  it("hands every Escape to the owner while it stays open", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <>
        <button type="button">outside</button>
        <Dialog open onClose={onClose} keepTrapOnEscape>
          <DialogContent>
            <input aria-label="name" />
          </DialogContent>
        </Dialog>
      </>
    )
    await waitFor(() => expect(screen.getByRole("textbox", { name: "name" })).toHaveFocus())

    await user.keyboard("{Escape}")
    await user.keyboard("{Escape}")
    await user.tab()

    expect(onClose).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("textbox", { name: "name" })).toHaveFocus()
  })
})
