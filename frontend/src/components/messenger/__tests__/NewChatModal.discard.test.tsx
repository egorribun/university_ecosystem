type FocusTrapModule = typeof import("focus-trap")
type ApiClientModule = typeof import("@/api/client")

import { useState, type ComponentProps } from "react"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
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

import { NewChatModal } from "@/components/messenger/NewChatModal"

type CloseTrigger = "escape" | "close" | "backdrop"
type ModalProps = ComponentProps<typeof NewChatModal>

const queryClients: QueryClient[] = []

function renderModal(overrides: Partial<ModalProps> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  queryClients.push(queryClient)
  const i18n = createI18nInstance("en")
  const onClose = overrides.onClose ?? vi.fn()
  const onSelect = overrides.onSelect ?? vi.fn()
  const onCreateGroup = overrides.onCreateGroup ?? vi.fn()
  const baseProps: ModalProps = {
    open: true,
    onClose,
    onSelect,
    onCreateGroup,
    ...overrides,
  }
  const wrap = (props: ModalProps) => (
    <I18nextProvider i18n={i18n}>
      <AppShellProvider>
        <QueryClientProvider client={queryClient}>
          <NewChatModal {...props} />
        </QueryClientProvider>
      </AppShellProvider>
    </I18nextProvider>
  )
  const view = render(wrap(baseProps))
  return {
    onClose,
    onSelect,
    onCreateGroup,
    rerenderModal: (next: Partial<ModalProps>) => view.rerender(wrap({ ...baseProps, ...next })),
  }
}

function getBackdrop() {
  const backdrop = screen.getByRole("dialog").previousElementSibling
  if (!(backdrop instanceof HTMLElement)) {
    throw new Error("Expected a backdrop element before the dialog")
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

async function selectMember(fullName: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Search users" }), {
    target: { value: "user" },
  })
  const option = await screen.findByRole("option", { name: (label) => label.includes(fullName) })
  fireEvent.click(option)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.apiGet.mockResolvedValue({
    data: [
      {
        id: "u1",
        full_name: "Alice Doe",
        email: "alice@example.invalid",
        avatar_url: null,
      },
    ],
  })
})

afterEach(() => {
  for (const client of queryClients) client.clear()
  queryClients.length = 0
  vi.restoreAllMocks()
})

describe("NewChatModal discard confirmation", () => {
  it.each(["escape", "close", "backdrop"] as const)(
    "closes an untouched DM modal immediately on %s without asking",
    (trigger) => {
      const { onClose } = renderModal()

      closeBy(trigger)

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    }
  )

  it.each(["escape", "close", "backdrop"] as const)(
    "closes an untouched group modal immediately on %s without asking",
    (trigger) => {
      const { onClose } = renderModal()
      fireEvent.click(screen.getByRole("tab", { name: "Group" }))

      closeBy(trigger)

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    }
  )

  it.each(["escape", "close", "backdrop"] as const)(
    "closes immediately on %s with a whitespace-only group name",
    (trigger) => {
      const { onClose } = renderModal()
      fireEvent.click(screen.getByRole("tab", { name: "Group" }))
      fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
        target: { value: "   " },
      })

      closeBy(trigger)

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    }
  )

  it.each(["escape", "close", "backdrop"] as const)(
    "closes immediately on %s after typing only in the user search field",
    (trigger) => {
      const { onClose } = renderModal()
      fireEvent.change(screen.getByRole("textbox", { name: "Search users" }), {
        target: { value: "alice" },
      })

      closeBy(trigger)

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    }
  )

  it.each(["escape", "close", "backdrop"] as const)(
    "asks on %s when a group name has been typed",
    (trigger) => {
      const { onClose, onCreateGroup } = renderModal()
      fireEvent.click(screen.getByRole("tab", { name: "Group" }))
      fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
        target: { value: "Study Group" },
      })

      closeBy(trigger)

      expectConfirmationOpen()
      expect(onClose).not.toHaveBeenCalled()
      expect(onCreateGroup).not.toHaveBeenCalled()
    }
  )

  it.each(["escape", "close", "backdrop"] as const)(
    "asks on %s when a member is selected with an empty group name",
    async (trigger) => {
      const { onClose, onCreateGroup } = renderModal()
      fireEvent.click(screen.getByRole("tab", { name: "Group" }))
      await selectMember("Alice Doe")

      closeBy(trigger)

      expectConfirmationOpen()
      expect(onClose).not.toHaveBeenCalled()
      expect(onCreateGroup).not.toHaveBeenCalled()
    }
  )

  it("keeps the modal open and intact when clicking Keep editing without reaching the backdrop", async () => {
    const { onClose, onCreateGroup } = renderModal()
    fireEvent.click(screen.getByRole("tab", { name: "Group" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
      target: { value: "Project Team" },
    })
    await selectMember("Alice Doe")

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
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Project Team")
    expect(screen.getByRole("button", { name: "Remove Alice Doe" })).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    expect(onCreateGroup).not.toHaveBeenCalled()
  })

  it("keeps the modal open and intact when pressing Escape on the confirmation dialog", async () => {
    const user = userEvent.setup()
    const { onClose } = renderModal()
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Search users" })).toHaveFocus())

    fireEvent.click(screen.getByRole("tab", { name: "Group" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
      target: { value: "Project Team" },
    })
    await selectMember("Alice Doe")

    const closeButton = screen.getByRole("button", { name: "Close" })
    closeButton.focus()
    fireEvent.click(closeButton)

    const confirmation = expectConfirmationOpen()
    const keepEditing = within(confirmation).getByRole("button", { name: "Keep editing" })
    await waitFor(() => expect(keepEditing).toHaveFocus())

    await user.keyboard("{Escape}")

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Project Team")
    expect(screen.getByRole("button", { name: "Remove Alice Doe" })).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(closeButton).toHaveFocus())
  })

  it("dismisses only the confirmation dialog on document Escape", () => {
    const { onClose } = renderModal()
    fireEvent.click(screen.getByRole("tab", { name: "Group" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
      target: { value: "Project Team" },
    })

    closeBy("escape")
    expectConfirmationOpen()

    fireEvent.keyDown(document, { key: "Escape" })

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Project Team")
    expect(onClose).not.toHaveBeenCalled()
  })

  it("calls onClose once and does not call onCreateGroup when discarding changes", async () => {
    const { onClose, onCreateGroup } = renderModal()
    fireEvent.click(screen.getByRole("tab", { name: "Group" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
      target: { value: "Project Team" },
    })
    await selectMember("Alice Doe")

    closeBy("close")
    const confirmation = expectConfirmationOpen()
    fireEvent.click(within(confirmation).getByRole("button", { name: "Discard changes" }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onCreateGroup).not.toHaveBeenCalled()
  })

  it("gives the focus back to the button that opened the modal once discarded", async () => {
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
            open new chat
          </button>
          <NewChatModal
            open={open}
            onClose={() => setOpen(false)}
            onSelect={vi.fn()}
            onCreateGroup={vi.fn()}
          />
        </>
      )
    }
    render(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <QueryClientProvider client={queryClient}>
            <Page />
          </QueryClientProvider>
        </AppShellProvider>
      </I18nextProvider>
    )
    const opener = screen.getByRole("button", { name: "open new chat" })
    await user.click(opener)
    await user.click(screen.getByRole("tab", { name: "Group" }))
    await user.type(screen.getByRole("textbox", { name: "Group name" }), "Project Team")
    await user.keyboard("{Escape}")
    const confirmation = expectConfirmationOpen()
    await user.click(within(confirmation).getByRole("button", { name: "Discard changes" }))

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await waitFor(() => expect(opener).toHaveFocus())
  })

  it("closes without asking after clearing the group name", () => {
    const { onClose } = renderModal()
    fireEvent.click(screen.getByRole("tab", { name: "Group" }))
    const nameInput = screen.getByRole("textbox", { name: "Group name" })
    fireEvent.change(nameInput, { target: { value: "Temp" } })
    fireEvent.change(nameInput, { target: { value: "" } })

    closeBy("escape")

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("closes without asking after removing selected members", async () => {
    const { onClose } = renderModal()
    fireEvent.click(screen.getByRole("tab", { name: "Group" }))
    await selectMember("Alice Doe")
    fireEvent.click(screen.getByRole("button", { name: "Remove Alice Doe" }))

    closeBy("close")

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it.each(["escape", "close", "backdrop"] as const)(
    "asks nothing on %s and stays while the group is being created",
    async (trigger) => {
      const { onClose, rerenderModal } = renderModal()
      fireEvent.click(screen.getByRole("tab", { name: "Group" }))
      fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
        target: { value: "Project Team" },
      })
      await selectMember("Alice Doe")

      rerenderModal({ isCreatingGroup: true })
      closeBy(trigger)

      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()

      // The request failed: the name is still there, and leaving asks again.
      rerenderModal({ isCreatingGroup: false })
      expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Project Team")
      closeBy(trigger)
      expectConfirmationOpen()
    }
  )

  it("takes nothing more while the group is created, keeps the focus and says so", async () => {
    const user = userEvent.setup()
    mocks.apiGet.mockResolvedValue({
      data: ["Alice", "Bruno"].map((name) => ({
        id: name,
        full_name: name,
        email: `${name}@example.invalid`,
        avatar_url: null,
      })),
    })
    const onCreateGroup = vi.fn()
    const { rerenderModal } = renderModal({ onCreateGroup })
    fireEvent.click(screen.getByRole("tab", { name: "Group" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
      target: { value: "Project Team" },
    })
    await selectMember("Alice")
    await selectMember("Bruno")
    await user.click(screen.getByRole("button", { name: "Create group" }))
    expect(onCreateGroup).toHaveBeenCalledOnce()

    rerenderModal({ isCreatingGroup: true })

    const locked = () => [
      screen.getByRole("button", { name: "Close" }),
      screen.getByRole("tab", { name: "Direct" }),
      screen.getByRole("tab", { name: "Group" }),
      screen.getByRole("textbox", { name: "Group name" }),
      screen.getByRole("button", { name: "Remove Alice" }),
      screen.getByRole("button", { name: "Remove Bruno" }),
      ...screen.getAllByRole("option"),
    ]
    for (const control of locked()) expect(control).toBeDisabled()
    expect(screen.getByRole("status")).toHaveTextContent("Creating…")
    const submit = screen.getByRole("button", { name: "Creating…" })
    expect(submit).toHaveFocus()
    // Not natively disabled: a browser would drop the focus from it.
    expect(submit).toBeEnabled()
    expect(submit).toHaveAttribute("aria-disabled", "true")
    expect(submit).toHaveAttribute("aria-busy", "true")
    await user.click(submit)
    expect(onCreateGroup).toHaveBeenCalledOnce()

    rerenderModal({ isCreatingGroup: false })
    for (const control of locked()) expect(control).toBeEnabled()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("drops an open confirmation dialog when closed externally", () => {
    const { onClose, rerenderModal } = renderModal()
    fireEvent.click(screen.getByRole("tab", { name: "Group" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
      target: { value: "Draft" },
    })

    closeBy("escape")
    expectConfirmationOpen()

    rerenderModal({ open: false })
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    rerenderModal({ open: true })
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })
})
