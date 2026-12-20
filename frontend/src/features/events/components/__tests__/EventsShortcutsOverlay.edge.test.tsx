import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import { EventsShortcutsOverlay } from "../EventsShortcutsOverlay"

afterEach(() => {
  cleanup()
  if (vi.isFakeTimers()) {
    act(() => {
      vi.runOnlyPendingTimers()
    })
    vi.useRealTimers()
  }
})

describe("EventsShortcutsOverlay edge behavior", () => {
  it("loads required namespaces and renders accessible title, description, actions, and close control", () => {
    vi.useFakeTimers()
    const lazyI18n = createLazyI18n({ events: enEvents, common: enCommon })
    render(
      <I18nextProvider i18n={lazyI18n}>
        <EventsShortcutsOverlay />
      </I18nextProvider>
    )

    fireEvent.keyDown(document.body, { key: "?" })

    const dialog = screen.getByRole("dialog", { name: enEvents.keyboard.overlayTitle })
    expect(dialog).toHaveAccessibleDescription(enEvents.keyboard.pressToClose)
    expect(dialog).toHaveAttribute("aria-modal", "true")
    expect(dialog).toHaveAttribute("tabindex", "-1")
    expect(within(dialog).getByRole("button", { name: enCommon.buttons.close })).toBeInTheDocument()

    const expectedShortcuts = [
      { key: "J", label: enEvents.keyboard.next },
      { key: "K", label: enEvents.keyboard.prev },
      { key: "Enter", label: enEvents.keyboard.open },
      { key: "R", label: enEvents.keyboard.register },
      { key: "Esc", label: enEvents.keyboard.deselect },
      { key: "?", label: enEvents.keyboard.toggleHelp },
    ]
    const terms = Array.from(dialog.querySelectorAll("dt")).map((el) => el.textContent)
    const keys = Array.from(dialog.querySelectorAll("dd kbd")).map((el) => el.textContent)
    expect(terms).toEqual(expectedShortcuts.map((item) => item.label))
    expect(keys).toEqual(expectedShortcuts.map((item) => item.key))
  })

  it("prevents default keyboard behavior for '?' toggle and Escape close when open", () => {
    vi.useFakeTimers()
    const lazyI18n = createLazyI18n({ events: enEvents, common: enCommon })
    render(
      <I18nextProvider i18n={lazyI18n}>
        <EventsShortcutsOverlay />
      </I18nextProvider>
    )

    const closedEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(document.body, closedEscape)
    expect(closedEscape.defaultPrevented).toBe(false)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    const openShortcut = new KeyboardEvent("keydown", {
      key: "?",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(document.body, openShortcut)
    expect(openShortcut.defaultPrevented).toBe(true)
    expect(screen.getByRole("dialog", { name: enEvents.keyboard.overlayTitle })).toBeInTheDocument()

    act(() => {
      vi.runOnlyPendingTimers()
    })

    const closeEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(document.body, closeEscape)
    expect(closeEscape.defaultPrevented).toBe(true)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("keeps the focus trap active when Escape originates in an input or unrelated dialog", () => {
    vi.useFakeTimers()
    const lazyI18n = createLazyI18n({ events: enEvents, common: enCommon })
    render(
      <I18nextProvider i18n={lazyI18n}>
        <button type="button">Opener</button>
        <input aria-label="Inline editor" />
        <div role="dialog" aria-label="External panel">
          <button type="button">External action</button>
        </div>
        <EventsShortcutsOverlay />
        <button type="button">Outside control</button>
      </I18nextProvider>
    )

    const opener = screen.getByRole("button", { name: "Opener" })
    const editor = screen.getByRole("textbox", { name: "Inline editor" })
    const externalAction = screen.getByRole("button", { name: "External action" })
    opener.focus()

    fireEvent.keyDown(opener, { key: "?" })
    const helpDialog = screen.getByRole("dialog", { name: enEvents.keyboard.overlayTitle })
    act(() => {
      vi.runOnlyPendingTimers()
    })
    expect(helpDialog).toHaveFocus()

    const editorEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(editor, editorEscape)
    act(() => {
      vi.runOnlyPendingTimers()
    })
    expect(editorEscape.defaultPrevented).toBe(false)
    expect(helpDialog).toBeInTheDocument()
    expect(helpDialog).toHaveFocus()

    const externalEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(externalAction, externalEscape)
    act(() => {
      vi.runOnlyPendingTimers()
    })
    expect(externalEscape.defaultPrevented).toBe(false)
    expect(helpDialog).toBeInTheDocument()
    expect(helpDialog).toHaveFocus()

    const trappedTab = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(helpDialog, trappedTab)
    expect(trappedTab.defaultPrevented).toBe(true)
    expect(helpDialog).toHaveFocus()
  })
})
