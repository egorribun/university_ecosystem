type FocusTrapModule = typeof import("focus-trap")
type ApiClientModule = typeof import("@/api/client")

import type { ComponentProps } from "react"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Chat } from "@/api/chat"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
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
  default: ({ alt, srcRaw, fallback }: { alt?: string; srcRaw?: string; fallback?: string }) => (
    <img
      alt={alt}
      src={srcRaw}
      onError={(event) => {
        event.currentTarget.setAttribute("src", fallback ?? "")
      }}
    />
  ),
}))

import useFocusTrap from "@/hooks/useFocusTrap"
import { GroupInfoPanel } from "@/components/messenger/GroupInfoPanel"

type PanelProps = ComponentProps<typeof GroupInfoPanel>

const OWNER_ID = "owner-1"
const MEMBER_ID = "member-2"

const buildGroupChat = (
  name: string | null = "Study Group",
  ownerAvatar: string | null = null
): Chat => ({
  id: "group-1",
  chat_type: "group",
  name,
  created_by: OWNER_ID,
  participants: [
    {
      id: OWNER_ID,
      full_name: "Olga Owner",
      avatar_url: ownerAvatar,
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

function OtherModal({ open }: { open: boolean }) {
  const ref = useFocusTrap<HTMLDivElement>({
    active: open,
    returnFocus: true,
    escapeDeactivates: false,
  })
  if (!open) return null
  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Other dialog">
      <button type="button">Other action</button>
    </div>
  )
}

const queryClients: QueryClient[] = []

function renderPanel(overrides: Partial<PanelProps> = {}, initialOtherOpen = false) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  queryClients.push(queryClient)
  const i18n = createI18nInstance("en")
  const onClose = overrides.onClose ?? vi.fn()
  const onRename = overrides.onRename ?? vi.fn()
  const onAddMember = overrides.onAddMember ?? vi.fn()
  const onRemoveMember = overrides.onRemoveMember ?? vi.fn()
  const baseProps: PanelProps = {
    open: true,
    onClose,
    chat: buildGroupChat(),
    currentUserId: OWNER_ID,
    presenceMap: {},
    onRename,
    onAddMember,
    onRemoveMember,
    ...overrides,
  }
  const wrap = (props: PanelProps, otherOpen: boolean) => (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <GroupInfoPanel {...props} />
        <OtherModal open={otherOpen} />
      </QueryClientProvider>
    </I18nextProvider>
  )
  const view = render(wrap(baseProps, initialOtherOpen))
  return {
    onClose,
    onRename,
    onAddMember,
    onRemoveMember,
    rerenderPanel: (next: Partial<PanelProps>, otherOpen = initialOtherOpen) =>
      view.rerender(wrap({ ...baseProps, ...next }, otherOpen)),
  }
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

describe("GroupInfoPanel edge cases", () => {
  it("marks the group dialog as modal", () => {
    renderPanel()

    const dialog = screen.getByRole("dialog", { name: "Study Group" })
    expect(dialog).toHaveAttribute("aria-modal", "true")
  })

  it("closes immediately when an untouched draft started with surrounding whitespace", () => {
    const { onClose, rerenderPanel } = renderPanel({ chat: buildGroupChat("  Study Group  ") })
    openRenameEditor()

    rerenderPanel({ chat: buildGroupChat("Renamed Elsewhere") })
    fireEvent.click(screen.getByRole("button", { name: "Close" }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("closes immediately when a padded draft matches the current group name", () => {
    const { onClose, rerenderPanel } = renderPanel()
    openRenameEditor("  Saved Name  ")

    rerenderPanel({ chat: buildGroupChat("Saved Name") })
    fireEvent.click(screen.getByRole("button", { name: "Close" }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("closes immediately when a draft matches a current name with surrounding whitespace", () => {
    const { onClose, rerenderPanel } = renderPanel()
    openRenameEditor("Saved Name")

    rerenderPanel({ chat: buildGroupChat("  Saved Name  ") })
    fireEvent.click(screen.getByRole("button", { name: "Close" }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("closes immediately on Escape when chat becomes null after clearing the rename draft", () => {
    const { onClose, rerenderPanel } = renderPanel()
    openRenameEditor("")

    rerenderPanel({ chat: null })
    fireEvent.keyDown(document, { key: "Escape" })

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("closes immediately when a null-name draft is untouched and another renamed it", () => {
    const { onClose, rerenderPanel } = renderPanel({ chat: buildGroupChat(null) })
    openRenameEditor()

    rerenderPanel({ chat: buildGroupChat("Renamed Elsewhere") })
    fireEvent.click(screen.getByRole("button", { name: "Close" }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("ignores Escape while another dialog trap is open and resumes after close", () => {
    const { onClose, rerenderPanel } = renderPanel()

    rerenderPanel({}, true)
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).not.toHaveBeenCalled()

    rerenderPanel({}, false)
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("resets paused focus-trap state when closed externally while another dialog is open", () => {
    const { onClose, rerenderPanel } = renderPanel()

    rerenderPanel({}, true)
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).not.toHaveBeenCalled()

    rerenderPanel({ open: false }, true)
    rerenderPanel({ open: false }, false)
    rerenderPanel({ open: true }, false)

    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("ignores Escape events that were already default-prevented", () => {
    const { onClose } = renderPanel()

    const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    event.preventDefault()
    document.dispatchEvent(event)

    expect(onClose).not.toHaveBeenCalled()
  })

  it("ignores Escape from another dialog while the discard confirmation is open", () => {
    const { onClose, rerenderPanel } = renderPanel()
    openRenameEditor("Draft Name")
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    expectConfirmationOpen()

    rerenderPanel({}, true)
    const otherButton = screen.getByRole("button", { name: "Other action" })
    fireEvent.keyDown(otherButton, { key: "Escape" })

    expectConfirmationOpen()
    expect(onClose).not.toHaveBeenCalled()

    rerenderPanel({ chat: null }, true)
    expect(() => fireEvent.keyDown(otherButton, { key: "Escape" })).not.toThrow()
    expectConfirmationOpen()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("dismisses the discard confirmation on Escape originating inside the panel dialog", () => {
    const { onClose } = renderPanel()
    openRenameEditor("Draft Name")
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    expectConfirmationOpen()

    fireEvent.keyDown(screen.getByRole("button", { name: "Close" }), { key: "Escape" })

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: "Study Group" })).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Draft Name")
    expect(onClose).not.toHaveBeenCalled()
  })

  it("focuses the rename input, sets maxLength 128, and blocks resubmission while saving", () => {
    const { onRename, rerenderPanel } = renderPanel()
    const input = openRenameEditor()

    expect(input).toHaveFocus()
    expect(input).toHaveAttribute("maxLength", "128")

    fireEvent.change(input, { target: { value: "Beta Team" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(onRename).toHaveBeenCalledTimes(1)

    rerenderPanel({ isRenaming: true })
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()

    fireEvent.keyDown(input, { key: "Enter" })
    expect(onRename).toHaveBeenCalledTimes(1)
  })

  it("closes the rename editor without saving when submitting whitespace via Enter", () => {
    const { onRename } = renderPanel()
    const input = openRenameEditor("   ")

    fireEvent.keyDown(input, { key: "Enter" })

    expect(screen.queryByRole("textbox", { name: "Group name" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Rename group" })).toBeInTheDocument()
    expect(onRename).not.toHaveBeenCalled()
  })

  it("closes the rename editor when the server confirms a trimmed version of the draft", () => {
    const { onRename } = renderPanel()
    openRenameEditor("  Night shift  ")
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    expect(onRename).toHaveBeenCalledWith("Night shift", expect.any(Function))
    const onRenamed = vi.mocked(onRename).mock.calls[0]?.[1]
    if (!onRenamed) throw new Error("Expected onRenamed callback")

    act(() => onRenamed())

    expect(screen.queryByRole("textbox", { name: "Group name" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Rename group" })).toBeInTheDocument()
  })

  it("focuses the add-member search input, sets its placeholder, and resets it on cancel", () => {
    renderPanel()

    fireEvent.click(screen.getByRole("button", { name: "Add members" }))
    const search = screen.getByRole("textbox", { name: "Search users" })
    expect(search).toHaveFocus()
    expect(search).toHaveAttribute("placeholder", "Search users")

    fireEvent.change(search, { target: { value: "N" } })
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

    expect(screen.queryByRole("textbox", { name: "Search users" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Add members" }))
    expect(screen.getByRole("textbox", { name: "Search users" })).toHaveValue("")
  })

  it("resets add-member search visibility and query when closed externally", () => {
    const { rerenderPanel } = renderPanel()

    fireEvent.click(screen.getByRole("button", { name: "Add members" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Search users" }), {
      target: { value: "N" },
    })

    rerenderPanel({ open: false })
    rerenderPanel({ open: true })

    expect(screen.queryByRole("textbox", { name: "Search users" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Add members" }))
    expect(screen.getByRole("textbox", { name: "Search users" })).toHaveValue("")
  })

  it("hides empty search message while loading and shows it after empty results", async () => {
    let resolveSearch!: (value: { data: [] }) => void
    const pending = new Promise<{ data: [] }>((resolve) => {
      resolveSearch = resolve
    })
    mocks.apiGet.mockReturnValueOnce(pending)
    renderPanel()

    fireEvent.click(screen.getByRole("button", { name: "Add members" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Search users" }), {
      target: { value: "Nina" },
    })

    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(1))
    expect(screen.queryByText("No users found matching your search")).not.toBeInTheDocument()

    await act(async () => {
      resolveSearch({ data: [] })
      await pending
    })
    expect(await screen.findByText("No users found matching your search")).toBeInTheDocument()
  })

  it("hides the empty search message when user search fails", async () => {
    mocks.apiGet.mockRejectedValueOnce(new Error("Search unavailable"))
    renderPanel()

    fireEvent.click(screen.getByRole("button", { name: "Add members" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Search users" }), {
      target: { value: "Nina" },
    })

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load users")
    expect(screen.queryByText("No users found matching your search")).not.toBeInTheDocument()
  })

  it("hides empty state, disables add while pending, and falls back avatars", async () => {
    mocks.apiGet.mockResolvedValueOnce({
      data: [
        { id: "new-1", full_name: "Nina New", avatar_url: null },
        { id: "new-2", full_name: "Nick Next", avatar_url: "https://example.com/nick.png" },
      ],
    })
    renderPanel({ isAddingMember: true })

    fireEvent.click(screen.getByRole("button", { name: "Add members" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Search users" }), {
      target: { value: "Ni" },
    })

    const ninaButton = await screen.findByRole("button", { name: "Nina New" })
    const nickButton = screen.getByRole("button", { name: "Nick Next" })

    expect(screen.queryByText("No users found matching your search")).not.toBeInTheDocument()
    expect(ninaButton).toBeDisabled()
    expect(nickButton).toBeDisabled()

    const ninaImg = ninaButton.querySelector("img")
    const nickImg = nickButton.querySelector("img")
    if (!ninaImg || !nickImg) throw new Error("Expected avatar images inside result buttons")

    expect(ninaImg).toHaveAttribute("src", AVATAR_PLACEHOLDER_URL)
    expect(nickImg).toHaveAttribute("src", "https://example.com/nick.png")

    fireEvent.error(nickImg)
    expect(nickImg).toHaveAttribute("src", AVATAR_PLACEHOLDER_URL)
  })

  it("uses member avatar URLs and falls back for missing or broken images", () => {
    renderPanel({ chat: buildGroupChat("Study Group", "https://example.com/olga.png") })

    const items = within(screen.getByRole("list", { name: "2 members" })).getAllByRole("listitem")
    const ownerImg = items[0]?.querySelector("img")
    const memberImg = items[1]?.querySelector("img")
    if (!ownerImg || !memberImg) throw new Error("Expected avatar images inside member rows")

    expect(ownerImg).toHaveAttribute("src", "https://example.com/olga.png")
    expect(memberImg).toHaveAttribute("src", AVATAR_PLACEHOLDER_URL)

    fireEvent.error(ownerImg)
    expect(ownerImg).toHaveAttribute("src", AVATAR_PLACEHOLDER_URL)
  })

  it("shows row leave for non-owners and interpolates the owner remove label", () => {
    const memberView = renderPanel({ currentUserId: MEMBER_ID })
    const memberList = screen.getByRole("list", { name: "2 members" })
    const rowLeave = within(memberList).getByRole("button", { name: "Leave group" })

    fireEvent.click(rowLeave)
    expect(memberView.onRemoveMember).toHaveBeenCalledExactlyOnceWith(MEMBER_ID)

    memberView.rerenderPanel({ currentUserId: OWNER_ID })
    expect(screen.getByRole("button", { name: "Remove Mike Member" })).toBeInTheDocument()
  })

  it("ignores footer leave when currentUserId is omitted", () => {
    const { onRemoveMember } = renderPanel({ currentUserId: undefined })

    fireEvent.click(screen.getByRole("button", { name: "Leave group" }))

    expect(onRemoveMember).not.toHaveBeenCalled()
  })
})
