type FocusTrapModule = typeof import("focus-trap")
type ApiClientModule = typeof import("@/api/client")

import type { ComponentProps } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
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
})
