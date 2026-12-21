import { useLayoutEffect, type ReactNode } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { createI18nInstance } from "@/i18n/config"

type ApiClientModule = typeof import("@/api/client")

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
}))

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<ApiClientModule>()
  return {
    ...actual,
    default: { get: mocks.apiGet },
  }
})

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => <img alt={alt} src={srcRaw} />,
}))

import { NewChatModal } from "@/components/messenger/NewChatModal"

const renderWithProviders = (ui: ReactNode) => {
  const queryClient = new QueryClient()
  const i18n = createI18nInstance("en")
  return render(
    <I18nextProvider i18n={i18n}>
      <AppShellProvider>
        <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
      </AppShellProvider>
    </I18nextProvider>
  )
}

beforeEach(() => {
  mocks.apiGet.mockResolvedValue({ data: [] })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("NewChatModal keyboard, focus-trap, and layout interactions", () => {
  it("invokes onClose exactly once on a single Escape press with the real focus trap active", () => {
    const onClose = vi.fn()
    renderWithProviders(<NewChatModal open onClose={onClose} onSelect={vi.fn()} />)

    const dialog = screen.getByRole("dialog", { name: "New chat" })
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })
    act(() => {
      dialog.dispatchEvent(tabEvent)
    })
    expect(tabEvent.defaultPrevented).toBe(true)

    fireEvent.keyDown(dialog, { key: "Escape" })

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("preserves the Group tab selection clicked during initial layout on open", () => {
    function OpenWithLayoutGroupTab() {
      useLayoutEffect(() => {
        screen.getByRole("tab", { name: "Group" }).click()
      }, [])

      return <NewChatModal open onClose={vi.fn()} onSelect={vi.fn()} onCreateGroup={vi.fn()} />
    }

    renderWithProviders(<OpenWithLayoutGroupTab />)

    expect(screen.getByRole("tab", { name: "Group" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("heading", { name: "New group" })).toBeInTheDocument()
  })

  it("uses roving tabindex and idempotent Home and End keys in the mode tablist", () => {
    renderWithProviders(
      <NewChatModal open onClose={vi.fn()} onSelect={vi.fn()} onCreateGroup={vi.fn()} />
    )

    const directTab = screen.getByRole("tab", { name: "Direct" })
    const groupTab = screen.getByRole("tab", { name: "Group" })

    expect(directTab).toHaveAttribute("tabindex", "0")
    expect(groupTab).toHaveAttribute("tabindex", "-1")

    directTab.focus()
    fireEvent.keyDown(directTab, { key: "Home" })
    expect(directTab).toHaveAttribute("aria-selected", "true")
    expect(directTab).toHaveAttribute("tabindex", "0")
    expect(directTab).toHaveFocus()
    expect(groupTab).toHaveAttribute("aria-selected", "false")
    expect(groupTab).toHaveAttribute("tabindex", "-1")

    fireEvent.keyDown(directTab, { key: "End" })
    expect(groupTab).toHaveAttribute("aria-selected", "true")
    expect(groupTab).toHaveAttribute("tabindex", "0")
    expect(groupTab).toHaveFocus()
    expect(directTab).toHaveAttribute("aria-selected", "false")
    expect(directTab).toHaveAttribute("tabindex", "-1")

    fireEvent.keyDown(groupTab, { key: "End" })
    expect(groupTab).toHaveAttribute("aria-selected", "true")
    expect(groupTab).toHaveAttribute("tabindex", "0")
    expect(groupTab).toHaveFocus()
    expect(directTab).toHaveAttribute("aria-selected", "false")
    expect(directTab).toHaveAttribute("tabindex", "-1")
  })

  it("clamps ArrowDown on the last search result option to focus that last option", async () => {
    mocks.apiGet.mockResolvedValue({
      data: [
        {
          id: "u1",
          full_name: "Alice Doe",
          email: "alice@example.invalid",
          avatar_url: null,
        },
        {
          id: "u2",
          full_name: "Bob Roe",
          email: "bob@example.invalid",
          avatar_url: null,
        },
      ],
    })

    renderWithProviders(<NewChatModal open onClose={vi.fn()} onSelect={vi.fn()} />)

    const searchInput = screen.getByRole("textbox", { name: "Search users" })
    fireEvent.change(searchInput, { target: { value: "oe" } })

    const firstOption = await screen.findByRole("option", { name: /Alice Doe/ })
    const lastOption = screen.getByRole("option", { name: /Bob Roe/ })

    firstOption.focus()
    expect(firstOption).toHaveFocus()

    fireEvent.keyDown(lastOption, { key: "ArrowDown" })
    expect(lastOption).toHaveFocus()
  })
})
