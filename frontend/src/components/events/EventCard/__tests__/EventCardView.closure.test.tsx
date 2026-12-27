import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import postcss from "postcss"
import compiledCss from "@/styles/tailwind.css?inline"
import eventStyles from "@/styles/tokens/events.css?inline"
import type { CardPreviewTrigger } from "@/hooks/useCardHoverPreview"

const overlayRenderSpies = vi.hoisted(() => ({
  editDialog: vi.fn(),
  confirmDialog: vi.fn(),
  snackbar: vi.fn(),
}))

// A desktop pointer: hover previews are enabled.
vi.mock("@/hooks/useMediaQuery", () => ({ default: () => true }))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    title,
    onConfirm,
    onCancel,
  }: {
    open: boolean
    title: string
    onConfirm: () => void
    onCancel: () => void
  }) => {
    overlayRenderSpies.confirmDialog({ open })
    return open ? (
      <div role="alertdialog" data-testid="confirm-dialog">
        <h2>{title}</h2>
        <button type="button" onClick={onCancel}>
          cancel-delete
        </button>
        <button type="button" onClick={onConfirm}>
          confirm-delete
        </button>
      </div>
    ) : null
  },
}))

type SnackbarModule = typeof import("@/components/ui/Snackbar")

// The real snackbar supplies the live region; the button stands in for its
// auto-close, which the long duration keeps out of the way.
vi.mock("@/components/ui/Snackbar", async (importOriginal) => {
  const { default: RealSnackbar } = await importOriginal<SnackbarModule>()
  return {
    default: ({
      open,
      message,
      onClose,
    }: {
      open: boolean
      message: string
      onClose: () => void
    }) => {
      overlayRenderSpies.snackbar({ open, message })
      return (
        <>
          <RealSnackbar open={open} message={message} onClose={onClose} duration={600_000} />
          {open ? (
            <button type="button" data-testid="snackbar" onClick={onClose}>
              {message}
            </button>
          ) : null}
        </>
      )
    },
  }
})

vi.mock("@/components/events/EventCard/EventCardContent", () => ({
  default: (props: {
    id: string
    title: string
    speaker?: string
    startsAt: string
    endsAt?: string
    location?: string
    description?: string
    participantCount: number
    isRegistered: boolean
    isEnded: boolean
    hoveringDisabled?: boolean
    previewTrigger?: CardPreviewTrigger
  }) => (
    <div
      data-testid="event-card-content"
      data-id={props.id}
      data-speaker={props.speaker}
      data-starts={props.startsAt}
      data-ends={props.endsAt}
      data-location={props.location}
      data-description={props.description}
      data-participants={String(props.participantCount)}
      data-registered={String(props.isRegistered)}
      data-ended={String(props.isEnded)}
      data-hovering-disabled={String(props.hoveringDisabled)}
    >
      <a href="/events/event-1" {...props.previewTrigger}>
        {props.title}
      </a>
      <span data-card-clip="location">{props.location}</span>
    </div>
  ),
}))

vi.mock("@/components/events/EventCard/EventCardHero", () => ({
  default: (props: {
    id?: string
    imageUrl?: string
    title?: string
    startsAt: string
    endsAt?: string
    timeStatus?: string
    transitioning?: boolean
    priority?: boolean
  }) => (
    <div
      data-testid="event-card-hero"
      data-id={props.id}
      data-image={props.imageUrl}
      data-title={props.title}
      data-starts={props.startsAt}
      data-ends={props.endsAt}
      data-time-status={props.timeStatus}
      data-transitioning={String(props.transitioning)}
      data-priority={String(props.priority)}
    />
  ),
}))

type EventQuickViewModule = typeof import("@/components/events/EventQuickView")

vi.mock("@/components/events/EventQuickView", async (importOriginal) => ({
  ...(await importOriginal<EventQuickViewModule>()),
  EventQuickView: (props: {
    startsAt: string
    endsAt?: string
    speaker?: string
    location?: string
    description?: string
    clipped: readonly string[]
  }) => (
    <div
      data-testid="event-quick-view"
      data-starts={props.startsAt}
      data-ends={props.endsAt}
      data-speaker={props.speaker}
      data-location={props.location}
      data-description={props.description}
      data-clipped={props.clipped.join(",")}
    />
  ),
}))

vi.mock("@/components/events/EventCategoryBadge", () => ({
  EventCategoryBadge: ({ category }: { category: string }) => (
    <span data-testid="event-category">{category}</span>
  ),
}))

vi.mock("@/components/events/EventCard/EventAdminActions", () => ({
  EventAdminActions: ({
    onEdit,
    onDelete,
    disabled,
  }: {
    onEdit: () => void
    onDelete: () => void
    disabled?: boolean
  }) => (
    <div data-testid="event-admin-actions" data-disabled={String(Boolean(disabled))}>
      <button type="button" disabled={disabled} onClick={onEdit}>
        admin-edit
      </button>
      <button type="button" disabled={disabled} onClick={onDelete}>
        admin-delete
      </button>
    </div>
  ),
}))

vi.mock("@/components/events/EventEditDialog", () => ({
  EventEditDialog: ({
    open,
    onClose,
    onSave,
    originalTimes,
    openedDraft,
    conflict,
  }: {
    open: boolean
    onClose: () => void
    onSave: () => void
    originalTimes?: { startsAt?: string | null; endsAt?: string | null }
    openedDraft?: Record<string, unknown>
    conflict?: unknown
  }) => {
    overlayRenderSpies.editDialog({ open })
    return open ? (
      <div data-testid="event-edit-dialog">
        <span data-testid="original-starts">{originalTimes?.startsAt ?? "none"}</span>
        <span data-testid="original-ends">{originalTimes?.endsAt ?? "none"}</span>
        <span data-testid="opened-draft">{JSON.stringify(openedDraft)}</span>
        <span data-testid="has-conflict">{String(Boolean(conflict))}</span>
        <button type="button" onClick={onClose}>
          close-edit
        </button>
        <button type="button" onClick={onSave}>
          save-edit
        </button>
      </div>
    ) : null
  },
}))

vi.mock("@/utils/eventsTransition", () => ({
  clearEventsHeroId: vi.fn(),
}))

import { EventCardView, type EventCardViewProps } from "../EventCardView"
import { CARD_PREVIEW_DELAY } from "@/hooks/useCardHoverPreview"
import { clearEventsHeroId } from "@/utils/eventsTransition"

const makeProps = (overrides: Partial<EventCardViewProps> = {}): EventCardViewProps => ({
  id: "event-1",
  title: "Workshop",
  speaker: "Speaker",
  startsAt: "2026-06-15T14:00:00Z",
  endsAt: "2026-06-15T16:00:00Z",
  location: "Room 1",
  description: "Description",
  imageUrl: "https://example.test/event.jpg",
  participantCount: 3,
  isRegistered: false,
  isEnded: false,
  isAdmin: false,
  loading: false,
  error: "",
  hoveringDisabled: false,
  timeStatus: "soon",
  category: "workshop",
  editOpen: false,
  confirmDeleteOpen: false,
  openedDraft: {},
  menuAnchor: null,
  setMenuAnchor: vi.fn(),
  menuId: "event-menu-1",
  onEditOpen: vi.fn(),
  onEditClose: vi.fn(),
  onDeleteOpen: vi.fn(),
  onDeleteClose: vi.fn(),
  onDeleteConfirm: vi.fn(),
  onEditSave: vi.fn(),
  editDraft: {},
  setEditDraft: vi.fn(),
  imageLoading: false,
  newImage: null,
  setNewImage: vi.fn(),
  previewUrl: null,
  onErrorClose: vi.fn(),
  t: {
    deleteTitle: "Delete event",
    deleteDesc: "Cannot undo",
    confirm: "Delete",
    cancel: "Cancel",
  },
  ...overrides,
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  overlayRenderSpies.editDialog.mockReset()
  overlayRenderSpies.confirmDialog.mockReset()
  overlayRenderSpies.snackbar.mockReset()
})

const titleLink = () => screen.getByRole("link", { name: "Workshop" })
const preview = () => screen.queryByTestId("card-hover-preview")
const focusTitle = () =>
  act(() => {
    titleLink().focus()
  })

describe("EventCardView closure paths", () => {
  it("opens the hover preview from the title link, outside the card, and tracks view transitions", async () => {
    await act(async () => {
      render(<EventCardView {...makeProps()} />)
    })
    vi.useFakeTimers()
    const card = screen.getByTestId("event-card")
    const hero = screen.getByTestId("event-card-hero")

    expect(preview()).toBeNull()
    expect(card).toHaveClass("events-card-container", "cursor-pointer")
    expect(card).toHaveClass("overflow-hidden")
    expect(card).toHaveClass(
      "rounded-xl",
      "border",
      "border-border-subtle",
      "bg-surface",
      "hover:border-border-strong"
    )
    fireEvent.mouseEnter(titleLink())
    act(() => {
      vi.advanceTimersByTime(CARD_PREVIEW_DELAY.open)
    })
    const panel = preview()!
    expect(panel).toHaveAttribute("role", "tooltip")
    expect(titleLink()).toHaveAttribute("aria-describedby", panel.id)
    // Portalled to <body>: no card, grid item or wrapper can stack above it.
    expect(card).not.toContainElement(panel)
    expect(panel.parentElement?.parentElement).toBe(document.body)
    const quickView = screen.getByTestId("event-quick-view")
    expect(quickView).toHaveAttribute("data-starts", "2026-06-15T14:00:00Z")
    expect(quickView).toHaveAttribute("data-ends", "2026-06-15T16:00:00Z")
    expect(quickView).toHaveAttribute("data-speaker", "Speaker")
    expect(quickView).toHaveAttribute("data-location", "Room 1")
    expect(quickView).toHaveAttribute("data-description", "Description")
    // JSDOM lays nothing out, so the marked location counts as hidden on the card.
    expect(quickView).toHaveAttribute("data-clipped", "location")

    fireEvent.pointerDown(card)
    expect(clearEventsHeroId).toHaveBeenCalledOnce()
    expect(hero).toHaveAttribute("data-transitioning", "true")

    fireEvent.mouseLeave(card)
    expect(hero).toHaveAttribute("data-transitioning", "false")
  })

  it("renders the card without a stacking wrapper or a z-index hack", () => {
    const { container } = render(
      <div className="events-theme">
        <div className="css-stagger-item" data-testid="grid-item">
          <EventCardView {...makeProps()} />
        </div>
      </div>
    )

    expect(screen.getByTestId("event-card").parentElement).toBe(screen.getByTestId("grid-item"))
    expect(container.querySelector(".event-quick-view-host")).toBeNull()
    expect(eventStyles).not.toMatch(/quick-view|css-stagger-item:has/u)
  })

  it("shows the title link's keyboard focus on the whole card, outside its clamped heading", async () => {
    await act(async () => {
      render(<EventCardView {...makeProps()} />)
    })
    const focusRing = "has-[a:focus-visible]:shadow-focus"
    expect(screen.getByTestId("event-card")).toHaveClass(focusRing)

    // The compiled rule draws the design-system focus ring when the link has visible focus.
    const rules: string[] = []
    postcss.parse(compiledCss).walkRules((rule) => {
      if (rule.selector.startsWith(`.${CSS.escape(focusRing)}`)) rules.push(rule.toString())
    })
    expect(rules.join("\n")).toMatch(
      /:has\(:is\(a:focus-visible\)\) \{\s*--tw-shadow: var\(--raw-shadow-focus\);/u
    )
  })

  it("keeps hover and transition behavior disabled when requested", () => {
    render(<EventCardView {...makeProps({ hoveringDisabled: true })} />)
    const card = screen.getByTestId("event-card")

    expect(card).toHaveClass("cursor-default")
    expect(card).not.toHaveClass("hover:border-border-strong")

    focusTitle()
    fireEvent.pointerDown(card)

    expect(preview()).not.toBeInTheDocument()
    expect(screen.getByTestId("event-card-hero")).toHaveAttribute("data-transitioning", "false")
    expect(clearEventsHeroId).not.toHaveBeenCalled()
  })

  it.each([
    ["hoveringDisabled", { hoveringDisabled: true }],
    ["editOpen", { editOpen: true }],
    ["confirmDeleteOpen", { confirmDeleteOpen: true }],
    ["the admin menu", { menuAnchor: document.createElement("button") }],
  ] as const)(
    "hides an open preview when %s becomes active and keeps it closed",
    async (_state, overrides) => {
      const { rerender } = render(<EventCardView {...makeProps()} />)
      focusTitle()
      expect(preview()).toBeInTheDocument()

      rerender(<EventCardView {...makeProps(overrides)} />)
      expect(preview()).not.toBeInTheDocument()
      rerender(<EventCardView {...makeProps()} />)
      expect(preview()).not.toBeInTheDocument()
      await act(async () => undefined)
    }
  )

  it("closes the preview on Escape and passes sparse event fields through", () => {
    render(
      <EventCardView
        {...makeProps({ endsAt: undefined, speaker: undefined, description: undefined })}
      />
    )
    focusTitle()

    const quickView = screen.getByTestId("event-quick-view")
    expect(quickView).not.toHaveAttribute("data-ends")
    expect(quickView).not.toHaveAttribute("data-speaker")
    expect(quickView).not.toHaveAttribute("data-description")

    fireEvent.keyDown(document, { key: "Escape" })
    expect(preview()).toBeNull()
  })

  it("opens with the schedule in the browser zone while the campus zone is unavailable", () => {
    // No campus zone is provided, and the card truncates nothing the event has.
    render(<EventCardView {...makeProps({ location: undefined })} />)
    focusTitle()

    const panel = preview()!
    expect(panel).toBeInTheDocument()
    expect(titleLink()).toHaveAttribute("aria-describedby", panel.id)
  })

  it("does not open an empty preview: no schedule and no truncated text", () => {
    render(<EventCardView {...makeProps({ startsAt: "not-a-date", location: undefined })} />)
    focusTitle()

    expect(preview()).toBeNull()
    expect(screen.queryByTestId("event-quick-view")).toBeNull()
    expect(titleLink()).not.toHaveAttribute("aria-describedby")
  })

  it("opens without a schedule when the card truncates a text", () => {
    render(<EventCardView {...makeProps({ startsAt: "not-a-date" })} />)
    focusTitle()

    expect(screen.getByTestId("event-quick-view")).toHaveAttribute("data-clipped", "location")
  })

  it("closes the preview when a modal dialog opens over the page", async () => {
    render(<EventCardView {...makeProps()} />)
    focusTitle()
    expect(preview()).toBeInTheDocument()

    const modal = document.createElement("div")
    modal.setAttribute("role", "dialog")
    modal.setAttribute("aria-modal", "true")
    try {
      act(() => {
        document.body.append(modal)
      })
      await waitFor(() => expect(preview()).toBeNull())
      expect(titleLink()).not.toHaveAttribute("aria-describedby")
    } finally {
      modal.remove()
    }
  })

  it("refreshes hover and transition callbacks when the disabled state changes", () => {
    const clear = vi.mocked(clearEventsHeroId)
    const { rerender } = render(<EventCardView {...makeProps()} />)
    const card = screen.getByTestId("event-card")

    focusTitle()
    expect(preview()).toBeInTheDocument()

    rerender(<EventCardView {...makeProps({ hoveringDisabled: true })} />)
    act(() => {
      titleLink().blur()
    })
    focusTitle()
    fireEvent.pointerDown(card)

    expect(preview()).not.toBeInTheDocument()
    expect(clear).not.toHaveBeenCalled()
  })

  it("forwards card metadata to the hero and content presenters", () => {
    render(<EventCardView {...makeProps({ isRegistered: true, isEnded: true, priority: true })} />)

    const hero = screen.getByTestId("event-card-hero")
    expect(hero).toHaveAttribute("data-id", "event-1")
    expect(hero).toHaveAttribute("data-image", "https://example.test/event.jpg")
    expect(hero).toHaveAttribute("data-time-status", "soon")
    expect(hero).toHaveAttribute("data-priority", "true")

    const content = screen.getByTestId("event-card-content")
    expect(content).toHaveAttribute("data-speaker", "Speaker")
    expect(content).toHaveAttribute("data-ends", "2026-06-15T16:00:00Z")
    expect(content).toHaveAttribute("data-location", "Room 1")
    expect(content).toHaveAttribute("data-description", "Description")
    expect(content).toHaveAttribute("data-participants", "3")
    expect(content).toHaveAttribute("data-registered", "true")
    expect(content).toHaveAttribute("data-ended", "true")
  })

  it("renders lazy admin/edit flows plus delete and error callbacks", async () => {
    const user = userEvent.setup()
    const callbacks = {
      onEditOpen: vi.fn(),
      onEditClose: vi.fn(),
      onDeleteOpen: vi.fn(),
      onDeleteClose: vi.fn(),
      onDeleteConfirm: vi.fn(),
      onEditSave: vi.fn(),
      onErrorClose: vi.fn(),
    }
    await act(async () => {
      render(
        <EventCardView
          {...makeProps({
            ...callbacks,
            isAdmin: true,
            editOpen: true,
            confirmDeleteOpen: true,
            error: "Save failed",
            location: "Room 2",
            openedDraft: { title: "Opened workshop" },
          })}
        />
      )
    })

    await waitFor(() => expect(screen.getByTestId("event-admin-actions")).toBeInTheDocument())
    expect(screen.getByTestId("event-edit-dialog")).toBeInTheDocument()
    expect(screen.getByTestId("original-starts")).toHaveTextContent("2026-06-15T14:00:00Z")
    expect(screen.getByTestId("opened-draft")).toHaveTextContent('{"title":"Opened workshop"}')
    expect(screen.getByTestId("confirm-dialog")).toBeInTheDocument()
    expect(screen.getByTestId("snackbar")).toHaveTextContent("Save failed")

    await user.click(screen.getByRole("button", { name: "admin-edit" }))
    await user.click(screen.getByRole("button", { name: "admin-delete" }))
    await user.click(screen.getByRole("button", { name: "close-edit" }))
    await user.click(screen.getByRole("button", { name: "save-edit" }))
    await user.click(screen.getByRole("button", { name: "cancel-delete" }))
    await user.click(screen.getByRole("button", { name: "confirm-delete" }))
    await user.click(screen.getByTestId("snackbar"))

    expect(callbacks.onEditOpen).toHaveBeenCalledOnce()
    expect(callbacks.onDeleteOpen).toHaveBeenCalledOnce()
    expect(callbacks.onEditClose).toHaveBeenCalledOnce()
    expect(callbacks.onEditSave).toHaveBeenCalledOnce()
    expect(callbacks.onDeleteClose).toHaveBeenCalledOnce()
    expect(callbacks.onDeleteConfirm).toHaveBeenCalledOnce()
    expect(callbacks.onErrorClose).toHaveBeenCalledOnce()
  })

  it("disables lazy admin actions while an event mutation is pending", async () => {
    await act(async () => {
      render(<EventCardView {...makeProps({ isAdmin: true, loading: true })} />)
    })

    await waitFor(() => expect(screen.getByTestId("event-admin-actions")).toBeInTheDocument())
    expect(screen.getByTestId("event-admin-actions")).toHaveAttribute("data-disabled", "true")
    expect(screen.getByRole("button", { name: "admin-edit" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "admin-delete" })).toBeDisabled()
  })

  it("hands the saved card times to the edit dialog, which validates the draft itself", async () => {
    await act(async () => {
      render(
        <EventCardView
          {...makeProps({ isAdmin: true, editOpen: true, endsAt: undefined, location: "" })}
        />
      )
    })

    await waitFor(() => expect(screen.getByTestId("event-edit-dialog")).toBeInTheDocument())
    expect(screen.getByTestId("original-starts")).toHaveTextContent("2026-06-15T14:00:00Z")
    expect(screen.getByTestId("original-ends")).toHaveTextContent("none")
  })

  it("mounts lazy edit and confirm dialogs only when active and opens the snackbar only on error", async () => {
    const { rerender } = render(<EventCardView {...makeProps()} />)

    expect(overlayRenderSpies.editDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.confirmDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.snackbar).toHaveBeenCalledWith({ open: false, message: "" })

    rerender(<EventCardView {...makeProps({ isAdmin: true })} />)
    expect(overlayRenderSpies.editDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.confirmDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.snackbar).not.toHaveBeenCalledWith(
      expect.objectContaining({ open: true })
    )

    rerender(
      <EventCardView {...makeProps({ isAdmin: false, editOpen: true, confirmDeleteOpen: true })} />
    )
    expect(overlayRenderSpies.editDialog).not.toHaveBeenCalled()
    expect(overlayRenderSpies.confirmDialog).not.toHaveBeenCalled()

    rerender(
      <EventCardView
        {...makeProps({
          isAdmin: true,
          editOpen: true,
          confirmDeleteOpen: true,
          error: "Save error",
        })}
      />
    )
    await waitFor(() => expect(screen.getByTestId("event-edit-dialog")).toBeInTheDocument())
    expect(overlayRenderSpies.editDialog).toHaveBeenCalledWith({ open: true })
    expect(overlayRenderSpies.confirmDialog).toHaveBeenCalledWith({ open: true })
    expect(overlayRenderSpies.snackbar).toHaveBeenCalledWith({ open: true, message: "Save error" })
  })

  it("announces an error through the live region mounted before the message", () => {
    const { container, rerender } = render(<EventCardView {...makeProps()} />)
    const liveRegion = container.querySelector('[aria-live="polite"]')

    expect(liveRegion).toBeInTheDocument()
    expect(liveRegion).toBeEmptyDOMElement()

    rerender(<EventCardView {...makeProps({ error: "Save failed" })} />)
    expect(container.querySelector('[aria-live="polite"]')).toBe(liveRegion)
    expect(liveRegion).toHaveTextContent("Save failed")
  })

  it("forwards openedDraft timestamps and conflict state to EventEditDialog", async () => {
    render(
      <EventCardView
        {...makeProps({
          isAdmin: true,
          editOpen: true,
          openedDraft: {
            starts_at: "2026-06-16T10:00:00Z",
            ends_at: "2026-06-16T12:00:00Z",
          },
          editConflict: {
            state: { status: "refused", refused: "v1" },
            onShow: vi.fn(),
            onUseLatest: vi.fn(),
            onSaveAnyway: vi.fn(),
          },
        })}
      />
    )

    await waitFor(() => expect(screen.getByTestId("event-edit-dialog")).toBeInTheDocument())
    expect(screen.getByTestId("original-starts")).toHaveTextContent("2026-06-16T10:00:00Z")
    expect(screen.getByTestId("original-ends")).toHaveTextContent("2026-06-16T12:00:00Z")
    expect(screen.getByTestId("has-conflict")).toHaveTextContent("true")
  })
})
