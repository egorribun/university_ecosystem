type _MockedModuleType1 = typeof import("@/api/client")
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import { currentUserQueryKey } from "@/api/hooks/users"
import { AppShellProvider } from "@/contexts/AppShellContext"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

/**
 * NewChatModal unit tests.
 *
 * Covers a11y batch regression guards + NewChatModal contract:
 *  - Renders nothing when open=false.
 *  - Renders dialog with role=dialog + aria-modal + aria-labelledby.
 *  - Close button has aria-label + min 44x44 touch target.
 *  - Escape key triggers onClose.
 *  - Overlay click triggers onClose.
 *  - Loading state has role=status + aria-live.
 *  User list has role=listbox + role=option (ARIA APG).
 *  - Search input has aria-label.
 *
 * Mocking strategy:
 *  - useFocusTrap mocked to no-op ref.
 *  - api client mocked for user search.
 *  - react-i18next passes keys through.
 *  - SmartImage mocked as <img>.
 */

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  prefersReducedMotion: false,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock("@/components/media/SmartImage", () => ({
  default: ({ alt, className, srcRaw }: { alt?: string; className?: string; srcRaw?: string }) => (
    <img alt={alt} className={className} src={srcRaw} />
  ),
}))

vi.mock("@/hooks/useFocusTrap", () => ({
  default: () => ({ current: null }),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => mocks.prefersReducedMotion,
}))

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    default: { get: mocks.apiGet },
  }
})

import { NewChatModal } from "@/components/messenger/NewChatModal"

const wrapper = ({ children }: { children: ReactNode }) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return (
    <AppShellProvider>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </AppShellProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.apiGet.mockResolvedValue({ data: [] })
  mocks.prefersReducedMotion = false
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("NewChatModal", () => {
  it("renders nothing when open=false", () => {
    const { container } = render(
      <NewChatModal open={false} onClose={() => {}} onSelect={() => {}} />,
      { wrapper }
    )
    expect(container.firstChild).toBeNull()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(mocks.apiGet).not.toHaveBeenCalled()
  })

  it("portals the overlay to the document body, outside the page's stacking context", () => {
    // MainLayout's <main> has a view-transition-name and so is a stacking context. An
    // overlay rendered inside it paints under the sticky navbar at any z-index, so the
    // navbar covers the dialog's top edge and stays clickable. The overlay is portalled.
    const { container } = render(<NewChatModal open onClose={() => {}} onSelect={() => {}} />, {
      wrapper,
    })
    const dialog = screen.getByRole("dialog")
    const overlay = dialog.parentElement!
    expect(overlay).toHaveAttribute("role", "presentation")
    expect(overlay.parentElement).toBe(document.body)
    expect(container).not.toContainElement(dialog)
  })

  it("renders dialog with proper ARIA when open=true", () => {
    render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })

    const dialog = screen.getByRole("dialog")
    expect(dialog).toBeTruthy()
    expect(dialog.getAttribute("aria-modal")).toBe("true")
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy()
    const descriptionId = dialog.getAttribute("aria-describedby")
    expect(descriptionId).toBeTruthy()
    expect(document.getElementById(descriptionId!)).toHaveTextContent("messenger:searchUsers")
  })

  it("keeps group controls in the bounded dialog's scrollable content", () => {
    render(<NewChatModal open onClose={() => {}} onSelect={() => {}} onCreateGroup={() => {}} />, {
      wrapper,
    })
    fireEvent.click(screen.getByRole("tab", { name: "messenger:modeGroup" }))

    const dialog = screen.getByRole("dialog")
    const search = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    const content = search.closest(".overflow-y-auto")
    expect(dialog).toHaveClass("flex", "flex-col", "max-h-[calc(100dvh-2rem)]")
    expect(content).not.toBeNull()
    expect(content).toHaveClass("min-h-0", "overflow-y-auto")
    expect(content?.parentElement).toBe(dialog)
    expect(content).toContainElement(screen.getByRole("textbox", { name: "messenger:groupName" }))
    expect(content).toContainElement(screen.getByRole("button", { name: "messenger:createGroup" }))
    expect(dialog.firstElementChild).toContainElement(
      screen.getByRole("button", { name: "common:buttons.close" })
    )
  })

  it("locks page scrolling while open and restores the previous overflow on close", async () => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "auto"
    const props = { onClose: () => {}, onSelect: () => {} }

    try {
      const { rerender, unmount } = render(<NewChatModal open {...props} />, { wrapper })
      await waitFor(() => expect(document.body.style.overflow).toBe("hidden"))

      rerender(<NewChatModal open={false} {...props} />)
      await waitFor(() => expect(document.body.style.overflow).toBe("auto"))
      unmount()
    } finally {
      document.body.style.overflow = previousOverflow
    }
  })

  it("close button has aria-label + 44x44 touch target", () => {
    render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })

    const closeButton = screen.getByRole("button", { name: "common:buttons.close" })
    expect(closeButton).toBeTruthy()
    expect(closeButton.className).toContain("min-h-[44px]")
    expect(closeButton.className).toContain("min-w-[44px]")
  })

  it("keeps mode tabs and selected-member chips at the accessible touch target", () => {
    render(
      <NewChatModal open={true} onClose={() => {}} onSelect={() => {}} onCreateGroup={() => {}} />,
      { wrapper }
    )

    expect(screen.getByRole("tab", { name: "messenger:modeDirect" }).className).toContain(
      "min-h-[44px]"
    )
    expect(screen.getByRole("tab", { name: "messenger:modeGroup" }).className).toContain(
      "min-h-[44px]"
    )
  })

  it("Escape key triggers onClose and the listener is removed when closed", () => {
    const onClose = vi.fn()
    const { rerender } = render(
      <NewChatModal open={true} onClose={onClose} onSelect={() => {}} />,
      { wrapper }
    )

    fireEvent.keyDown(document, { key: "ArrowLeft" })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)

    rerender(<NewChatModal open={false} onClose={onClose} onSelect={() => {}} />)
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("backdrop click triggers onClose", () => {
    const onClose = vi.fn()
    render(<NewChatModal open={true} onClose={onClose} onSelect={() => {}} />, { wrapper })

    const backdrop = document.querySelector('[aria-hidden="true"]')
    expect(backdrop).toBeTruthy()
    fireEvent.click(backdrop!)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("dialog click does NOT propagate to backdrop", () => {
    const onClose = vi.fn()
    render(<NewChatModal open={true} onClose={onClose} onSelect={() => {}} />, { wrapper })

    const dialog = screen.getByRole("dialog")
    fireEvent.click(dialog)
    expect(onClose).not.toHaveBeenCalled()
  })

  it("paints the panel above the backdrop so a clicked or entered user opens the chat", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onSelect = vi.fn()
    mocks.apiGet.mockResolvedValue({
      data: [{ id: "u7", full_name: "User Seven", email: "u7@x.com", avatar_url: null }],
    })
    render(<NewChatModal open onClose={onClose} onSelect={onSelect} onCreateGroup={() => {}} />, {
      wrapper,
    })

    // JSDOM has no hit testing. A browser paints the absolute backdrop above
    // an unpositioned sibling, so every pointer hit on a settled, unpositioned
    // panel (framer leaves transform: none) reaches the backdrop and closes
    // the dialog. The panel must be positioned after the backdrop.
    const dialog = screen.getByRole("dialog")
    const backdrop = dialog.previousElementSibling as HTMLElement
    expect(backdrop).toHaveAttribute("aria-hidden", "true")
    expectBaseUtility(backdrop, "position", "absolute")
    expectBaseUtility(dialog, "position", "relative")

    const search = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    await user.type(search, "Seven")
    const option = await screen.findByRole("option", { name: /User Seven/ })
    await user.click(option)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("u7")

    await user.click(search)
    await user.keyboard("{ArrowDown}")
    expect(option).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(onSelect).toHaveBeenLastCalledWith("u7")
    expect(onClose).not.toHaveBeenCalled()
  })

  it("autofocuses the search field on the next frame and cancels it on unmount", async () => {
    const callbacks: FrameRequestCallback[] = []
    const requestSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callbacks.push(callback)
      return callbacks.length
    })
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame")
    const { unmount } = render(
      <NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />,
      { wrapper }
    )

    await waitFor(() => expect(requestSpy).toHaveBeenCalledTimes(1))
    const searchInput = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    act(() => callbacks[0]?.(performance.now()))
    expect(document.activeElement).toBe(searchInput)

    unmount()
    expect(cancelSpy).toHaveBeenCalledWith(1)
    requestSpy.mockRestore()
    cancelSpy.mockRestore()
  })

  it("user list container has role=listbox + aria-label", () => {
    render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })

    const listbox = screen.getByRole("listbox")
    expect(listbox).toBeTruthy()
    expect(listbox.getAttribute("aria-label")).toBe("messenger:searchUsers")
  })

  it("search input has aria-label", () => {
    render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })

    // TextField passes aria-label through; should match the placeholder text
    const searchInputs = screen.getAllByLabelText("messenger:searchUsers")
    expect(searchInputs.length).toBeGreaterThan(0)
  })

  // ----- group-create mode -----
  describe("group create mode", () => {
    it("shows the DM/Group toggle only when onCreateGroup is provided", () => {
      const { rerender } = render(
        <NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />,
        { wrapper }
      )
      // DM-only (no onCreateGroup) → no mode tablist.
      expect(screen.queryByRole("tablist")).toBeNull()

      rerender(
        <NewChatModal open={true} onClose={() => {}} onSelect={() => {}} onCreateGroup={() => {}} />
      )
      expect(screen.getByRole("tablist")).toBeTruthy()
      const directTab = screen.getByRole("tab", { name: "messenger:modeDirect" })
      const groupTab = screen.getByRole("tab", { name: "messenger:modeGroup" })
      expect(screen.getByRole("tablist")).toHaveAttribute("aria-label", "messenger:modeToggle")
      expect(directTab).toHaveAttribute("aria-selected", "true")
      expect(groupTab).toHaveAttribute("aria-selected", "false")

      fireEvent.click(groupTab)
      expect(directTab).toHaveAttribute("aria-selected", "false")
      expect(groupTab).toHaveAttribute("aria-selected", "true")
    })

    it("supports ArrowLeft, ArrowRight, Home, and End keyboard navigation on the mode tablist", () => {
      render(
        <NewChatModal
          open={true}
          onClose={() => {}}
          onSelect={() => {}}
          onCreateGroup={() => {}}
        />,
        { wrapper }
      )
      const directTab = screen.getByRole("tab", { name: "messenger:modeDirect" })
      const groupTab = screen.getByRole("tab", { name: "messenger:modeGroup" })

      directTab.focus()
      expect(fireEvent.keyDown(directTab, { key: "Enter" })).toBe(true)
      expect(directTab).toHaveAttribute("aria-selected", "true")
      expect(directTab).toHaveFocus()

      expect(fireEvent.keyDown(directTab, { key: "ArrowRight" })).toBe(false)
      expect(groupTab).toHaveAttribute("aria-selected", "true")
      expect(groupTab).toHaveFocus()

      expect(fireEvent.keyDown(groupTab, { key: "ArrowLeft" })).toBe(false)
      expect(directTab).toHaveAttribute("aria-selected", "true")
      expect(directTab).toHaveFocus()

      expect(fireEvent.keyDown(directTab, { key: "End" })).toBe(false)
      expect(groupTab).toHaveAttribute("aria-selected", "true")
      expect(groupTab).toHaveFocus()

      expect(fireEvent.keyDown(groupTab, { key: "Home" })).toBe(false)
      expect(directTab).toHaveAttribute("aria-selected", "true")
      expect(directTab).toHaveFocus()
    })

    it("group mode reveals the name field + create button", () => {
      render(
        <NewChatModal
          open={true}
          onClose={() => {}}
          onSelect={() => {}}
          onCreateGroup={() => {}}
        />,
        { wrapper }
      )
      fireEvent.click(screen.getByRole("tab", { name: "messenger:modeGroup" }))
      expect(screen.getByLabelText("messenger:groupName")).toBeTruthy()
      const createBtn = screen.getByRole("button", { name: "messenger:createGroup" })
      // Disabled until a name + ≥2 members are chosen.
      expect((createBtn as HTMLButtonElement).disabled).toBe(true)
      expect(screen.getByText("messenger:error.minMembers")).toBeInTheDocument()

      fireEvent.click(screen.getByRole("tab", { name: "messenger:modeDirect" }))
      expect(screen.getByRole("heading", { name: "messenger:newChat" })).toBeInTheDocument()
    })

    it("creates a group with the name + selected member ids, ≥2 required", async () => {
      mocks.apiGet.mockResolvedValue({
        data: [
          { id: "u1", full_name: "User One", email: "u1@x.com", avatar_url: null },
          { id: "u2", full_name: "User Two", email: "u2@x.com", avatar_url: null },
        ],
      })
      const onCreateGroup = vi.fn()
      render(
        <NewChatModal
          open={true}
          onClose={() => {}}
          onSelect={() => {}}
          onCreateGroup={onCreateGroup}
        />,
        { wrapper }
      )
      fireEvent.click(screen.getByRole("tab", { name: "messenger:modeGroup" }))

      // Name the group + search for members (≥2 chars → query enabled). Target
      // by role=textbox: the search aria-label is shared with the listbox div.
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:groupName" }), {
        target: { value: "  Project Alpha  " },
      })
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "user" },
      })

      // The debounced /users query resolves → the two rows appear.
      const rowOne = await screen.findByText("User One")
      fireEvent.click(rowOne)
      const createBtn = screen.getByRole("button", { name: "messenger:createGroup" })
      // One member selected — still under the ≥2 minimum.
      expect((createBtn as HTMLButtonElement).disabled).toBe(true)
      expect(screen.getByRole("option", { name: /User One/ })).toHaveAttribute(
        "aria-selected",
        "true"
      )
      expect(screen.getByRole("button", { name: "messenger:removeMember" }).className).toContain(
        "min-h-[44px]"
      )

      fireEvent.click(screen.getByRole("button", { name: "messenger:removeMember" }))
      expect(screen.queryByRole("button", { name: "messenger:removeMember" })).toBeNull()

      // Add the removed member back through the row before selecting the second
      // member; the chip click above already covered the remove side.
      fireEvent.click(screen.getByRole("option", { name: /User One/ }))

      fireEvent.click(screen.getByText("User Two"))
      await waitFor(() => expect((createBtn as HTMLButtonElement).disabled).toBe(false))
      expect(screen.queryByText("messenger:error.minMembers")).toBeNull()

      fireEvent.click(createBtn)
      expect(onCreateGroup).toHaveBeenCalledWith("Project Alpha", ["u1", "u2"])
    })

    it("resets group mode, selections, and search when the modal is reopened", async () => {
      mocks.apiGet.mockResolvedValue({
        data: [{ id: "u1", full_name: "User One", email: "u1@x.com", avatar_url: null }],
      })
      const { rerender } = render(
        <NewChatModal
          open={true}
          onClose={() => {}}
          onSelect={() => {}}
          onCreateGroup={() => {}}
        />,
        { wrapper }
      )
      fireEvent.click(screen.getByRole("tab", { name: "messenger:modeGroup" }))
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:groupName" }), {
        target: { value: "Temporary" },
      })
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "user" },
      })
      fireEvent.click(await screen.findByText("User One"))
      expect(screen.getByRole("button", { name: "messenger:removeMember" })).toBeInTheDocument()

      rerender(
        <NewChatModal
          open={false}
          onClose={() => {}}
          onSelect={() => {}}
          onCreateGroup={() => {}}
        />
      )
      rerender(
        <NewChatModal open={true} onClose={() => {}} onSelect={() => {}} onCreateGroup={() => {}} />
      )

      expect(screen.getByRole("heading", { name: "messenger:newChat" })).toBeInTheDocument()
      expect(screen.getByRole("textbox", { name: "messenger:searchUsers" })).toHaveValue("")
      expect(screen.queryByRole("textbox", { name: "messenger:groupName" })).toBeNull()
      expect(screen.queryByRole("button", { name: "messenger:removeMember" })).toBeNull()
    })

    it("selects a user in DM mode and handles the no-results state", async () => {
      const onSelect = vi.fn()
      mocks.apiGet.mockResolvedValue({
        data: [{ id: "u9", full_name: "User Nine", email: "u9@x.com", avatar_url: null }],
      })
      render(<NewChatModal open={true} onClose={() => {}} onSelect={onSelect} />, { wrapper })
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "nine" },
      })
      fireEvent.click(await screen.findByRole("option", { name: /User Nine/ }))
      expect(onSelect).toHaveBeenCalledWith("u9")

      mocks.apiGet.mockResolvedValue({ data: [] })
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "missing" },
      })
      expect(await screen.findByText("messenger:noUsersFound")).toBeInTheDocument()
    })

    it("never offers the signed-in user as a participant", async () => {
      mocks.apiGet.mockResolvedValue({
        data: [
          { id: "me", full_name: "Me Myself", email: "me@x.com", avatar_url: null },
          { id: "u2", full_name: "User Two", email: "u2@x.com", avatar_url: null },
        ],
      })
      render(
        <NewChatModal open={true} onClose={() => {}} onSelect={() => {}} currentUserId="me" />,
        { wrapper }
      )
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "me" },
      })

      expect(await screen.findByRole("option", { name: /User Two/ })).toBeInTheDocument()
      expect(screen.queryByRole("option", { name: /Me Myself/ })).toBeNull()
    })

    it("reports no match when the only result is the signed-in user", async () => {
      mocks.apiGet.mockResolvedValue({
        data: [{ id: "me", full_name: "Me Myself", email: "me@x.com", avatar_url: null }],
      })
      render(
        <NewChatModal open={true} onClose={() => {}} onSelect={() => {}} currentUserId="me" />,
        { wrapper }
      )
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "myself" },
      })

      expect(await screen.findByText("messenger:noUsersFound")).toBeInTheDocument()
    })

    it("shows why starting a chat or creating a group failed, for the mode on screen", () => {
      render(
        <NewChatModal
          open={true}
          onClose={() => {}}
          onSelect={() => {}}
          onCreateGroup={() => {}}
          chatError="chat failed"
          groupError="group failed"
        />,
        { wrapper }
      )
      expect(screen.getByRole("alert")).toHaveTextContent("chat failed")
      expect(screen.queryByText("group failed")).toBeNull()

      fireEvent.click(screen.getByRole("tab", { name: "messenger:modeGroup" }))
      expect(screen.getByRole("alert")).toHaveTextContent("group failed")
      expect(screen.queryByText("chat failed")).toBeNull()
    })

    it("shows no error alert while nothing failed", () => {
      render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })

      expect(screen.queryByRole("alert")).toBeNull()
    })

    it("keeps the current-user cache separate when searching for the text me", async () => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      })
      const currentUser = { id: "current-user", full_name: "Current User" }
      queryClient.setQueryData(currentUserQueryKey, currentUser)
      mocks.apiGet.mockResolvedValue({
        data: [
          { id: "search-result", full_name: "Search Result", email: "result@example.invalid" },
        ],
      })

      const { unmount } = render(
        <AppShellProvider>
          <QueryClientProvider client={queryClient}>
            <NewChatModal open onClose={() => {}} onSelect={() => {}} />
          </QueryClientProvider>
        </AppShellProvider>
      )

      try {
        fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
          target: { value: "me" },
        })

        expect(await screen.findByRole("option", { name: /Search Result/ })).toBeInTheDocument()
        expect(mocks.apiGet).toHaveBeenCalledWith("/users?limit=10&full_name=me")
        expect(queryClient.getQueryData(currentUserQueryKey)).toBe(currentUser)
      } finally {
        unmount()
        queryClient.clear()
      }
    })

    it.each(["a", " a ", "😀"])(
      "does not query or show empty state for one trimmed code point: %s",
      async (query) => {
        render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })
        const searchInput = screen.getByRole("textbox", { name: "messenger:searchUsers" })

        fireEvent.change(searchInput, { target: { value: query } })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 250))
        })
        expect(mocks.apiGet).not.toHaveBeenCalled()
        expect(screen.queryByText("messenger:noUsersFound")).toBeNull()
      }
    )

    it("uses and URL-encodes the backend-supported full_name filter", async () => {
      render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "a&b=c" },
      })

      await waitFor(() =>
        expect(mocks.apiGet).toHaveBeenCalledWith("/users?limit=10&full_name=a%26b%3Dc")
      )
      expect(await screen.findByText("messenger:noUsersFound")).toBeInTheDocument()
    })

    it("renders five accessible skeleton rows while a search is pending", async () => {
      let resolveSearch: ((value: { data: never[] }) => void) | undefined
      const pendingSearch = new Promise<{ data: never[] }>((resolve) => {
        resolveSearch = resolve
      })
      mocks.apiGet.mockReturnValue(pendingSearch)
      render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "pending" },
      })

      const loading = await screen.findByRole("status", { name: "messenger:loading.users" })
      expect(loading.querySelectorAll('[aria-hidden="true"]')).toHaveLength(5)
      expect(loading.querySelectorAll(".animate-pulse.bg-surface-hover")).toHaveLength(15)
      const widthBars = [...loading.querySelectorAll<HTMLElement>("[style]")].filter(
        (element) => element.style.width !== ""
      )
      expect(widthBars).toHaveLength(10)
      expect(widthBars[0]?.style.width).toBe("55%")
      expect(widthBars[1]?.style.width).toBe("35%")

      await act(async () => {
        resolveSearch?.({ data: [] })
        await pendingSearch
      })
      await waitFor(() =>
        expect(screen.queryByRole("status", { name: "messenger:loading.users" })).toBeNull()
      )
      expect(screen.getByText("messenger:noUsersFound")).toBeInTheDocument()
    })

    it("uses the avatar URL when present and the placeholder when absent", async () => {
      mocks.apiGet.mockResolvedValue({
        data: [
          {
            id: "with-avatar",
            full_name: "With Avatar",
            email: "with@example.com",
            avatar_url: "https://cdn/avatar.png",
          },
          {
            id: "without-avatar",
            full_name: "Without Avatar",
            email: "without@example.com",
            avatar_url: null,
          },
        ],
      })
      render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "avatar" },
      })

      await screen.findByText("With Avatar")
      const images = [...document.querySelectorAll<HTMLImageElement>("img")]
      expect(images.map((image) => image.getAttribute("src"))).toEqual([
        "https://cdn/avatar.png",
        "/fallbacks/default_avatar.png",
      ])
    })

    it("renders the fetch-error state and retries the user search", async () => {
      mocks.apiGet.mockRejectedValueOnce(new Error("offline"))
      render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "error" },
      })
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "messenger:error.failedToLoadUsers"
      )

      mocks.apiGet.mockResolvedValueOnce({ data: [] })
      fireEvent.click(screen.getByRole("button", { name: "messenger:error.retry" }))
      expect(await screen.findByText("messenger:noUsersFound")).toBeInTheDocument()
    })

    it("uses reduced-motion retry controls in the fetch-error state", async () => {
      mocks.prefersReducedMotion = true
      mocks.apiGet.mockRejectedValueOnce(new Error("offline"))
      render(<NewChatModal open={true} onClose={() => {}} onSelect={() => {}} />, { wrapper })

      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "error" },
      })

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "messenger:error.failedToLoadUsers"
      )
    })

    it("shows reduced-motion settings and the in-flight create state", async () => {
      mocks.prefersReducedMotion = true
      mocks.apiGet.mockResolvedValue({
        data: [{ id: "u-reduced", full_name: "Reduced User", email: "reduced@x.com" }],
      })
      const onCreateGroup = vi.fn()
      const modal = (isCreatingGroup: boolean) => (
        <NewChatModal
          open={true}
          onClose={() => {}}
          onSelect={() => {}}
          onCreateGroup={onCreateGroup}
          isCreatingGroup={isCreatingGroup}
        />
      )
      const { rerender } = render(modal(false), { wrapper })
      fireEvent.click(screen.getByRole("tab", { name: "messenger:modeGroup" }))
      rerender(modal(true))
      fireEvent.change(screen.getByRole("textbox", { name: "messenger:searchUsers" }), {
        target: { value: "reduced" },
      })
      const createBtn = screen.getByRole("button", { name: "messenger:creatingGroup" })
      expect(createBtn).toHaveAttribute("aria-disabled", "true")
      expect(screen.getByText("messenger:error.minMembers")).toBeInTheDocument()
      expect(await screen.findByRole("option", { name: /Reduced User/ })).toBeDisabled()
    })
  })

  it("does not leave a previous match selectable as the search input changes", async () => {
    const onSelect = vi.fn()
    mocks.apiGet.mockImplementation(async (path: string) => ({
      data: path.endsWith("full_name=first")
        ? [{ id: "first", full_name: "First Match" }]
        : [{ id: "next", full_name: "Next Match" }],
    }))
    render(<NewChatModal open onClose={() => {}} onSelect={onSelect} />, { wrapper })
    const input = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    fireEvent.change(input, { target: { value: "first" } })
    expect(await screen.findByRole("option", { name: "First Match" })).toBeInTheDocument()

    input.focus()
    fireEvent.change(input, { target: { value: "next" } })
    expect(screen.queryByRole("option", { name: "First Match" })).not.toBeInTheDocument()
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(true)
    expect(input).toHaveFocus()
    expect(onSelect).not.toHaveBeenCalled()

    const current = await screen.findByRole("option", { name: "Next Match" })
    fireEvent.keyDown(input, { key: "ArrowDown" })
    expect(current).toHaveFocus()
    fireEvent.click(current)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("next")

    fireEvent.change(input, { target: { value: "" } })
    expect(screen.queryByRole("option")).not.toBeInTheDocument()
  })

  it("keeps late old responses out of the visible keyboard choice after blur", async () => {
    let resolveOld!: (value: { data: Array<{ id: string; full_name: string }> }) => void
    const oldResponse = new Promise<{ data: Array<{ id: string; full_name: string }> }>(
      (resolve) => {
        resolveOld = resolve
      }
    )
    mocks.apiGet.mockImplementation((path: string) =>
      path.endsWith("full_name=first")
        ? oldResponse
        : Promise.resolve({ data: [{ id: "next", full_name: "Next Match" }] })
    )
    const onSelect = vi.fn()
    const user = userEvent.setup()
    render(<NewChatModal open onClose={() => {}} onSelect={onSelect} />, { wrapper })
    const input = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    fireEvent.change(input, { target: { value: "first" } })
    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(1))
    fireEvent.change(input, { target: { value: "next" } })
    const close = screen.getByRole("button", { name: "common:buttons.close" })
    close.focus()
    expect(close).toHaveFocus()
    expect(screen.queryByRole("option", { name: "First Match" })).not.toBeInTheDocument()
    const next = await screen.findByRole("option", { name: "Next Match" })
    await act(async () => resolveOld({ data: [{ id: "first", full_name: "First Match" }] }))
    expect(screen.queryByRole("option", { name: "First Match" })).not.toBeInTheDocument()
    expect(next).toBeInTheDocument()
    expect(close).toHaveFocus()
    input.focus()
    await user.keyboard("{ArrowDown}")
    expect(next).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("next")
  })

  it("keeps an in-flight old response hidden after clearing the search", async () => {
    let resolveOld!: (value: { data: Array<{ id: string; full_name: string }> }) => void
    mocks.apiGet.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOld = resolve
      })
    )
    const onSelect = vi.fn()
    render(<NewChatModal open onClose={() => {}} onSelect={onSelect} />, { wrapper })
    const input = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    fireEvent.change(input, { target: { value: "first" } })
    await waitFor(() => expect(mocks.apiGet).toHaveBeenCalledTimes(1))
    fireEvent.change(input, { target: { value: "" } })
    expect(screen.getByRole("listbox")).toHaveAttribute("aria-busy", "false")
    await act(async () => resolveOld({ data: [{ id: "first", full_name: "First Match" }] }))
    expect(screen.queryByRole("option")).not.toBeInTheDocument()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("reuses cached matches only after the visible query matches again", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 300_000 } },
    })
    const withCache = ({ children }: { children: ReactNode }) => (
      <AppShellProvider>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </AppShellProvider>
    )
    mocks.apiGet.mockImplementation((path: string) =>
      Promise.resolve({
        data: path.endsWith("full_name=first")
          ? [{ id: "first", full_name: "First Match" }]
          : [{ id: "next", full_name: "Next Match" }],
      })
    )
    const onSelect = vi.fn()
    const view = render(<NewChatModal open onClose={() => {}} onSelect={onSelect} />, {
      wrapper: withCache,
    })
    try {
      const input = screen.getByRole("textbox", { name: "messenger:searchUsers" })
      fireEvent.change(input, { target: { value: "first" } })
      await screen.findByRole("option", { name: "First Match" })
      fireEvent.change(input, { target: { value: "next" } })
      expect(screen.queryByRole("option", { name: "First Match" })).not.toBeInTheDocument()
      await screen.findByRole("option", { name: "Next Match" })
      fireEvent.change(input, { target: { value: "first" } })
      expect(screen.queryByRole("option", { name: "Next Match" })).not.toBeInTheDocument()
      expect(screen.queryByRole("option", { name: "First Match" })).not.toBeInTheDocument()
      await screen.findByRole("option", { name: "First Match" })
      expect(
        mocks.apiGet.mock.calls.filter(([path]) => path.endsWith("full_name=first"))
      ).toHaveLength(1)
      input.focus()
      const user = userEvent.setup()
      await user.keyboard("{ArrowDown}{Enter}")
      expect(onSelect).toHaveBeenCalledExactlyOnceWith("first")
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("does not announce an empty result before the visible query is sent", async () => {
    render(<NewChatModal open onClose={() => {}} onSelect={() => {}} />, { wrapper })
    const input = screen.getByRole("textbox", { name: "messenger:searchUsers" })

    fireEvent.change(input, { target: { value: "nobody" } })
    expect(screen.queryByText("messenger:noUsersFound")).not.toBeInTheDocument()
    expect(screen.getByRole("status", { name: "messenger:loading.users" })).toBeInTheDocument()
    expect(await screen.findByText("messenger:noUsersFound")).toBeInTheDocument()
    expect(mocks.apiGet).toHaveBeenCalledExactlyOnceWith("/users?limit=10&full_name=nobody")
  })

  it("hides an earlier query's retry action as the search input changes", async () => {
    mocks.apiGet.mockRejectedValueOnce(new Error("offline"))
    render(<NewChatModal open onClose={() => {}} onSelect={() => {}} />, { wrapper })
    const input = screen.getByRole("textbox", { name: "messenger:searchUsers" })
    fireEvent.change(input, { target: { value: "failed" } })
    expect(await screen.findByRole("button", { name: "messenger:error.retry" })).toBeInTheDocument()

    fireEvent.change(input, { target: { value: "valid" } })
    expect(screen.queryByRole("button", { name: "messenger:error.retry" })).not.toBeInTheDocument()
    expect(await screen.findByText("messenger:noUsersFound")).toBeInTheDocument()
  })

  it("consumes the Escape key it handles", () => {
    const onClose = vi.fn()
    render(<NewChatModal open onClose={onClose} onSelect={() => {}} />, { wrapper })

    expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("keeps clicks inside the dialog from reaching surrounding click handlers", () => {
    const outerClick = vi.fn()
    render(
      <div role="presentation" onClick={outerClick}>
        <NewChatModal open onClose={() => {}} onSelect={() => {}} />
      </div>,
      { wrapper }
    )

    fireEvent.click(screen.getByRole("dialog"))

    expect(outerClick).not.toHaveBeenCalled()
  })

  it("renders nothing during SSR when document is unavailable", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    vi.stubGlobal("document", undefined)
    try {
      const html = renderToString(
        <AppShellProvider>
          <QueryClientProvider client={queryClient}>
            <NewChatModal open onClose={() => {}} onSelect={() => {}} />
          </QueryClientProvider>
        </AppShellProvider>
      )
      expect(html).toBe("")
    } finally {
      vi.unstubAllGlobals()
      queryClient.clear()
    }
  })
})
