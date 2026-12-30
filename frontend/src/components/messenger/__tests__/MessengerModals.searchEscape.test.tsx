import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

import type { Chat } from "@/api/chat"
import { ForwardModal } from "@/components/messenger/ForwardModal"
import { GroupInfoPanel } from "@/components/messenger/GroupInfoPanel"
import { NewChatModal } from "@/components/messenger/NewChatModal"
import type { Contact } from "@/components/messenger/types"
import { SearchDialog } from "@/components/search/SearchDialog"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { createI18nInstance } from "@/i18n/config"

type FocusTrapModule = typeof import("focus-trap")
type RouterModule = typeof import("@tanstack/react-router")

// Keep the real focus-trap stack and keyboard handling; jsdom has no layout.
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
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<RouterModule>()),
  useNavigate: () => vi.fn(),
}))
vi.mock("@/api/client", () => ({ default: { get: vi.fn() } }))
vi.mock("@/hooks/useDebounced", () => ({
  useDebounced: <T,>(value: T) => value,
}))
vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => <img alt={alt} src={srcRaw} />,
}))

const groupChat: Chat = {
  id: "group-1",
  chat_type: "group",
  name: "Study Group",
  created_by: "owner-1",
  participants: [
    {
      id: "owner-1",
      full_name: "Olga Owner",
      avatar_url: null,
      email: "",
      is_active: true,
    },
  ],
  unread_count: 0,
  created_at: "2026-06-01T00:00:00Z",
  updated_at: "2026-06-01T00:00:00Z",
}

const forwardContacts: Contact[] = [
  {
    id: "contact-1",
    name: "Olga Owner",
    avatar: "",
    lastMessage: "Hello",
    lastMessageTime: "10:00",
    unread: 0,
    online: true,
  },
]

const testClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

/** One of the messenger dialogs beside the application search. */
function modalUi(kind: "modal" | "panel" | "forward", open: boolean, onClose: () => void) {
  return (
    <I18nextProvider i18n={createI18nInstance("en")}>
      <AppShellProvider>
        <QueryClientProvider client={testClient}>
          <SearchDialog />
          {kind === "modal" ? (
            <NewChatModal
              open={open}
              onClose={onClose}
              onSelect={vi.fn()}
              onCreateGroup={vi.fn()}
            />
          ) : kind === "panel" ? (
            <GroupInfoPanel
              open={open}
              onClose={onClose}
              chat={groupChat}
              currentUserId="owner-1"
              presenceMap={{}}
              onRename={vi.fn()}
              onAddMember={vi.fn()}
              onRemoveMember={vi.fn()}
            />
          ) : (
            <ForwardModal
              open={open}
              onClose={onClose}
              contacts={forwardContacts}
              onSelect={vi.fn()}
            />
          )}
        </QueryClientProvider>
      </AppShellProvider>
    </I18nextProvider>
  )
}

describe("Escape when SearchDialog is open over messenger modals", () => {
  it("closes only SearchDialog when opened over NewChatModal", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <I18nextProvider i18n={createI18nInstance("en")}>
        <AppShellProvider>
          <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
          >
            <SearchDialog />
            <NewChatModal open onClose={onClose} onSelect={vi.fn()} onCreateGroup={vi.fn()} />
          </QueryClientProvider>
        </AppShellProvider>
      </I18nextProvider>
    )

    const modal = screen.getByRole("dialog")
    await waitFor(() => expect(modal).toBeInTheDocument())
    act(() => {
      fireEvent.keyDown(modal, { key: "k", ctrlKey: true })
    })
    const search = screen.getByRole("textbox", { name: "Search the application" })
    await waitFor(() => expect(search).toHaveFocus())

    await user.keyboard("{Escape}")

    await waitFor(() => expect(search).not.toBeInTheDocument())
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    // With the search gone the modal listens for Escape again.
    await user.keyboard("{Escape}")
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("closes only SearchDialog when opened over GroupInfoPanel", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <I18nextProvider i18n={createI18nInstance("en")}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <SearchDialog />
          <GroupInfoPanel
            open
            onClose={onClose}
            chat={groupChat}
            currentUserId="owner-1"
            presenceMap={{}}
            onRename={vi.fn()}
            onAddMember={vi.fn()}
            onRemoveMember={vi.fn()}
          />
        </QueryClientProvider>
      </I18nextProvider>
    )

    const panel = screen.getByRole("dialog")
    await waitFor(() => expect(panel).toBeInTheDocument())
    act(() => {
      fireEvent.keyDown(panel, { key: "k", ctrlKey: true })
    })
    const search = screen.getByRole("textbox", { name: "Search the application" })
    await waitFor(() => expect(search).toHaveFocus())

    await user.keyboard("{Escape}")

    await waitFor(() => expect(search).not.toBeInTheDocument())
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    // With the search gone the modal listens for Escape again.
    await user.keyboard("{Escape}")
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("closes only SearchDialog when opened over ForwardModal", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(modalUi("forward", true, onClose))

    const modal = screen.getByRole("dialog")
    await waitFor(() => expect(modal).toBeInTheDocument())
    act(() => {
      fireEvent.keyDown(modal, { key: "k", ctrlKey: true })
    })
    const search = screen.getByRole("textbox", { name: "Search the application" })
    await waitFor(() => expect(search).toHaveFocus())

    await user.keyboard("{Escape}")

    await waitFor(() => expect(search).not.toBeInTheDocument())
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    // With the search gone the modal listens for Escape again.
    await user.keyboard("{Escape}")
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("leaves the discard question open when Escape closes a search above it", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(modalUi("panel", true, onClose))

    await user.click(screen.getByRole("button", { name: "Rename group" }))
    const name = screen.getByRole("textbox", { name: "Group name" })
    await user.clear(name)
    await user.type(name, "Another name")
    await user.click(screen.getByRole("button", { name: "Close" }))
    const question = await screen.findByRole("alertdialog")

    act(() => {
      fireEvent.keyDown(question, { key: "k", ctrlKey: true })
    })
    const search = screen.getByRole("textbox", { name: "Search the application" })
    await waitFor(() => expect(search).toHaveFocus())
    await user.keyboard("{Escape}")

    await waitFor(() => expect(search).not.toBeInTheDocument())
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it.each(["modal", "panel", "forward"] as const)(
    "leaves the %s open when something inside already answered Escape",
    async (kind) => {
      const user = userEvent.setup()
      const onClose = vi.fn()
      render(modalUi(kind, true, onClose))
      const dialog = screen.getByRole("dialog")

      const answered = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      })
      answered.preventDefault()
      act(() => {
        dialog.dispatchEvent(answered)
      })
      expect(onClose).not.toHaveBeenCalled()

      await user.keyboard("{Escape}")
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    }
  )

  it.each(["modal", "panel", "forward"] as const)(
    "listens for Escape again when the %s is reopened after closing under a search",
    async (kind) => {
      const user = userEvent.setup()
      const onClose = vi.fn()
      const view = render(modalUi(kind, true, onClose))

      act(() => {
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "k", ctrlKey: true })
      })
      const search = screen.getByRole("textbox", { name: "Search the application" })
      await waitFor(() => expect(search).toHaveFocus())
      view.rerender(modalUi(kind, false, onClose))
      await user.keyboard("{Escape}")
      await waitFor(() => expect(search).not.toBeInTheDocument())

      view.rerender(modalUi(kind, true, onClose))
      await screen.findByRole("dialog")
      await user.keyboard("{Escape}")
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    }
  )
})
