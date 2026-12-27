import { StrictMode } from "react"
type _MockedModuleType1 = typeof import("@/utils/eventDateTime")
import { renderHook, act, waitFor } from "@testing-library/react"
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"

vi.mock("@/utils/eventDateTime", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    resolveCampusEventDateRange: vi.fn(actual.resolveCampusEventDateRange),
  }
})

import * as eventDateTime from "@/utils/eventDateTime"
import { editConflictError } from "@/tests/helpers/editConflictError"
import { useEventCardLogic } from "../useEventCardLogic"

const { language } = vi.hoisted(() => ({ language: { current: "ru" } }))
const { campusTimezone } = vi.hoisted(() => ({
  campusTimezone: { current: "America/New_York" as string | null },
}))

// Mock dependencies (mirrors the existing useEventCardLogic.test.tsx scaffold).
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: vi.fn(() => ({ user: { id: 1, role: "admin" } })),
}))

const mockNavigate = vi.fn()
vi.mock("@tanstack/react-router", () => ({
  useNavigate: vi.fn(() => mockNavigate),
}))

vi.mock("react-i18next", () => ({
  useTranslation: vi.fn(() => ({
    t: (s: string) => s,
    i18n: {
      get language() {
        return language.current
      },
    },
  })),
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => campusTimezone.current,
}))

const mockRegistration = {
  isRegistered: false,
  participantCount: 0,
  register: vi.fn(),
  unregister: vi.fn(),
}
vi.mock("@/hooks/useEventRegistration", () => ({
  useEventRegistration: vi.fn(() => mockRegistration),
}))

const mockGet = vi.fn(async (..._a: unknown[]) => ({ data: {} }))
const mockPost = vi.fn(async (..._a: unknown[]) => ({ data: { url: "uploaded.png" } }) as any)
const mockPatch = vi.fn(async (..._a: unknown[]) => ({ data: {} }) as any)
const mockApiDelete = vi.fn(async (..._a: unknown[]) => ({ data: {} }) as any)
vi.mock("@/api/client", () => ({
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    patch: (...args: unknown[]) => mockPatch(...args),
    delete: (...args: unknown[]) => mockApiDelete(...args),
  },
}))

describe("useEventCardLogic (branches)", () => {
  const eventProps = {
    id: "event-1",
    title: "Initial Title",
    starts_at: "2026-12-01T10:00:00Z",
    ends_at: "2026-12-01T12:00:00Z",
  }

  let createObjectURL: ReturnType<typeof vi.fn>
  let revokeObjectURL: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    language.current = "ru"
    campusTimezone.current = "America/New_York"
    createObjectURL = vi.fn(() => "blob:preview-url")
    revokeObjectURL = vi.fn()
    ;(globalThis.URL as any).createObjectURL = createObjectURL
    ;(globalThis.URL as any).revokeObjectURL = revokeObjectURL
    mockPost.mockResolvedValue({ data: { url: "uploaded.png" } } as any)
    mockPatch.mockResolvedValue({ data: {} } as any)
    mockApiDelete.mockResolvedValue({ data: {} } as any)
  })

  afterEach(() => {
    // Reset to safe no-ops (NOT delete): React flushes the newImage-effect
    // cleanup (URL.revokeObjectURL) during testing-library's auto-unmount, which
    // runs AFTER this afterEach (LIFO) — deleting the method would crash that
    // cleanup with "URL.revokeObjectURL is not a function".
    ;(globalThis.URL as any).createObjectURL = () => "blob:noop"
    ;(globalThis.URL as any).revokeObjectURL = () => {}
  })

  // ---- newImage preview effect (lines 113-120) ----

  it("setNewImage(File) → creates object URL + cardImageUrl reflects preview (113-118)", async () => {
    const { result } = renderHook(() => useEventCardLogic(eventProps))

    const file = new File(["x"], "p.png", { type: "image/png" })
    act(() => {
      result.current.setNewImage(file)
    })

    await waitFor(() => expect(createObjectURL).toHaveBeenCalledWith(file))
    expect(result.current.previewUrl).toBe("blob:preview-url")
    expect(result.current.cardImageUrl).toBe("blob:preview-url")
  })

  it("normalizes every optional edit field and initial image state", () => {
    const { result } = renderHook(() => useEventCardLogic({ id: "defaults" }))

    expect(result.current.menuId).toBe("event-card-menu-defaults")
    expect(result.current.editData).toEqual({
      title: "",
      title_en: "",
      description: "",
      description_en: "",
      event_type: "",
      event_type_en: "",
      location: "",
      location_en: "",
      starts_at: "",
      ends_at: "",
      speaker: "",
      image_url: "",
    })
    expect(result.current.cardImageReady).toBe(true)
    expect(result.current.cardImageUrl).toBeUndefined()
    expect(result.current.snackbar).toBe("")
    expect(result.current.loading).toBe(false)
    expect(result.current.imageLoading).toBe(false)
    expect(result.current.menuAnchor).toBeNull()
    expect(result.current.editOpen).toBe(false)
    expect(result.current.confirmDeleteOpen).toBe(false)
  })

  it("retains all supplied edit fields and waits for an image before marking it ready", () => {
    const props = {
      id: "complete",
      title: "Title",
      title_en: "Title EN",
      description: "Description",
      description_en: "Description EN",
      event_type: "Lecture",
      event_type_en: "Lecture EN",
      location: "Room 1",
      location_en: "Room 1 EN",
      starts_at: "2026-12-01 10:00:00",
      ends_at: "2026-12-01 12:00:00",
      speaker: "Speaker",
      image_url: "cover.png",
    }
    const { result } = renderHook(() => useEventCardLogic(props))

    expect(result.current.editData).toEqual({
      title: "Title",
      title_en: "Title EN",
      description: "Description",
      description_en: "Description EN",
      event_type: "Lecture",
      event_type_en: "Lecture EN",
      location: "Room 1",
      location_en: "Room 1 EN",
      starts_at: "2026-12-01 10:00:00",
      ends_at: "2026-12-01 12:00:00",
      speaker: "Speaker",
      image_url: "cover.png",
    })
    expect(result.current.cardImageReady).toBe(false)
    expect(result.current.cardImageUrl).toBe("cover.png")
  })

  it("clearing newImage revokes the object URL (cleanup 117) + resets previewUrl (119)", async () => {
    const { result } = renderHook(() => useEventCardLogic(eventProps))

    const file = new File(["x"], "p.png", { type: "image/png" })
    act(() => {
      result.current.setNewImage(file)
    })
    await waitFor(() => expect(result.current.previewUrl).toBe("blob:preview-url"))

    act(() => {
      result.current.setNewImage(null)
    })

    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-url"))
    expect(result.current.previewUrl).toBeNull()
  })

  it("discards a cancelled image draft before reopening and saving", async () => {
    const { result } = renderHook(() =>
      useEventCardLogic({ ...eventProps, image_url: "existing.png" })
    )
    const file = new File(["draft"], "cancelled.png", { type: "image/png" })
    act(() => {
      result.current.setEditOpen(true)
      result.current.setNewImage(file)
    })
    expect(result.current.cardImageUrl).toBe("blob:preview-url")

    act(() => result.current.setEditOpen(false))

    expect(result.current.newImage).toBeNull()
    expect(result.current.previewUrl).toBeNull()
    expect(result.current.cardImageUrl).toBe("existing.png")
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview-url")
    act(() => result.current.setEditOpen(true))
    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPost).not.toHaveBeenCalled()
    expect(mockPatch.mock.calls.at(-1)).toStrictEqual(["/events/event-1", {}, { headers: {} }])
  })

  it("keeps the chosen image available to retry a failed save until cancelled", async () => {
    mockPatch.mockRejectedValueOnce(new Error("offline"))
    const { result } = renderHook(() => useEventCardLogic(eventProps))
    const file = new File(["draft"], "retry.png", { type: "image/png" })
    act(() => {
      result.current.setEditOpen(true)
      result.current.setNewImage(file)
    })
    await act(async () => {
      await result.current.handleEdit()
    })

    expect(result.current.editOpen).toBe(true)
    expect(result.current.newImage).toBe(file)
    expect(result.current.previewUrl).toBe("blob:preview-url")
    expect(revokeObjectURL).not.toHaveBeenCalled()
    act(() => result.current.setEditOpen(false))
    expect(revokeObjectURL).toHaveBeenCalledOnce()
  })

  it.each(["success", "failure"])(
    "blocks a reopened editor save until the older save settles with %s",
    async (outcome) => {
      let finishFirst!: () => void
      let failFirst!: (error: Error) => void
      let finishSecond!: () => void
      mockPatch
        .mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              finishFirst = () => resolve({ data: {} })
              failFirst = reject
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishSecond = () => resolve({ data: {} })
            })
        )
      const onChange = vi.fn()
      const { result } = renderHook(() => useEventCardLogic({ ...eventProps, onChange }))
      act(() => result.current.setEditOpen(true))
      let first!: Promise<void>
      act(() => {
        first = result.current.handleEdit()
      })
      act(() => result.current.setEditOpen(false))
      act(() => result.current.setEditOpen(true))
      const secondImage = new File(["second"], "second.png", { type: "image/png" })
      act(() => {
        result.current.setNewImage(secondImage)
        result.current.setEditData({ ...result.current.editData, title: "Second draft" })
      })
      let second!: Promise<void>
      await act(async () => {
        second = result.current.handleEdit()
      })
      expect(mockPatch).toHaveBeenCalledOnce()
      expect(mockPost).not.toHaveBeenCalled()
      expect(result.current.loading).toBe(true)

      await act(async () => {
        if (outcome === "success") finishFirst()
        else failFirst(new Error("late failure"))
        await first
      })

      expect(result.current.editOpen).toBe(true)
      expect(result.current.editData.title).toBe("Second draft")
      expect(result.current.newImage).toBe(secondImage)
      expect(result.current.loading).toBe(false)
      expect(result.current.snackbar).toBe("")
      expect(onChange).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0)

      await act(async () => {
        second = result.current.handleEdit()
      })
      expect(mockPatch).toHaveBeenCalledTimes(2)
      await act(async () => {
        finishSecond()
        await second
      })
      expect(result.current.editOpen).toBe(false)
      expect(result.current.newImage).toBeNull()
      expect(result.current.previewUrl).toBeNull()
      expect(result.current.loading).toBe(false)
    }
  )

  it("finishes an already-started upload without closing or clearing a newer draft", async () => {
    let finishUpload!: () => void
    mockPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishUpload = () => resolve({ data: { url: "first-upload.png" } })
        })
    )
    const onChange = vi.fn()
    const { result } = renderHook(() => useEventCardLogic({ ...eventProps, onChange }))
    act(() => {
      result.current.setEditOpen(true)
      result.current.setNewImage(new File(["first"], "first.png", { type: "image/png" }))
    })
    let first!: Promise<void>
    act(() => {
      first = result.current.handleEdit()
    })
    expect(result.current.imageLoading).toBe(true)
    act(() => result.current.setEditOpen(false))
    act(() => result.current.setEditOpen(true))
    const secondImage = new File(["second"], "second.png", { type: "image/png" })
    act(() => {
      result.current.setNewImage(secondImage)
      result.current.setEditData({ ...result.current.editData, title: "Second draft" })
    })

    await act(async () => {
      await result.current.handleEdit()
    })
    expect(mockPost).toHaveBeenCalledOnce()
    expect(mockPatch).not.toHaveBeenCalled()
    expect(result.current.loading).toBe(true)
    expect(result.current.imageLoading).toBe(true)

    await act(async () => {
      finishUpload()
      await first
    })

    expect(mockPatch).toHaveBeenCalledWith(
      "/events/event-1",
      { image_url: "first-upload.png" },
      { headers: {} }
    )
    expect(onChange).toHaveBeenCalledOnce()
    expect(result.current.editOpen).toBe(true)
    expect(result.current.editData.title).toBe("Second draft")
    expect(result.current.newImage).toBe(secondImage)
    expect(result.current.loading).toBe(false)
    expect(result.current.imageLoading).toBe(false)
    expect(result.current.snackbar).toBe("")

    await act(async () => {
      await result.current.handleEdit()
    })
    expect(mockPatch).toHaveBeenNthCalledWith(
      2,
      "/events/event-1",
      expect.objectContaining({ title: "Second draft", image_url: "uploaded.png" }),
      { headers: {} }
    )
    expect(mockPost).toHaveBeenCalledTimes(2)
    expect(result.current.editOpen).toBe(false)
  })

  it.each(["success", "failure"])("ignores save %s completion after unmount", async (outcome) => {
    let finish!: () => void
    let fail!: (error: Error) => void
    mockPatch.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = () => resolve({ data: {} })
          fail = reject
        })
    )
    const onChange = vi.fn()
    const { result, unmount } = renderHook(() => useEventCardLogic({ ...eventProps, onChange }), {
      wrapper: StrictMode,
    })
    act(() => result.current.setEditOpen(true))
    const save = result.current.handleEdit
    let pending!: Promise<void>
    act(() => {
      pending = save()
    })
    unmount()

    await act(async () => {
      await save() // A retained handler cannot start new work after unmount.
      if (outcome === "success") finish()
      else fail(new Error("late failure"))
      await pending
    })

    expect(mockPatch).toHaveBeenCalledOnce()
    expect(onChange).not.toHaveBeenCalled()
  })

  it.each(["success", "failure"])(
    "deduplicates same-session saves through %s and permits another attempt",
    async (outcome) => {
      let finish!: () => void
      let fail!: (error: Error) => void
      mockPatch.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () => resolve({ data: {} })
            fail = reject
          })
      )
      const onChange = vi.fn()
      const { result } = renderHook(() => useEventCardLogic({ ...eventProps, onChange }), {
        wrapper: StrictMode,
      })
      act(() => result.current.setEditOpen(true))
      const save = result.current.handleEdit
      let pending!: Promise<void>
      let duplicate!: Promise<void>
      act(() => {
        pending = save()
        duplicate = save()
      })
      await act(async () => {
        await duplicate
      })
      expect(mockPatch).toHaveBeenCalledOnce()
      expect(result.current.loading).toBe(true)
      expect(onChange).not.toHaveBeenCalled()

      await act(async () => {
        if (outcome === "success") finish()
        else fail(new Error("retryable failure"))
        await pending
      })
      expect(result.current.loading).toBe(false)
      await act(async () => {
        await result.current.handleEdit()
      })
      expect(mockPatch).toHaveBeenCalledTimes(2)
      expect(onChange).toHaveBeenCalledTimes(outcome === "success" ? 2 : 1)
    }
  )

  // ---- handleEdit (lines 123-150) ----

  it("finishes an upload that settles after unmount without touching unmounted state", async () => {
    let finishUpload!: () => void
    mockPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishUpload = () => resolve({ data: { url: "late-upload.png" } })
        })
    )
    const onChange = vi.fn()
    const { result, unmount } = renderHook(() => useEventCardLogic({ ...eventProps, onChange }))
    act(() => {
      result.current.setNewImage(new File(["img"], "late.png", { type: "image/png" }))
      result.current.setEditOpen(true)
    })
    let pending!: Promise<void>
    act(() => {
      pending = result.current.handleEdit()
    })
    unmount()

    await act(async () => {
      finishUpload()
      await pending
    })

    // The dispatched write chain completes; no unmounted consumer is refreshed.
    expect(mockPatch).toHaveBeenCalledWith(
      "/events/event-1",
      expect.objectContaining({ image_url: "late-upload.png" }),
      { headers: {} }
    )
    expect(onChange).not.toHaveBeenCalled()
  })

  it("handleEdit: with new image → uploads then patches with returned url (126-144)", async () => {
    const onChange = vi.fn()
    const { result } = renderHook(() => useEventCardLogic({ ...eventProps, onChange }))

    const file = new File(["img"], "new.png", { type: "image/png" })
    act(() => {
      result.current.setNewImage(file)
      result.current.setEditOpen(true)
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPost).toHaveBeenCalledWith("/events/upload_image", expect.any(FormData))
    const uploadBody = mockPost.mock.calls[0]?.[1] as FormData
    expect(uploadBody.get("file")).toBe(file)
    expect(uploadBody.get("event_id")).toBe(eventProps.id)
    expect(mockPatch).toHaveBeenCalledWith(
      "/events/event-1",
      expect.objectContaining({ image_url: "uploaded.png" }),
      { headers: {} }
    )
    expect(onChange).toHaveBeenCalled()
    await waitFor(() => expect(result.current.snackbar).toBe("events:card.messages.saveSuccess"))
    expect(result.current.editOpen).toBe(false)
    expect(result.current.loading).toBe(false)
  })

  it("handleEdit: no new image → no upload, and the stored image is not rewritten", async () => {
    const onChange = vi.fn()
    const { result } = renderHook(() =>
      useEventCardLogic({ ...eventProps, image_url: "existing.png", onChange })
    )

    act(() => {
      result.current.setEditOpen(true)
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPost).not.toHaveBeenCalled()
    expect(mockPatch.mock.calls.at(-1)).toStrictEqual(["/events/event-1", {}, { headers: {} }])
    expect(onChange).toHaveBeenCalled()
    await waitFor(() => expect(result.current.snackbar).toBe("events:card.messages.saveSuccess"))
  })

  it("serializes changed campus wall values into UTC before patching", async () => {
    const { result } = renderHook(() => useEventCardLogic(eventProps))
    act(() => {
      result.current.setEditData({
        ...result.current.editData,
        starts_at: "2026-12-02T10:00",
        ends_at: "2026-12-02T11:00",
      })
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPatch).toHaveBeenCalledWith(
      "/events/event-1",
      expect.objectContaining({
        starts_at: "2026-12-02T15:00:00.000Z",
        ends_at: "2026-12-02T16:00:00.000Z",
      }),
      { headers: {} }
    )
  })

  it("does not upload or patch a card edit with a nonexistent campus wall time", async () => {
    const props = {
      ...eventProps,
      starts_at: "2026-03-08T07:00:00.000Z",
      ends_at: "2026-03-08T08:00:00.000Z",
    }
    const { result } = renderHook(() => useEventCardLogic(props))
    act(() => {
      result.current.setNewImage(new File(["img"], "new.png", { type: "image/png" }))
      result.current.setEditData({
        ...result.current.editData,
        starts_at: "2026-03-08T02:30",
        ends_at: "2026-03-08T04:00",
      })
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPost).not.toHaveBeenCalled()
    expect(mockPatch).not.toHaveBeenCalled()
    expect(result.current.loading).toBe(false)
    expect(result.current.snackbar).toBe("events:form.errors.nonexistentCampusTime")
  })

  it("handleEdit: English card saves translated fields without overwriting Russian source fields", async () => {
    language.current = "en"
    const { result } = renderHook(() =>
      useEventCardLogic({
        ...eventProps,
        title: "Localized English display",
        title_en: "Stored English title",
        description: "Localized English description",
        description_en: "Stored English description",
        event_type: "English display type",
        event_type_en: "Stored English type",
        location: "English display location",
        location_en: "Stored English location",
      })
    )
    const translated = {
      title_en: "New English title",
      description_en: "New English description",
      event_type_en: "New English type",
      location_en: "New English location",
    }
    // The Russian source fields hold the localized display text and are not sent.
    act(() => {
      result.current.setEditData({ ...result.current.editData, ...translated })
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPatch.mock.calls.at(-1)?.[1]).toStrictEqual(translated)
  })

  it("sends nothing from a card form that was not touched", async () => {
    const { result } = renderHook(() => useEventCardLogic(eventProps))

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPatch.mock.calls.at(-1)?.[1]).toStrictEqual({})
  })

  it("sends only what was edited, not what changed elsewhere meanwhile", async () => {
    const { result, rerender } = renderHook((props) => useEventCardLogic(props), {
      initialProps: { ...eventProps, speaker: "Dr. Ivanova" },
    })

    act(() => {
      result.current.setEditData({ ...result.current.editData, title: "New title" })
    })
    rerender({ ...eventProps, speaker: "Dr. Petrova", starts_at: "2026-12-01T09:00:00Z" })
    act(() => {
      result.current.setEditData({ ...result.current.editData, location: "New room" })
    })

    expect(result.current.openedData.speaker).toBe("Dr. Ivanova")
    await act(async () => {
      await result.current.handleEdit()
    })
    expect(mockPatch.mock.calls.at(-1)?.[1]).toStrictEqual({
      title: "New title",
      location: "New room",
    })
  })

  it.each([
    ["starts_at", "2026-12-01T06:00", "2026-12-01T11:00:00.000Z", "2026-12-01T12:00:00Z"],
    ["ends_at", "2026-12-01T08:00", "2026-12-01T10:00:00Z", "2026-12-01T13:00:00.000Z"],
  ])("sends both instants when only %s was changed", async (field, value, startsAt, endsAt) => {
    const { result } = renderHook(() => useEventCardLogic(eventProps))

    act(() => {
      result.current.setEditData({ ...result.current.editData, [field]: value })
    })
    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPatch.mock.calls.at(-1)?.[1]).toStrictEqual({
      starts_at: startsAt,
      ends_at: endsAt,
    })
  })

  it("handleEdit: api failure → saveFailure snackbar + loading reset (145-149)", async () => {
    mockPatch.mockRejectedValue(new Error("save boom"))
    const { result } = renderHook(() => useEventCardLogic(eventProps))

    await act(async () => {
      await result.current.handleEdit()
    })

    await waitFor(() => expect(result.current.snackbar).toBe("events:card.messages.saveFailure"))
    expect(result.current.loading).toBe(false)
    // editOpen stays unchanged (default false) since the catch ran before setEditOpen(false)
    expect(result.current.editOpen).toBe(false)
  })

  it("resets image loading when the upload fails", async () => {
    mockPost.mockRejectedValue(new Error("upload boom"))
    const { result } = renderHook(() => useEventCardLogic({ ...eventProps, image_url: "old.png" }))
    act(() => result.current.setNewImage(new File(["img"], "new.png", { type: "image/png" })))

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(result.current.imageLoading).toBe(false)
    expect(result.current.loading).toBe(false)
    expect(mockPatch).not.toHaveBeenCalled()
    expect(result.current.snackbar).toBe("events:card.messages.saveFailure")
  })

  // ---- handleDelete (lines 152-164) ----

  it("handleDelete: success → deletes, closes confirm, onChange, deleteSuccess (154-158)", async () => {
    const onChange = vi.fn()
    const { result } = renderHook(() => useEventCardLogic({ ...eventProps, onChange }))

    act(() => {
      result.current.setConfirmDeleteOpen(true)
    })

    await act(async () => {
      await result.current.handleDelete()
    })

    expect(mockApiDelete).toHaveBeenCalledWith("/events/event-1")
    expect(onChange).toHaveBeenCalled()
    await waitFor(() => expect(result.current.snackbar).toBe("events:card.messages.deleteSuccess"))
    expect(result.current.confirmDeleteOpen).toBe(false)
    expect(result.current.loading).toBe(false)
  })

  it("handleDelete: failure → deleteFailure snackbar + loading reset (159-163)", async () => {
    mockApiDelete.mockRejectedValue(new Error("del boom"))
    const onChange = vi.fn()
    const { result } = renderHook(() => useEventCardLogic({ ...eventProps, onChange }))

    await act(async () => {
      await result.current.handleDelete()
    })

    await waitFor(() => expect(result.current.snackbar).toBe("events:card.messages.deleteFailure"))
    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.loading).toBe(false)
  })

  it("covers live, distant, ended, and invalid date status paths", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-12-01T11:00:00Z"))
      const live = renderHook(() =>
        useEventCardLogic({
          ...eventProps,
          starts_at: "2026-12-01T10:00:00Z",
          ends_at: "2026-12-01T12:00:00Z",
        })
      )
      expect(live.result.current.timeStatus).toEqual({ status: "live" })
      expect(live.result.current.eventEnded).toBe(false)
      live.unmount()

      vi.setSystemTime(new Date("2026-12-01T09:30:00Z"))
      const soon = renderHook(() =>
        useEventCardLogic({
          ...eventProps,
          starts_at: "2026-12-01T10:00:00Z",
          ends_at: "2026-12-01T12:00:00Z",
        })
      )
      expect(soon.result.current.timeStatus.status).toBe("soon")
      soon.unmount()

      const spaceDate = new Date("2026-12-01 10:00:00")
      vi.setSystemTime(new Date(spaceDate.getTime() - 30 * 60 * 1000))
      const spaceSeparated = renderHook(() =>
        useEventCardLogic({
          ...eventProps,
          starts_at: "2026-12-01 10:00:00",
          ends_at: "2026-12-01 12:00:00",
        })
      )
      expect(spaceSeparated.result.current.timeStatus.status).toBe("soon")
      spaceSeparated.unmount()

      vi.setSystemTime(new Date("2026-12-01T10:00:00Z"))
      const atStart = renderHook(() =>
        useEventCardLogic({
          ...eventProps,
          starts_at: "2026-12-01T10:00:00Z",
          ends_at: "2026-12-01T12:00:00Z",
        })
      )
      expect(atStart.result.current.timeStatus.status).toBe("none")
      expect(atStart.result.current.eventEnded).toBe(false)
      atStart.unmount()

      vi.setSystemTime(new Date("2026-12-01T12:00:00Z"))
      const atEnd = renderHook(() =>
        useEventCardLogic({
          ...eventProps,
          starts_at: "2026-12-01T10:00:00Z",
          ends_at: "2026-12-01T12:00:00Z",
        })
      )
      expect(atEnd.result.current.timeStatus.status).toBe("none")
      expect(atEnd.result.current.eventEnded).toBe(false)
      atEnd.unmount()

      vi.setSystemTime(new Date("2026-12-01T09:00:00Z"))
      const exactlyOneDay = renderHook(() =>
        useEventCardLogic({
          ...eventProps,
          starts_at: "2026-12-02T09:00:00Z",
          ends_at: "2026-12-02T10:00:00Z",
        })
      )
      expect(exactlyOneDay.result.current.timeStatus.status).toBe("none")
      exactlyOneDay.unmount()

      vi.setSystemTime(new Date("2026-12-02T00:00:00Z"))
      const ended = renderHook(() =>
        useEventCardLogic({
          ...eventProps,
          starts_at: "2026-12-01T10:00:00Z",
          ends_at: "2026-12-01T12:00:00Z",
        })
      )
      expect(ended.result.current.timeStatus).toEqual({ status: "none" })
      expect(ended.result.current.eventEnded).toBe(true)
      ended.unmount()

      const invalid = renderHook(() => useEventCardLogic({ id: "invalid-dates" }))
      expect(invalid.result.current.timeStatus).toEqual({ status: "none" })
      expect(invalid.result.current.eventEnded).toBe(false)
      expect(invalid.result.current.cardImageUrl).toBeUndefined()
      invalid.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("ignores clicks on interactive descendants and while editing", () => {
    const { result } = renderHook(() => useEventCardLogic(eventProps))
    const buttonTarget = {
      closest: (selector: string) => (selector === "button" ? {} : null),
    }
    const menuTarget = {
      closest: (selector: string) => (selector === '[role="menu"]' ? {} : null),
    }
    const anchorTarget = {
      closest: (selector: string) => (selector === "a" ? {} : null),
    }
    const plainTarget = { closest: () => null }

    act(() => {
      result.current.onCardClick({ target: buttonTarget } as unknown as React.MouseEvent)
      result.current.onCardClick({ target: menuTarget } as unknown as React.MouseEvent)
      result.current.onCardClick({ target: anchorTarget } as unknown as React.MouseEvent)
    })
    expect(mockNavigate).not.toHaveBeenCalled()

    act(() => {
      result.current.setEditOpen(true)
    })
    act(() => {
      result.current.onCardClick({ target: plainTarget } as unknown as React.MouseEvent)
    })
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("rejects nullable date drafts with a start-field message", async () => {
    const { result } = renderHook(() => useEventCardLogic(eventProps))
    act(() => {
      result.current.setEditData({
        ...result.current.editData,
        starts_at: null,
        ends_at: null,
      })
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPatch).not.toHaveBeenCalled()
    expect(result.current.snackbar).toBe("events:form.errors.startRequired")
  })

  it("reports a missing end date when the start value remains valid", async () => {
    const { result } = renderHook(() => useEventCardLogic(eventProps))
    act(() => {
      result.current.setEditData({
        ...result.current.editData,
        starts_at: "2026-12-01T10:00",
        ends_at: null,
      })
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPatch).not.toHaveBeenCalled()
    expect(result.current.snackbar).toBe("events:form.errors.endRequired")
  })

  it("falls back to English when i18n language is empty while reloading a conflict", async () => {
    language.current = ""
    mockPatch.mockRejectedValueOnce(editConflictError())
    mockGet.mockResolvedValueOnce({ data: { ...eventProps, version: "v2" } })
    const { result } = renderHook(() => useEventCardLogic({ ...eventProps, version: "v1" }))

    await act(async () => {
      await result.current.handleEdit()
    })
    act(() => {
      result.current.editConflict.onShow()
    })

    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith("/events/event-1", { params: { lang: "en" } })
    )
  })

  it("fails closed with a generic message if date resolution returns no field error", async () => {
    const { result } = renderHook(() => useEventCardLogic(eventProps))
    vi.mocked(eventDateTime.resolveCampusEventDateRange).mockReturnValueOnce({
      startsAt: null,
      endsAt: null,
      startError: null,
      endError: null,
      valid: false,
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mockPatch).not.toHaveBeenCalled()
    expect(result.current.snackbar).toBe("events:form.errors.invalidDateTime")
  })
})

describe("useEventCardLogic registration seed", () => {
  it("seeds an unregistered state when the API sends a null registration flag", () => {
    const { result } = renderHook(() =>
      useEventCardLogic({ id: "event-null", is_registered: null })
    )
    expect(result.current.registration.isRegistered).toBe(false)
  })

  it("ignores late handleDelete completion after unmount", async () => {
    const onChange = vi.fn()
    let resolveDelete!: () => void
    mockApiDelete.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveDelete = resolve
      })
    )
    const { result, unmount } = renderHook(() =>
      useEventCardLogic({ id: "event-unmount-delete", onChange })
    )

    let pending!: Promise<void>
    act(() => {
      pending = result.current.handleDelete()
    })
    unmount()
    await act(async () => {
      resolveDelete()
      await pending
    })

    expect(onChange).not.toHaveBeenCalled()
  })

  it("ignores late handleDelete failure after unmount", async () => {
    let rejectDelete!: (error: Error) => void
    mockApiDelete.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        rejectDelete = reject
      })
    )
    const { result, unmount } = renderHook(() =>
      useEventCardLogic({ id: "event-unmount-delete-err" })
    )

    let pending!: Promise<void>
    act(() => {
      pending = result.current.handleDelete()
    })
    unmount()
    await act(async () => {
      rejectDelete(new Error("boom"))
      await pending
    })

    expect(result.current.snackbar).toBe("")
    expect(result.current.loading).toBe(true)
  })

  it("ignores handleDelete when already unmounted", async () => {
    const { result, unmount } = renderHook(() => useEventCardLogic({ id: "event-pre-unmount" }))
    unmount()
    await act(async () => {
      await result.current.handleDelete()
    })
    expect(mockApiDelete).not.toHaveBeenCalled()
  })
})
