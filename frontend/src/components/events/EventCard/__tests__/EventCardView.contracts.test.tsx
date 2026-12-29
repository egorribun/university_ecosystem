import { render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const captured = vi.hoisted(() => ({
  conflict: undefined as unknown,
  originalEnds: undefined as string | null | undefined,
}))

vi.mock("@/hooks/useMediaQuery", () => ({ default: () => false }))
vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("@/components/events/EventCard/EventCardContent", () => ({ default: () => null }))
vi.mock("@/components/events/EventCard/EventCardHero", () => ({ default: () => null }))
vi.mock("@/components/events/EventCategoryBadge", () => ({ EventCategoryBadge: () => null }))
vi.mock("@/components/events/EventCard/EventAdminActions", () => ({
  EventAdminActions: () => null,
}))
vi.mock("@/components/events/EventEditDialog", () => ({
  EventEditDialog: (props: {
    originalTimes?: { startsAt?: string | null; endsAt?: string | null }
    conflict?: unknown
  }) => {
    captured.originalEnds = props.originalTimes?.endsAt
    captured.conflict = props.conflict
    return <div data-testid="event-edit-dialog" />
  },
}))

import { EventCardView, type EventCardViewProps } from "../EventCardView"

const makeProps = (overrides: Partial<EventCardViewProps> = {}): EventCardViewProps => ({
  id: "event-1",
  title: "Workshop",
  startsAt: "2026-06-15T14:00:00Z",
  endsAt: "2026-06-15T16:00:00Z",
  participantCount: 3,
  isRegistered: false,
  isEnded: false,
  isAdmin: true,
  loading: false,
  error: "",
  hoveringDisabled: false,
  timeStatus: "none",
  category: "workshop",
  editOpen: true,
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

describe("EventCardView contracts", () => {
  beforeEach(() => {
    captured.conflict = undefined
    captured.originalEnds = undefined
  })

  it("falls back to endsAt for originalTimes.endsAt when openedDraft omits ends_at", async () => {
    render(<EventCardView {...makeProps({ openedDraft: { title: "Opened" } })} />)

    await waitFor(() => expect(screen.getByTestId("event-edit-dialog")).toBeInTheDocument())
    expect(captured.originalEnds).toBe("2026-06-15T16:00:00Z")
  })

  it("forwards the exact editConflict reference to EventEditDialog", async () => {
    const editConflict = {
      state: { status: "refused" as const, refused: "v1" },
      onShow: vi.fn(),
      onUseLatest: vi.fn(),
      onSaveAnyway: vi.fn(),
    }
    render(<EventCardView {...makeProps({ editConflict })} />)

    await waitFor(() => expect(screen.getByTestId("event-edit-dialog")).toBeInTheDocument())
    expect(captured.conflict).toBe(editConflict)
  })
})
