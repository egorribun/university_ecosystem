type FocusTrapModule = typeof import("focus-trap")
type ApiClientModule = typeof import("@/api/client")

import type { ComponentProps } from "react"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"
import useFocusTrap from "@/hooks/useFocusTrap"
import { createI18nInstance } from "@/i18n/config"

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
}))

// Keep the real focus-trap lifecycle and trap stack; jsdom has no layout.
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

type ModalProps = ComponentProps<typeof NewChatModal>

interface ExtraOptions {
  siblingTrapOpen?: boolean
  showOtherDialog?: boolean
}

const queryClients: QueryClient[] = []

function SiblingTrapDialog({ open }: { open: boolean }) {
  const ref = useFocusTrap<HTMLDivElement>({
    active: open,
    escapeDeactivates: false,
    returnFocus: true,
  })
  if (!open) return null
  return (
    <div ref={ref} role="dialog" aria-label="Sibling dialog">
      <button type="button">Sibling action</button>
    </div>
  )
}

function renderModal(overrides: Partial<ModalProps> = {}, extra: ExtraOptions = {}) {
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
  const wrap = (props: ModalProps, nextExtra: ExtraOptions) => (
    <I18nextProvider i18n={i18n}>
      <AppShellProvider>
        <QueryClientProvider client={queryClient}>
          <NewChatModal {...props} />
          <SiblingTrapDialog open={nextExtra.siblingTrapOpen ?? false} />
          {nextExtra.showOtherDialog && (
            <div role="dialog" aria-label="Other dialog">
              <button type="button">Other action</button>
            </div>
          )}
        </QueryClientProvider>
      </AppShellProvider>
    </I18nextProvider>
  )
  const view = render(wrap(baseProps, extra))
  return {
    onClose,
    rerenderModal: (next: Partial<ModalProps>, nextExtra: ExtraOptions = extra) =>
      view.rerender(wrap({ ...baseProps, ...next }, nextExtra)),
  }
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

describe("NewChatModal edge cases", () => {
  it("ignores Escape while another focus trap is active and resumes after it closes", async () => {
    const { onClose, rerenderModal } = renderModal({}, { siblingTrapOpen: false })
    expect(screen.getByRole("dialog", { name: "New chat" })).toBeInTheDocument()

    rerenderModal({ open: true }, { siblingTrapOpen: true })
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sibling action" })).toHaveFocus()
    )

    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).not.toHaveBeenCalled()

    rerenderModal({ open: true }, { siblingTrapOpen: false })
    expect(screen.queryByRole("dialog", { name: "Sibling dialog" })).not.toBeInTheDocument()

    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("restores Escape after closing while paused by another trap and reopening", async () => {
    const { onClose, rerenderModal } = renderModal({}, { siblingTrapOpen: false })
    expect(screen.getByRole("dialog", { name: "New chat" })).toBeInTheDocument()

    rerenderModal({ open: true }, { siblingTrapOpen: true })
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sibling action" })).toHaveFocus()
    )

    rerenderModal({ open: false }, { siblingTrapOpen: true })
    expect(screen.queryByRole("dialog", { name: "New chat" })).not.toBeInTheDocument()

    rerenderModal({ open: false }, { siblingTrapOpen: false })
    expect(screen.queryByRole("dialog", { name: "Sibling dialog" })).not.toBeInTheDocument()

    rerenderModal({ open: true }, { siblingTrapOpen: false })
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("keeps confirmation open on Escape from another dialog, closes on its own", () => {
    const { onClose } = renderModal({}, { showOtherDialog: true })
    fireEvent.click(screen.getByRole("tab", { name: "Group" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Group name" }), {
      target: { value: "Project Team" },
    })

    const newChatDialog = screen.getByRole("dialog", { name: "New group" })
    fireEvent.keyDown(newChatDialog, { key: "Escape" })
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()

    fireEvent.keyDown(screen.getByRole("button", { name: "Other action" }), { key: "Escape" })
    expect(screen.getByRole("alertdialog")).toBeInTheDocument()
    expect(newChatDialog).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.keyDown(newChatDialog, { key: "Escape" })
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(newChatDialog).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: "Group name" })).toHaveValue("Project Team")
    expect(onClose).not.toHaveBeenCalled()
  })

  it("ignores an Escape event whose default action was already prevented", () => {
    const { onClose } = renderModal()
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    event.preventDefault()

    fireEvent(screen.getByRole("dialog"), event)

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("keeps submit enabled while creating an incomplete group and clears busy ARIA", () => {
    const { rerenderModal } = renderModal()
    fireEvent.click(screen.getByRole("tab", { name: "Group" }))

    const idleButton = screen.getByRole("button", { name: "Create group" })
    expect(idleButton).toBeDisabled()
    expect(idleButton).not.toHaveAttribute("aria-disabled")
    expect(idleButton).not.toHaveAttribute("aria-busy")

    rerenderModal({ isCreatingGroup: true })
    const creatingButton = screen.getByRole("button", { name: "Creating…" })
    expect(creatingButton).toBeEnabled()
    expect(creatingButton).toHaveAttribute("aria-disabled", "true")
    expect(creatingButton).toHaveAttribute("aria-busy", "true")

    rerenderModal({ isCreatingGroup: false })
    const restoredButton = screen.getByRole("button", { name: "Create group" })
    expect(restoredButton).toBeDisabled()
    expect(restoredButton).not.toHaveAttribute("aria-disabled")
    expect(restoredButton).not.toHaveAttribute("aria-busy")
  })
})
