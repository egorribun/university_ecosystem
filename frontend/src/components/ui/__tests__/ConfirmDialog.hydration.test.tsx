import { act, screen, waitFor } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { hydrateRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ConfirmDialog } from "@/components/ui/ConfirmDialog"

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

function confirmDialog(open: boolean, isLoading = false) {
  return (
    <ConfirmDialog
      open={open}
      isLoading={isLoading}
      title="Delete item?"
      message="This cannot be undone."
      confirmText="Delete"
      cancelText="Cancel"
      onConfirm={() => {}}
      onCancel={() => {}}
    />
  )
}

// A closed dialog renders no portal at all, so pages that server-render it (even
// where a document exists, as in jsdom) never hand the server renderer a portal.
// Hydrating that markup must not report a mismatch, and opening afterwards must
// portal the overlay to <body>, outside MainLayout's <main> stacking context.
describe("ConfirmDialog during hydration", () => {
  it("server-renders a closed dialog as nothing, hydrates it, and portals when opened", () => {
    const onRecoverableError = vi.fn()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const markup = renderToString(confirmDialog(false))
    expect(markup).toBe("")
    container = document.createElement("div")
    container.innerHTML = markup
    document.body.appendChild(container)

    act(() => {
      root = hydrateRoot(container!, confirmDialog(false), { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
    expect(document.querySelector("[role='alertdialog']")).toBeNull()

    act(() => root!.render(confirmDialog(true)))
    const overlay = document.querySelector("[role='alertdialog']")!
    expect(overlay.parentElement?.parentElement).toBe(document.body)
    expect(container.contains(overlay)).toBe(false)
  })

  it("contains focus in a dialog that is already open when the page hydrates", async () => {
    const markup = renderToString(confirmDialog(true))
    expect(markup).toBe("")
    container = document.createElement("div")
    container.innerHTML = markup
    document.body.appendChild(container)

    act(() => {
      root = hydrateRoot(container!, confirmDialog(true))
    })

    await waitFor(() => expect(screen.getByRole("alertdialog")).toHaveFocus())
  })

  it("contains focus in a loading dialog that is already open when the page hydrates", async () => {
    const onRecoverableError = vi.fn()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const markup = renderToString(confirmDialog(true, true))
    expect(markup).toBe("")
    container = document.createElement("div")
    container.innerHTML = markup
    document.body.appendChild(container)

    act(() => {
      root = hydrateRoot(container!, confirmDialog(true, true), { onRecoverableError })
    })

    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole("alertdialog")).toHaveFocus())
  })
})
