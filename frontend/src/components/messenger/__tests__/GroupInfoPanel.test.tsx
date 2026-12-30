type _MockedModuleType1 = typeof import("@/api/client")
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import type { Chat } from "@/api/chat"

/**
 * GroupInfoPanel unit tests.
 *
 * The security-relevant UI logic is the kick-button gating (owner-only) +
 * the always-present leave action; rename is any-member. Mirrors NewChatModal's
 * mock strategy (i18n passthrough, SmartImage → img, useFocusTrap no-op, api
 * client mocked for the add-member search useQuery).
 */

const mocks = vi.hoisted(() => ({ apiGet: vi.fn() }))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, className }: { alt?: string; className?: string }) => (
    <img alt={alt} className={className} />
  ),
}))

vi.mock("@/hooks/useFocusTrap", () => ({ default: () => ({ current: null }) }))

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return { ...actual, default: { get: mocks.apiGet } }
})

import { GroupInfoPanel, shouldSearchGroupUsers } from "@/components/messenger/GroupInfoPanel"

const wrapper = ({ children }: { children: ReactNode }) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

const OWNER = "owner-id"
const MEMBER = "member-id"

const groupChat = (createdBy: string): Chat => ({
  id: "group-1",
  chat_type: "group",
  name: "Project Alpha",
  created_by: createdBy,
  participants: [
    { id: OWNER, full_name: "Olga Owner", avatar_url: null, is_active: true },
    { id: MEMBER, full_name: "Mike Member", avatar_url: null, is_active: false },
  ] as never,
  unread_count: 0,
  created_at: "2026-06-01T00:00:00Z",
  updated_at: "2026-06-01T00:00:00Z",
})

const baseProps = {
  open: true,
  onClose: vi.fn(),
  presenceMap: {},
  onRename: vi.fn(),
  onAddMember: vi.fn(),
  onRemoveMember: vi.fn(),
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.apiGet.mockResolvedValue({ data: [] })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("GroupInfoPanel", () => {
  it("renders no panel when closed or when no group chat is selected", () => {
    const { rerender } = render(
      <GroupInfoPanel {...baseProps} open={false} chat={groupChat(OWNER)} currentUserId={OWNER} />,
      { wrapper }
    )
    expect(screen.queryByRole("dialog")).toBeNull()

    rerender(<GroupInfoPanel {...baseProps} open chat={null} currentUserId={OWNER} />)
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("renders the group name, member count + owner badge", () => {
    render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />, {
      wrapper,
    })
    expect(screen.getByRole("dialog")).toBeTruthy()
    expect(screen.getByText("Project Alpha")).toBeTruthy()
    // The owner row carries the owner badge.
    expect(screen.getByText("messenger:groupOwner")).toBeTruthy()
  })

  it("renders cleanly under prefers-reduced-motion: reduce", () => {
    const spy = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    }))
    try {
      render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />, {
        wrapper,
      })
      expect(screen.getByRole("dialog")).toBeTruthy()
    } finally {
      spy.mockRestore()
    }
  })

  it("owner sees a kick affordance for OTHER members (not themselves, not the owner)", () => {
    render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />, {
      wrapper,
    })
    // Owner can remove Mike Member, but not themselves via a kick button (the
    // owner removes themselves via the always-present Leave action).
    expect(screen.getByRole("button", { name: "messenger:removeMember" })).toBeTruthy()
  })

  it("a non-owner member does NOT see kick buttons for others", () => {
    render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={MEMBER} />, {
      wrapper,
    })
    // No "Remove {name}" kick button (only the owner can kick); the member can
    // still self-leave (the leave action uses the leaveGroup label).
    expect(screen.queryByRole("button", { name: "messenger:removeMember" })).toBeNull()
  })

  it("leave action calls onRemoveMember with the current user id", () => {
    const onRemoveMember = vi.fn()
    render(
      <GroupInfoPanel
        {...baseProps}
        onRemoveMember={onRemoveMember}
        chat={groupChat(OWNER)}
        currentUserId={MEMBER}
      />,
      { wrapper }
    )
    // The footer Leave button (there may also be a self-leave row icon — both
    // call onRemoveMember(currentUserId)). Click the footer leave button.
    const leaveButtons = screen.getAllByRole("button", { name: "messenger:leaveGroup" })
    fireEvent.click(leaveButtons[leaveButtons.length - 1]!)
    expect(onRemoveMember).toHaveBeenCalledWith(MEMBER)
  })

  it("labels self, owner and presence states while exposing owner kick and self leave actions", () => {
    const onRemoveMember = vi.fn()
    render(
      <GroupInfoPanel
        {...baseProps}
        onRemoveMember={onRemoveMember}
        chat={groupChat(OWNER)}
        currentUserId={OWNER}
        presenceMap={{ [OWNER]: { active: true, last_seen_at: null } }}
      />,
      { wrapper }
    )

    const memberList = screen.getByRole("list", { name: /messenger:group.members/ })
    expect(screen.getByText("messenger:memberYou")).toBeInTheDocument()
    expect(screen.getByText("messenger:groupOwner")).toBeInTheDocument()
    expect(memberList.querySelectorAll(".bg-msg-online")).toHaveLength(1)

    fireEvent.click(screen.getByRole("button", { name: "messenger:removeMember" }))
    const leaveButtons = screen.getAllByRole("button", { name: "messenger:leaveGroup" })
    fireEvent.click(leaveButtons[leaveButtons.length - 1]!)
    expect(onRemoveMember).toHaveBeenNthCalledWith(1, MEMBER)
    expect(onRemoveMember).toHaveBeenNthCalledWith(2, OWNER)
  })

  it("uses an untitled fallback for blank group names and an empty member count", () => {
    const blankChat = { ...groupChat(OWNER), name: "   ", participants: [] as never }
    render(<GroupInfoPanel {...baseProps} chat={blankChat} currentUserId={OWNER} />, { wrapper })

    expect(screen.getByRole("heading", { name: "messenger:group.untitled" })).toBeInTheDocument()
    expect(screen.getByText("messenger:group.members")).toBeInTheDocument()
  })

  it("rename flow calls onRename with the trimmed new name", () => {
    const onRename = vi.fn()
    render(
      <GroupInfoPanel
        {...baseProps}
        onRename={onRename}
        chat={groupChat(OWNER)}
        currentUserId={OWNER}
      />,
      { wrapper }
    )
    fireEvent.click(screen.getByRole("button", { name: "messenger:renameGroup" }))
    const input = screen.getByRole("textbox", { name: "messenger:groupName" })
    fireEvent.change(input, { target: { value: "  Renamed Group  " } })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
    expect(onRename).toHaveBeenCalledWith("Renamed Group", expect.any(Function))
  })

  const openRename = (onRename: (name: string, onRenamed: () => void) => void) => {
    const props = { ...baseProps, onRename, chat: groupChat(OWNER), currentUserId: OWNER }
    const view = render(<GroupInfoPanel {...props} />, { wrapper })
    fireEvent.click(screen.getByRole("button", { name: "messenger:renameGroup" }))
    const input = screen.getByRole("textbox", { name: "messenger:groupName" })
    fireEvent.change(input, { target: { value: "Night shift" } })
    return { input, view, props }
  }

  it("keeps the typed name when the rename fails and closes once it succeeds", () => {
    const succeed: (() => void)[] = []
    const { input, view, props } = openRename((_, onRenamed) => succeed.push(onRenamed))

    fireEvent.keyDown(input, { key: "Enter" })
    view.rerender(<GroupInfoPanel {...props} isRenaming />)
    view.rerender(<GroupInfoPanel {...props} error="group update failed" />)

    expect(screen.getByRole("alert")).toHaveTextContent("group update failed")
    expect(input).toHaveValue("Night shift")

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
    expect(succeed).toHaveLength(2)
    act(() => succeed[1]!())

    expect(screen.queryByRole("textbox", { name: "messenger:groupName" })).toBeNull()
    expect(screen.getByRole("button", { name: "messenger:renameGroup" })).toBeInTheDocument()
  })

  it.each([
    ["a newer name typed while the rename was under way", "Day shift", "Day shift"],
    ["an editor closed with Escape in the meantime", null, null],
  ])("leaves %s alone when the rename succeeds", (_, typed, kept) => {
    let succeed = () => {}
    const { input } = openRename((_name, onRenamed) => {
      succeed = onRenamed
    })
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.save" }))
    if (typed === null) fireEvent.keyDown(input, { key: "Escape" })
    else fireEvent.change(input, { target: { value: typed } })

    act(() => succeed())

    expect(
      screen.queryByRole<HTMLInputElement>("textbox", { name: "messenger:groupName" })?.value ??
        null
    ).toBe(kept)
  })

  it("shows why the last rename, add or removal failed", () => {
    const { rerender } = render(
      <GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />,
      { wrapper }
    )
    expect(screen.queryByRole("alert")).toBeNull()

    rerender(
      <GroupInfoPanel
        {...baseProps}
        chat={groupChat(OWNER)}
        currentUserId={OWNER}
        error="group update failed"
      />
    )
    expect(screen.getByRole("alert")).toHaveTextContent("group update failed")
  })

  it("prefills the rename draft with the current group name", () => {
    render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />, {
      wrapper,
    })

    fireEvent.click(screen.getByRole("button", { name: "messenger:renameGroup" }))
    expect(screen.getByRole("textbox", { name: "messenger:groupName" })).toHaveValue(
      "Project Alpha"
    )
  })

  it("does not throw when submitting a group whose name is absent", () => {
    const onRename = vi.fn()
    render(
      <GroupInfoPanel
        {...baseProps}
        onRename={onRename}
        chat={{ ...groupChat(OWNER), name: null }}
        currentUserId={OWNER}
      />,
      { wrapper }
    )

    fireEvent.click(screen.getByRole("button", { name: "messenger:renameGroup" }))
    const input = screen.getByRole("textbox", { name: "messenger:groupName" })
    expect(() => fireEvent.keyDown(input, { key: "Enter" })).not.toThrow()
    expect(onRename).not.toHaveBeenCalled()
  })

  it("enables add-member search only for an open panel, active search and a long query", () => {
    expect(shouldSearchGroupUsers(true, true, "Ni")).toBe(true)
    expect(shouldSearchGroupUsers(true, true, "N")).toBe(false)
    expect(shouldSearchGroupUsers(true, true, " N ")).toBe(false)
    expect(shouldSearchGroupUsers(true, true, "😀")).toBe(false)
    expect(shouldSearchGroupUsers(true, true, "😀a")).toBe(true)
    expect(shouldSearchGroupUsers(true, true, " Ni ")).toBe(true)
    expect(shouldSearchGroupUsers(false, true, "Nina")).toBe(false)
    expect(shouldSearchGroupUsers(true, false, "Nina")).toBe(false)
  })

  it("does not submit a blank rename and supports Escape cancellation", () => {
    const onRename = vi.fn()
    render(
      <GroupInfoPanel
        {...baseProps}
        onRename={onRename}
        chat={groupChat(OWNER)}
        currentUserId={OWNER}
      />,
      { wrapper }
    )
    fireEvent.click(screen.getByRole("button", { name: "messenger:renameGroup" }))
    const input = screen.getByRole("textbox", { name: "messenger:groupName" })
    const save = screen.getByRole("button", { name: "common:buttons.save" })
    fireEvent.change(input, { target: { value: "   " } })
    expect(save).toBeDisabled()
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.queryByRole("textbox", { name: "messenger:groupName" })).toBeNull()
    expect(onRename).not.toHaveBeenCalled()
  })

  it("searches for addable users and filters existing members", async () => {
    mocks.apiGet.mockResolvedValueOnce({
      data: [
        { id: MEMBER, full_name: "Mike Member", avatar_url: null },
        { id: "new-user", full_name: "Nina New", avatar_url: "nina.png" },
      ],
    })
    const onAddMember = vi.fn()
    render(
      <GroupInfoPanel
        {...baseProps}
        onAddMember={onAddMember}
        chat={groupChat(OWNER)}
        currentUserId={OWNER}
      />,
      { wrapper }
    )

    fireEvent.click(screen.getByRole("button", { name: "messenger:addMember" }))
    const search = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    fireEvent.change(search, { target: { value: "Nina" } })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250))
    })
    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledWith("/users?limit=10&full_name=Nina"))

    expect(screen.getByRole("button", { name: /Nina New/ })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Mike Member/ })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /Nina New/ }))
    expect(onAddMember).toHaveBeenCalledWith("new-user")
  })

  it.each(["Alice", ""])(
    "removes actionable old member results immediately when the query changes to %j",
    async (nextQuery) => {
      mocks.apiGet.mockResolvedValueOnce({
        data: [{ id: "old-user", full_name: "Nina New", avatar_url: null }],
      })
      mocks.apiGet.mockResolvedValue({
        data: [
          { id: MEMBER, full_name: "Mike Member", avatar_url: null },
          { id: "new-user", full_name: "Alice New", avatar_url: null },
        ],
      })
      const onAddMember = vi.fn()
      render(
        <GroupInfoPanel
          {...baseProps}
          onAddMember={onAddMember}
          chat={groupChat(OWNER)}
          currentUserId={OWNER}
        />,
        { wrapper }
      )

      fireEvent.click(screen.getByRole("button", { name: "messenger:addMember" }))
      const search = screen.getByRole("textbox", { name: "messenger:searchUsers" })
      fireEvent.change(search, { target: { value: "Nina" } })
      expect(await screen.findByRole("button", { name: "Nina New" })).toBeInTheDocument()

      fireEvent.change(search, { target: { value: nextQuery } })
      expect(mocks.apiGet).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole("button", { name: "Nina New" })).not.toBeInTheDocument()
      expect(screen.queryByText("messenger:noUsersFound")).not.toBeInTheDocument()
      expect(onAddMember).not.toHaveBeenCalled()

      if (nextQuery) {
        fireEvent.click(await screen.findByRole("button", { name: "Alice New" }))
        expect(onAddMember).toHaveBeenCalledExactlyOnceWith("new-user")
        expect(screen.queryByRole("button", { name: "Mike Member" })).not.toBeInTheDocument()
      }
    }
  )

  it("keeps newer invite results when the earlier request resolves last", async () => {
    let finishOld!: (value: { data: { id: string; full_name: string; avatar_url: null }[] }) => void
    const oldResponse = new Promise<{
      data: { id: string; full_name: string; avatar_url: null }[]
    }>((resolve) => {
      finishOld = resolve
    })
    mocks.apiGet.mockImplementation((url: string) =>
      url.endsWith("Nina")
        ? oldResponse
        : Promise.resolve({ data: [{ id: "new-user", full_name: "Alice New", avatar_url: null }] })
    )
    const onAddMember = vi.fn()
    render(
      <GroupInfoPanel
        {...baseProps}
        onAddMember={onAddMember}
        chat={groupChat(OWNER)}
        currentUserId={OWNER}
      />,
      { wrapper }
    )
    fireEvent.click(screen.getByRole("button", { name: "messenger:addMember" }))
    const search = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    fireEvent.change(search, { target: { value: "Nina" } })
    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledWith("/users?limit=10&full_name=Nina"))
    fireEvent.change(search, { target: { value: "Alice" } })
    expect(await screen.findByRole("button", { name: "Alice New" })).toBeInTheDocument()
    await act(async () => {
      finishOld({ data: [{ id: "old-user", full_name: "Nina New", avatar_url: null }] })
      await oldResponse
    })
    expect(screen.queryByRole("button", { name: "Nina New" })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Alice New" }))
    expect(onAddMember).toHaveBeenCalledExactlyOnceWith("new-user")
  })

  it("keeps cleared invite results hidden when a pending search resolves", async () => {
    let finish!: (value: { data: { id: string; full_name: string; avatar_url: null }[] }) => void
    const response = new Promise<{ data: { id: string; full_name: string; avatar_url: null }[] }>(
      (resolve) => {
        finish = resolve
      }
    )
    mocks.apiGet.mockReturnValue(response)
    const onAddMember = vi.fn()
    render(
      <GroupInfoPanel
        {...baseProps}
        onAddMember={onAddMember}
        chat={groupChat(OWNER)}
        currentUserId={OWNER}
      />,
      { wrapper }
    )
    fireEvent.click(screen.getByRole("button", { name: "messenger:addMember" }))
    const search = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    fireEvent.change(search, { target: { value: "Nina" } })
    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledWith("/users?limit=10&full_name=Nina"))
    fireEvent.change(search, { target: { value: "" } })
    await act(async () => {
      finish({ data: [{ id: "old-user", full_name: "Nina New", avatar_url: null }] })
      await response
    })
    expect(screen.queryByRole("button", { name: "Nina New" })).not.toBeInTheDocument()
    expect(screen.queryByText("messenger:noUsersFound")).not.toBeInTheDocument()
    expect(onAddMember).not.toHaveBeenCalled()
  })

  it("does not keep a search error after changing the member query", async () => {
    mocks.apiGet.mockRejectedValueOnce(new Error("Search unavailable"))
    render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />, {
      wrapper,
    })

    fireEvent.click(screen.getByRole("button", { name: "messenger:addMember" }))
    const search = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    fireEvent.change(search, { target: { value: "Nina" } })
    expect(await screen.findByRole("alert")).toHaveTextContent("messenger:error.failedToLoadUsers")

    fireEvent.change(search, { target: { value: "Alice" } })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("messenger:noUsersFound")).not.toBeInTheDocument()
    expect(await screen.findByText("messenger:noUsersFound")).toBeInTheDocument()
  })

  it("does not report no group members found before the first search", async () => {
    render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />, {
      wrapper,
    })

    fireEvent.click(screen.getByRole("button", { name: "messenger:addMember" }))
    const search = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    fireEvent.change(search, { target: { value: "Nina" } })
    expect(mocks.apiGet).not.toHaveBeenCalled()
    expect(screen.queryByText("messenger:noUsersFound")).not.toBeInTheDocument()
    expect(await screen.findByText("messenger:noUsersFound")).toBeInTheDocument()
  })

  it.each(["N", " N ", "😀"])(
    "does not search or show empty results for one trimmed code point: %s",
    async (query) => {
      render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />, {
        wrapper,
      })

      fireEvent.click(screen.getByRole("button", { name: "messenger:addMember" }))
      const search = screen.getByRole("textbox", { name: "messenger:searchUsers" })
      fireEvent.change(search, { target: { value: query } })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250))
      })
      expect(mocks.apiGet).not.toHaveBeenCalled()
      expect(screen.queryByText("messenger:noUsersFound")).toBeNull()

      fireEvent.change(search, { target: { value: "Ni" } })
      await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledWith("/users?limit=10&full_name=Ni"))
    }
  )

  it("resets transient rename and add-search state when closed", () => {
    const { rerender } = render(
      <GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />,
      { wrapper }
    )
    fireEvent.click(screen.getByRole("button", { name: "messenger:renameGroup" }))
    expect(screen.getByRole("textbox", { name: "messenger:groupName" })).toBeInTheDocument()

    rerender(
      <GroupInfoPanel {...baseProps} open={false} chat={groupChat(OWNER)} currentUserId={OWNER} />
    )
    rerender(<GroupInfoPanel {...baseProps} open chat={groupChat(OWNER)} currentUserId={OWNER} />)
    expect(screen.queryByRole("textbox", { name: "messenger:groupName" })).toBeNull()
  })

  it("closes from the close button, backdrop and Escape", () => {
    const onClose = vi.fn()
    const { rerender } = render(
      <GroupInfoPanel
        {...baseProps}
        onClose={onClose}
        chat={groupChat(OWNER)}
        currentUserId={OWNER}
      />,
      { wrapper }
    )
    fireEvent.click(screen.getByRole("button", { name: "common:buttons.close" }))
    fireEvent.keyDown(document, { key: "Escape" })
    fireEvent.click(screen.getAllByRole("presentation")[0]!)
    expect(onClose).toHaveBeenCalledTimes(3)

    rerender(
      <GroupInfoPanel
        {...baseProps}
        open={false}
        onClose={onClose}
        chat={groupChat(OWNER)}
        currentUserId={OWNER}
      />
    )
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  it("consumes the Escape key it handles", () => {
    render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />, {
      wrapper,
    })
    expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false)
  })

  it("ignores Object.prototype keys when checking member online presence", () => {
    const protoChat = {
      ...groupChat(OWNER),
      participants: [{ id: "toString", full_name: "Proto Member", avatar_url: null }],
    }
    const { container } = render(
      <GroupInfoPanel
        {...baseProps}
        chat={protoChat as never}
        currentUserId={OWNER}
        presenceMap={{}}
      />,
      { wrapper }
    )
    expect(container.querySelector(".bg-msg-online")).toBeNull()
  })

  it("puts z-modal on the outer backdrop and not on the inner dialog", () => {
    render(<GroupInfoPanel {...baseProps} chat={groupChat(OWNER)} currentUserId={OWNER} />, {
      wrapper,
    })

    const dialog = screen.getByRole("dialog")
    const backdrop = dialog.parentElement!

    expect(backdrop).not.toBeNull()
    expect(backdrop).toHaveAttribute("role", "presentation")
    expect(backdrop).toHaveClass("z-modal")
    expect(backdrop).not.toHaveClass("z-overlay")
    expect(dialog).not.toHaveClass("z-modal")
  })
})
