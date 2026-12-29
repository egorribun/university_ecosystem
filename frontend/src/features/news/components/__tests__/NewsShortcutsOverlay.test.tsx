/**
 * Smoke + interaction tests for NewsShortcutsOverlay.
 *
 * Mirrors the structure of EventsShortcutsOverlay tests.
 * NewsShortcutsOverlay has one fewer shortcut (no "R" / register)
 * and handles Escape via onKeyDown on the backdrop rather than a global
 * window listener, so that path is also tested here.
 */
import { I18nextProvider } from "react-i18next"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import { createLazyI18n, createSyncI18n } from "@/tests/helpers/lazyI18n"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it } from "vitest"
import { NewsShortcutsOverlay } from "../NewsShortcutsOverlay"

function renderOverlay() {
  return render(<NewsShortcutsOverlay />)
}

function pressKey(key: string, options: KeyboardEventInit = {}) {
  // Dispatch on document.body (an HTMLElement) so the component's
  // `(e.target as HTMLElement).closest(...)` call works in jsdom.
  fireEvent.keyDown(document.body, { key, ...options })
}

afterEach(async () => {
  cleanup()
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
})

describe("NewsShortcutsOverlay", () => {
  it.each(["?", "{Escape}"])("contains focus and closes with %s from inside", async (key) => {
    const user = userEvent.setup()
    render(
      <>
        <button type="button">News trigger</button>
        <NewsShortcutsOverlay />
        <button type="button">Next action</button>
      </>
    )
    const trigger = screen.getByRole("button", { name: "News trigger" })
    trigger.focus()

    await user.keyboard("?")
    const dialog = screen.getByRole("dialog")
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true), {
      timeout: 1000,
    })
    await user.tab()
    expect(dialog.contains(document.activeElement)).toBe(true)
    await user.tab({ shift: true })
    expect(dialog.contains(document.activeElement)).toBe(true)

    await user.keyboard(key)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it("provides a close button without dismissing when reading the card", async () => {
    const user = userEvent.setup()
    renderOverlay()
    pressKey("?")
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveAccessibleName("Keyboard shortcuts")
    expect(dialog).toHaveAccessibleDescription("Press ? or Esc to close")
    const footerHint = within(dialog).getByText("Press ? or Esc to close")
    expect(footerHint).toHaveClass("text-text-secondary")
    expect(footerHint.className).not.toContain("opacity-medium")
    await user.click(within(dialog).getByRole("heading"))
    expect(dialog).toBeInTheDocument()

    const close = within(dialog).getByRole("button", { name: /close|закрыть/i })
    expect(close).toHaveClass("min-h-[44px]", "min-w-[44px]")
    await user.click(close)
    expect(dialog).not.toBeInTheDocument()
  })

  it("does not take over shortcut keys in a different modal", () => {
    render(
      <>
        <div role="dialog" aria-label="Other dialog">
          <button type="button">Other control</button>
        </div>
        <NewsShortcutsOverlay />
      </>
    )
    fireEvent.keyDown(screen.getByRole("button", { name: "Other control" }), { key: "?" })
    expect(screen.getAllByRole("dialog")).toHaveLength(1)
  })

  // ── initial state ──────────────────────────────────────────────────────────
  it("renders nothing by default (overlay is closed)", () => {
    renderOverlay()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  // ── open via keyboard ──────────────────────────────────────────────────────
  it("opens when '?' is pressed", () => {
    renderOverlay()
    pressKey("?")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByRole("document")).toHaveClass("w-full", "max-w-[24rem]")
  })

  it("does NOT open when '?' is pressed with Ctrl modifier", () => {
    renderOverlay()
    pressKey("?", { ctrlKey: true })
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("does NOT open when '?' is pressed with Meta modifier", () => {
    renderOverlay()
    pressKey("?", { metaKey: true })
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  // ── close via keyboard (window listener) ───────────────────────────────────
  it("closes when Escape is pressed via window listener while open", () => {
    renderOverlay()
    pressKey("?")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    pressKey("Escape")
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  // ── close via backdrop onKeyDown ───────────────────────────────────────────
  it("closes when Escape is pressed directly on the backdrop element", () => {
    renderOverlay()
    pressKey("?")
    const dialog = screen.getByRole("dialog")
    fireEvent.keyDown(dialog, { key: "Escape" })
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("stays open when a non-Escape key reaches the backdrop", () => {
    renderOverlay()
    pressKey("?")
    const dialog = screen.getByRole("dialog")

    fireEvent.keyDown(dialog, { key: "Enter" })

    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  // ── toggle behaviour ───────────────────────────────────────────────────────
  it("toggles closed when '?' is pressed a second time", () => {
    renderOverlay()
    pressKey("?")
    pressKey("?")
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  // ── input guard ────────────────────────────────────────────────────────────
  it("does NOT open when '?' is pressed inside a TEXTAREA", () => {
    const { container } = renderOverlay()
    const textarea = document.createElement("textarea")
    container.appendChild(textarea)
    textarea.focus()
    fireEvent.keyDown(textarea, { key: "?" })
    expect(screen.queryByRole("dialog")).toBeNull()
    container.removeChild(textarea)
  })

  // ── backdrop click ─────────────────────────────────────────────────────────
  it("closes when the backdrop is clicked", () => {
    renderOverlay()
    pressKey("?")
    const dialog = screen.getByRole("dialog")
    fireEvent.click(dialog)
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  // ── content ────────────────────────────────────────────────────────────────
  it("renders all shortcut keys when open", () => {
    renderOverlay()
    pressKey("?")
    // 5 shortcut keys for News (no "R" key unlike Events)
    const expectedKeys = ["J", "K", "Enter", "Esc", "?"]
    for (const key of expectedKeys) {
      expect(screen.getAllByText(key).length).toBeGreaterThan(0)
    }
  })

  it("ignores '?' inside an INPUT element", () => {
    render(
      <>
        <input aria-label="Search news" />
        <NewsShortcutsOverlay />
      </>
    )
    const input = screen.getByRole("textbox", { name: "Search news" })
    input.focus()

    fireEvent.keyDown(input, { key: "?" })

    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("prevents default browser action for '?' and for Escape while open", () => {
    renderOverlay()

    const openEvent = new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true })
    act(() => {
      document.body.dispatchEvent(openEvent)
    })
    expect(openEvent.defaultPrevented).toBe(true)
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    const closeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      document.body.dispatchEvent(closeEvent)
    })
    expect(closeEvent.defaultPrevented).toBe(true)
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("marks the dialog backdrop as programmatically focusable and lists translated actions", () => {
    renderOverlay()
    pressKey("?")

    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveAttribute("tabindex", "-1")
    expect(within(dialog).getByText("Next news item")).toBeInTheDocument()
    expect(within(dialog).getByText("Previous news item")).toBeInTheDocument()
    expect(within(dialog).getByText("Open news item")).toBeInTheDocument()
    expect(within(dialog).getByText("Deselect")).toBeInTheDocument()
    expect(within(dialog).getByText("Toggle shortcuts")).toBeInTheDocument()
  })

  it("closes on Escape at the backdrop even when document stops propagation to window", () => {
    const stopEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") event.stopPropagation()
    }
    document.addEventListener("keydown", stopEscape)
    try {
      renderOverlay()
      pressKey("?")
      const dialog = screen.getByRole("dialog")

      fireEvent.keyDown(dialog, { key: "Escape" })

      expect(screen.queryByRole("dialog")).toBeNull()
    } finally {
      document.removeEventListener("keydown", stopEscape)
    }
  })

  it("requests both news and common namespaces on demand and falls back to leaf action names", async () => {
    const lazyI18n = createLazyI18n({
      news: enNews,
      common: enCommon,
    })

    const { unmount } = render(
      <I18nextProvider i18n={lazyI18n}>
        <NewsShortcutsOverlay />
      </I18nextProvider>
    )
    pressKey("?")

    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveAccessibleName("Keyboard shortcuts")
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeInTheDocument()
    expect(within(dialog).getByText("Next news item")).toBeInTheDocument()
    unmount()

    const emptyI18n = createSyncI18n({ en: { news: {}, common: {} } })

    render(
      <I18nextProvider i18n={emptyI18n}>
        <NewsShortcutsOverlay />
      </I18nextProvider>
    )
    pressKey("?")
    const fallbackDialog = screen.getByRole("dialog")
    expect(within(fallbackDialog).getByText("next")).toBeInTheDocument()
    expect(within(fallbackDialog).getByText("prev")).toBeInTheDocument()
    expect(within(fallbackDialog).getByText("open")).toBeInTheDocument()
    expect(within(fallbackDialog).getByText("deselect")).toBeInTheDocument()
    expect(within(fallbackDialog).getByText("toggleHelp")).toBeInTheDocument()
  })

  it("does not preventDefault Escape or release the focus trap when Escape fires inside another dialog", async () => {
    // Focus trap must stay active when Escape targets a sibling dialog.
    const user = userEvent.setup()
    render(
      <>
        <button type="button">Opener</button>
        <div role="dialog" aria-label="Secondary modal">
          <button type="button">Secondary button</button>
        </div>
        <NewsShortcutsOverlay />
      </>
    )
    const opener = screen.getByRole("button", { name: "Opener" })
    opener.focus()

    await user.keyboard("?")
    const overlay = screen.getByRole("dialog", { name: "Keyboard shortcuts" })
    await waitFor(() => expect(overlay.contains(document.activeElement)).toBe(true))

    const secondaryButton = screen.getByRole("button", { name: "Secondary button" })
    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(secondaryButton, escapeEvent)

    expect(escapeEvent.defaultPrevented).toBe(false)
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument()
    expect(opener).not.toHaveFocus()
  })

  it("ignores shortcut keys originating inside an alert dialog", () => {
    render(
      <>
        <div role="alertdialog" aria-label="Confirm">
          <button type="button">Cancel</button>
        </div>
        <NewsShortcutsOverlay />
      </>
    )
    const cancelButton = screen.getByRole("button", { name: "Cancel" })

    fireEvent.keyDown(cancelButton, { key: "?" })
    expect(screen.queryByRole("dialog")).toBeNull()

    pressKey("?")
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    fireEvent.keyDown(cancelButton, { key: "Escape" })
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("ignores keydown events whose target is not an Element", () => {
    renderOverlay()

    expect(() => fireEvent.keyDown(window, { key: "?" })).not.toThrow()
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("ignores '?' and Escape keydown events that are already defaultPrevented", () => {
    renderOverlay()

    const openEvent = new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true })
    openEvent.preventDefault()
    expect(openEvent.defaultPrevented).toBe(true)
    act(() => {
      document.body.dispatchEvent(openEvent)
    })
    expect(screen.queryByRole("dialog")).toBeNull()

    pressKey("?")
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    const closeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    closeEvent.preventDefault()
    expect(closeEvent.defaultPrevented).toBe(true)
    act(() => {
      document.body.dispatchEvent(closeEvent)
    })
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("ignores defaultPrevented Escape keydown events on the backdrop", () => {
    renderOverlay()
    pressKey("?")
    const dialog = screen.getByRole("dialog")

    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    event.preventDefault()
    expect(event.defaultPrevented).toBe(true)
    act(() => {
      dialog.dispatchEvent(event)
    })

    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("opens when '?' is pressed on a non-HTML Element such as SVG", () => {
    const { container } = renderOverlay()
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    container.appendChild(svg)

    fireEvent.keyDown(svg, { key: "?" })

    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("ignores '?' inside a contenteditable element", () => {
    const { container } = renderOverlay()
    const div = document.createElement("div")
    div.setAttribute("contenteditable", "true")
    Object.defineProperty(div, "isContentEditable", { value: true, configurable: true })
    container.appendChild(div)

    fireEvent.keyDown(div, { key: "?" })

    expect(screen.queryByRole("dialog")).toBeNull()
  })
})
