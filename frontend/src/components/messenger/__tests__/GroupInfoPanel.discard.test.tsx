type FocusTrapModule = typeof import("focus-trap")
type ApiClientModule = typeof import("@/api/client")

import { useState, type ComponentProps } from "react"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat } from "@/api/chat"
import { createI18nInstance } from "@/i18n/config"

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
}))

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

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<ApiClientModule>()
  return {
    ...actual,
    default: { ...actual.default, get: mocks.apiGet },
  }
})

vi.mock("@/hooks/useDebounced", () => ({
  useDebounced: <T,>(value: T) => value,
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, srcRaw }: { alt?: string; srcRaw?: string }) => <img alt={alt} src={srcRaw} />,
}))

import { GroupInfoPanel } from "@/components/messenger/GroupInfoPanel"

type CloseTrigger = "escape" | "close" | "backdrop"
type PanelProps = ComponentProps<typeof GroupInfoPanel>

const OWNER_ID = "owner-1"
const MEMBER_ID = "member-2"

const buildGroupChat = (name: string | null = "Study Group"): Chat => ({
  id: "group-1",
  chat_type: "group",
  name,
  created_by: OWNER_ID,
  participants: [
    {
      id: OWNER_ID,
      full_name: "Olga Owner",
      avatar_url: null,
      email: "",
      is_active: true,
    },
    {
      id: MEMBER_ID,
      full_name: "Mike Member",
      avatar_url: null,
      email: "",
      is_active: false,
    },
  ],
  unread_count: 0,
  created_at: "2026-06-01T00:00:00Z",
  updated_at: "2026-06-01T00:00:00Z",
})

const queryClients: QueryClient[] = []

function renderPanel(overrides: Partial<PanelProps> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  queryClients.push(queryClient)
  const i18n = createI18nInstance("en")
  const onClose = overrides.onClose ?? vi.fn()
  const onRename = overrides.onRename ?? vi.fn()
  const baseProps: PanelProps = {
    open: true,
    onClose,
    chat: buildGroupChat(),
    currentUserId: OWNER_ID,
    presenceMap: {},
    onRename,
    onAddMember: vi.fn(),
    onRemoveMember: vi.fn(),
    ...overrides,
  }
  const wrap = (props: PanelProps) => (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <GroupInfoPanel {...props} />
      </QueryClientProvider>
    </I18nextProvider>
  )
  const view = render(wrap(baseProps))
  return {
    onClose,
    onRename,
    rerenderPanel: (next: Partial<PanelProps>) => view.rerender(wrap({ ...baseProps, ...next })),
  }
}

function getBackdrop() {
  const backdrop = screen.getByRole("dialog").parentElement
  if (!(backdrop instanceof HTMLElement)) {
    throw new Error("Expected a backdrop element wrapping the dialog")
  }
  return backdrop
}

function closeBy(trigger: CloseTrigger) {
  if (trigger === "escape") {
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    return
  }
  if (trigger === "close") {
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    return
  }
  fireEvent.click(getBackdrop())
}

function openRenameEditor(value?: string) {
  fireEvent.click(screen.getByRole("button", { name: "Rename group" }))
  const input = screen.getByRole("textbox", { name: "Group name" })
  if (value !== undefined) {
    fireEvent.change(input, { target: { value } })
  }
  return input
}

function expectConfirmationOpen() {
  const confirmation = screen.getByRole("alertdialog")
  expect(
    within(confirmation).getByRole("heading", { name: "Discard your changes?" })
  ).toBeInTheDocument()
  expect(
    within(confirmation).getByText("You have unsaved changes. Do you want to discard them?")
  ).toBeInTheDocument()
  expect(within(confirmation).getByRole("button", { name: "Keep editing" })).toBeInTheDocument()
  expect(within(confirmation).getByRole("button", { name: "Discard changes" })).toBeInTheDocument()
  return confirmation
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.apiGet.mockResolvedValue({ data: [] })
})

afterEach(() => {
  for (const client of queryClients) client.clear()
  queryClients.length = 0
  vi.restoreAllMocks()
})

describe("GroupInfoPanel discard confirmation", () => {
  it.each(["close", "backdrop", "escape"] as const)(
    "closes immediately on %s when the rename editor is closed",
    (trigger) => {
      const { onClose } = renderPanel()

      closeBy(trigger)

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    }
  )

  it.each(["close", "backdrop", "escape"] as const)(
    "closes immediately on %s when the rename draft is unchanged",
    (trigger) => {
      const { onClose } = renderPanel()
      openRenameEditor("Study Group")

      closeBy(trigger)

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    }
  )

  it.each(["close", "backdrop", "escape"] as const)(
    "closes immediately on %s when the rename draft only adds surrounding whitespace",
    (trigger) => {
      const { onClose } = renderPanel()
      openRenameEditor("  Study Group  ")

      closeBy(trigger)

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    }
  )

  it.each(["", "   "])("closes immediately when chat name is null and the draft is %j", (draft) => {
    const { onClose } = renderPanel({ chat: buildGroupChat(null) })
    openRenameEditor(draft)

    closeBy("close")

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it.each(["close", "backdrop", "escape"] as const)(
    "asks on %s when a different group name has been typed",
    (trigger) => {
      const { onClose, onRename } = renderPanel()
      openRenameEditor("Beta Team")

      closeBy(trigger)

      expectConfirmationOpen()
      expect(onClose).not.toHaveBeenCalled()
      expect(onRename).not.toHaveBeenCalled()
    }
  )

  it.each(["save", "document"] as const)(
    "asks on Escape dispatched from %s outside the rename input",
    (source) => {
      const { onClose, onRename } = renderPanel()
      openRenameEditor("Beta Team")

      if (source === "save") {
        fireEvent.keyDown(screen.getByRole("button", { name: "Save" }), { key: "Escape" })
      } else {
        fireEvent.keyDown(document, { key: "Escape" })
      }

      expectConfirmationOpen()
      expect(onClose).not.toHaveBeenCalled()
      expect(onRename).not.toHaveBeenCalled()
    }
  )

  it.each(["close", "backdrop", "escape"] as const)(
    "asks on %s when chat name is null and a name has been typed",
    (trigger) => {
      const { onClose, onRename } = renderPanel({ chat: buildGroupChat(null) })
      openRenameEditor("Named Group")

      closeBy(trigger)

      expectConfirmationOpen()
      expect(onClose).not.toHaveBeenCalled()
      expect(onRename).not.toHaveBeenCalled()
    }
  )

  it("cancels inline rename on input Escape without asking or closing the panel", () => {
    const { onClose, onRename } = renderPanel()
    const input = openRenameEditor("Discarded Name")

    fireEvent.keyDown(input, { key: "Escape" })

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.queryByRole("textbox", { name: "Group name" })).not.toBeInTheDocument()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(onRename).not.toHaveBeenCalled()

    closeBy("escape")
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("keeps the panel open and draft intact when clicking Keep editing without reaching the backdrop", () => {
    const { onClose, onRename } = renderPanel()
    openRenameEditor("Draft Name")

    closeBy("backdrop")
    const confirmation = expectConfirmationOpen()
    const confirmationOverlay = confirmation.parentElement
    if (!(confirmationOverlay instanceof HTMLElement)) {
      throw new Error("Expected confirmation overlay element")
    }

    fireEvent.click(confirmationOverlay)
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()

    fireEvent.click(within(confirmation).getByRole("button", { name: "Keep editing" }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Draft Name")
    expect(onClose).not.toHaveBeenCalled()
    expect(onRename).not.toHaveBeenCalled()
  })

  it("keeps the panel open and draft intact when pressing Escape on the confirmation dialog", async () => {
    const user = userEvent.setup()
    const { onClose, onRename } = renderPanel()
    openRenameEditor("Draft Name")

    const closeButton = screen.getByRole("button", { name: "Close" })
    closeButton.focus()
    fireEvent.click(closeButton)

    const confirmation = expectConfirmationOpen()
    const keepEditing = within(confirmation).getByRole("button", { name: "Keep editing" })
    await waitFor(() => expect(keepEditing).toHaveFocus())

    await user.keyboard("{Escape}")

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Draft Name")
    expect(onClose).not.toHaveBeenCalled()
    expect(onRename).not.toHaveBeenCalled()
    await waitFor(() => expect(closeButton).toHaveFocus())
  })

  it("dismisses only the confirmation dialog on document Escape", () => {
    const { onClose } = renderPanel()
    openRenameEditor("Draft Name")

    closeBy("escape")
    expectConfirmationOpen()

    fireEvent.keyDown(document, { key: "Escape" })

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Draft Name")
    expect(onClose).not.toHaveBeenCalled()
  })

  it("calls onClose once and does not call onRename when discarding changes", () => {
    const { onClose, onRename } = renderPanel()
    openRenameEditor("Draft Name")

    closeBy("close")
    const confirmation = expectConfirmationOpen()
    fireEvent.click(within(confirmation).getByRole("button", { name: "Discard changes" }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onRename).not.toHaveBeenCalled()
  })

  function startRename(name: string) {
    const panel = renderPanel()
    openRenameEditor(name)
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    panel.rerenderPanel({ isRenaming: true })
    const onRenamed = vi.mocked(panel.onRename).mock.calls[0]![1]!
    return {
      ...panel,
      // The server has the name: the callback runs as the mutation settles.
      succeed: () =>
        act(() => {
          onRenamed()
          panel.rerenderPanel({ isRenaming: false })
        }),
      fail: () => panel.rerenderPanel({ isRenaming: false }),
    }
  }

  it.each(["close", "backdrop", "escape"] as const)(
    "asks nothing on %s while a rename is saved, then closes by itself",
    (trigger) => {
      const { onClose, succeed } = startRename("Draft Name")

      closeBy(trigger)

      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(screen.getByRole("status")).toHaveTextContent("Saving…")
      expect(onClose).not.toHaveBeenCalled()

      succeed()

      expect(onClose).toHaveBeenCalledOnce()
    }
  )

  it("keeps the panel and the name when the rename it waited for fails", () => {
    const { onClose, fail } = startRename("Draft Name")
    closeBy("close")

    fail()

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Draft Name")
    closeBy("close")
    expectConfirmationOpen()
  })

  it("forgets the wish to close once the rename it waited for fails", () => {
    const { onClose, fail } = startRename("Draft Name")
    closeBy("close")
    fail()

    // Giving the name up ends the editor; the panel was not asked to close again.
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Group name" }), { key: "Escape" })

    expect(screen.queryByRole("textbox", { name: "Group name" })).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("stays open after a rename during which nobody asked to close", () => {
    const { onClose, succeed } = startRename("Draft Name")

    succeed()

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole("textbox", { name: "Group name" })).not.toBeInTheDocument()
  })

  it("keeps a name typed since when the saved one lands", () => {
    const { onClose, succeed } = startRename("Draft Name")
    fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
      target: { value: "Newer Name" },
    })
    closeBy("close")

    succeed()

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Newer Name")
  })

  it("keeps the name field on Escape while the name is saved", () => {
    const { onClose } = startRename("Draft Name")

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Group name" }), { key: "Escape" })

    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Draft Name")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("forgets the wish to close when the panel is closed from outside", () => {
    const { onClose, rerenderPanel, succeed } = startRename("Draft Name")
    closeBy("close")

    rerenderPanel({ open: false, isRenaming: true })
    rerenderPanel({ open: true, isRenaming: true })
    succeed()

    expect(onClose).not.toHaveBeenCalled()
  })

  it.each(["close", "backdrop", "escape"] as const)(
    "asks nothing on %s when the group is renamed by another under an untouched editor",
    (trigger) => {
      const { onClose, rerenderPanel } = renderPanel()
      openRenameEditor()

      rerenderPanel({ chat: buildGroupChat("Renamed Elsewhere") })
      closeBy(trigger)

      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(onClose).toHaveBeenCalledTimes(1)
    }
  )

  it("asks nothing once the typed name is the one the group has now", () => {
    const { onClose, rerenderPanel } = renderPanel()
    openRenameEditor("Saved Name")

    rerenderPanel({ chat: buildGroupChat("Saved Name") })
    closeBy("close")

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("gives the focus back to the button that opened the panel once discarded", async () => {
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    queryClients.push(queryClient)
    const i18n = createI18nInstance("en")
    function Page() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            open group info
          </button>
          <GroupInfoPanel
            open={open}
            onClose={() => setOpen(false)}
            chat={buildGroupChat()}
            currentUserId={OWNER_ID}
            presenceMap={{}}
            onRename={vi.fn()}
            onAddMember={vi.fn()}
            onRemoveMember={vi.fn()}
          />
        </>
      )
    }
    render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <Page />
        </QueryClientProvider>
      </I18nextProvider>
    )
    const opener = screen.getByRole("button", { name: "open group info" })
    await user.click(opener)
    openRenameEditor("Draft Name")
    screen.getByRole("button", { name: "Close" }).focus()
    await user.keyboard("{Escape}")
    const confirmation = expectConfirmationOpen()
    await user.click(within(confirmation).getByRole("button", { name: "Discard changes" }))

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it("handles chat becoming null while a rename draft is open without throwing", () => {
    const { onClose, onRename, rerenderPanel } = renderPanel()
    openRenameEditor("Draft Name")

    expect(() => rerenderPanel({ open: true, chat: null })).not.toThrow()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    fireEvent.keyDown(document, { key: "Escape" })
    const confirmation = expectConfirmationOpen()
    fireEvent.click(within(confirmation).getByRole("button", { name: "Discard changes" }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onRename).not.toHaveBeenCalled()
  })

  it("drops an open confirmation dialog when closed externally", () => {
    const { onClose, rerenderPanel } = renderPanel()
    openRenameEditor("Draft Name")

    closeBy("escape")
    expectConfirmationOpen()

    rerenderPanel({ open: false })
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    rerenderPanel({ open: true })
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.queryByRole("textbox", { name: "Group name" })).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })
})
