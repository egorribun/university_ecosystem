import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { useState, type ComponentProps } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const { language } = vi.hoisted(() => ({ language: { current: "en" } }))
const { campusTimezone } = vi.hoisted(() => ({
  campusTimezone: { current: "America/New_York" as string | null },
}))
const { useTranslationMock, translationMock } = vi.hoisted(() => {
  const translationMock = vi.fn((key: string) => key)
  return {
    useTranslationMock: vi.fn(() => ({
      t: translationMock,
      i18n: {
        get language() {
          return language.current
        },
      },
    })),
    translationMock,
  }
})

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => campusTimezone.current,
}))
vi.mock("@/components/media/SmartImage", () => ({
  default: ({ srcRaw, alt }: { srcRaw: string; alt: string }) => <img src={srcRaw} alt={alt} />,
}))

import { EventEditDialog } from "@/components/events/EventEditDialog"
import { deferred } from "@/tests/helpers/testHarness"
import type { EventEditDraft } from "@/types/Event"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const baseDraft: EventEditDraft = {
  id: "evt-1",
  title: "Мастер-класс",
  title_en: "Workshop",
  description: "Описание",
  description_en: "Description",
  event_type: "Семинар",
  event_type_en: "Seminar",
  location: "ГУК-305",
  location_en: "Main Building",
  starts_at: "2026-06-15T14:00:00.000Z",
  ends_at: "2026-06-15T16:00:00.000Z",
  speaker: "Dr. Ivanova",
  image_url: "https://cdn.example/event.png",
}

const makeProps = (overrides: Partial<ComponentProps<typeof EventEditDialog>> = {}) => {
  const { draft: draftOverride, openedDraft: openedDraftOverride, ...rest } = overrides
  const currentDraft = draftOverride ?? baseDraft
  return {
    open: true,
    onClose: vi.fn(),
    setDraft: vi.fn(),
    onSave: vi.fn(),
    loading: false,
    imageLoading: false,
    newImage: null,
    setNewImage: vi.fn(),
    previewUrl: null,
    ...rest,
    draft: currentDraft,
    openedDraft: openedDraftOverride ?? currentDraft,
  }
}

const makeDeferredFile = (name: string) => {
  const buffer = deferred<ArrayBuffer>()
  const file = new File([PNG_BYTES], name, { type: "image/png" })
  vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => buffer.promise } as Blob)
  return { file, resolveBuffer: (value: ArrayBuffer) => buffer.resolve(value) }
}

const saveButton = () => screen.getByRole("button", { name: "common:buttons.save" })
const formOfSave = () => {
  const form = saveButton().closest("form")
  if (!form) throw new Error("Expected Save button inside form")
  return form
}

describe("EventEditDialog contracts", () => {
  beforeEach(() => {
    language.current = "en"
    campusTimezone.current = "America/New_York"
    vi.clearAllMocks()
    translationMock.mockImplementation((key: string) => key)
  })

  it("resets pending image check, queued save file, and submit lock on close", async () => {
    const onSave = vi.fn()
    function DelayedImageWrapper({
      open,
      newImage,
      setNewImage,
    }: {
      open: boolean
      newImage: File | null
      setNewImage: (file: File | null) => void
    }) {
      const [currentDraft, setCurrentDraft] = useState(baseDraft)
      return (
        <EventEditDialog
          {...makeProps({ open, onSave, newImage, setNewImage })}
          draft={currentDraft}
          openedDraft={baseDraft}
          setDraft={setCurrentDraft}
        />
      )
    }

    const setDeferredImage = vi.fn()
    const view = render(<DelayedImageWrapper open newImage={null} setNewImage={setDeferredImage} />)
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!input) throw new Error("Expected file input")

    const pending = makeDeferredFile("pending.png")
    fireEvent.change(input, { target: { files: [pending.file] } })
    fireEvent.submit(formOfSave())
    expect(onSave).not.toHaveBeenCalled()

    await act(async () => {
      pending.resolveBuffer(PNG_BYTES.buffer.slice(0))
    })
    await waitFor(() => expect(setDeferredImage).toHaveBeenCalledWith(pending.file))

    view.rerender(<DelayedImageWrapper open={false} newImage={null} setNewImage={vi.fn()} />)
    view.rerender(<DelayedImageWrapper open newImage={pending.file} setNewImage={vi.fn()} />)
    expect(onSave).not.toHaveBeenCalled()

    const stuck = makeDeferredFile("stuck.png")
    const reopenedInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!reopenedInput) throw new Error("Expected file input")
    fireEvent.change(reopenedInput, { target: { files: [stuck.file] } })
    fireEvent.submit(formOfSave())
    expect(onSave).not.toHaveBeenCalled()

    view.rerender(<DelayedImageWrapper open={false} newImage={null} setNewImage={vi.fn()} />)
    view.rerender(<DelayedImageWrapper open newImage={null} setNewImage={vi.fn()} />)

    fireEvent.submit(formOfSave())
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith(expect.any(AbortSignal))
  })

  it("blocks programmatic submit while a conflict refuses saving and hides none notice", () => {
    const onSave = vi.fn()
    const view = render(
      <EventEditDialog
        {...makeProps({
          onSave,
          conflict: {
            state: { status: "none" },
            onShow: vi.fn(),
            onUseLatest: vi.fn(),
            onSaveAnyway: vi.fn(),
          },
        })}
      />
    )
    expect(screen.queryByRole("region", { name: "editConflict.title" })).not.toBeInTheDocument()

    view.rerender(
      <EventEditDialog
        {...makeProps({
          onSave,
          conflict: {
            state: { status: "refused", refused: "v1" },
            onShow: vi.fn(),
            onUseLatest: vi.fn(),
            onSaveAnyway: vi.fn(),
          },
        })}
      />
    )
    expect(screen.getByRole("region", { name: "editConflict.title" })).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()

    fireEvent.submit(formOfSave())
    expect(onSave).not.toHaveBeenCalled()
  })

  it("aborts the active save signal when closing while not busy", () => {
    let capturedSignal: AbortSignal | undefined
    const onSave = vi.fn((signal: AbortSignal) => {
      capturedSignal = signal
    })
    const onClose = vi.fn()
    render(<EventEditDialog {...makeProps({ onSave, onClose })} />)

    fireEvent.submit(formOfSave())
    expect(capturedSignal?.aborted).toBe(false)

    fireEvent.click(screen.getByRole("button", { name: "common:buttons.cancel" }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(capturedSignal?.aborted).toBe(true)
  })

  it("describes changed, formatted dates, empty, and image fields in English conflict view", () => {
    render(
      <EventEditDialog
        {...makeProps({
          openedDraft: {
            ...baseDraft,
            starts_at: "2026-06-15T10:00",
            ends_at: "2026-06-15T16:00:00.000Z",
          },
          conflict: {
            state: {
              status: "shown",
              latest: {
                ...baseDraft,
                title_en: "Workshop",
                event_type_en: "Conference",
                description_en: "Updated description",
                location_en: "Hall B",
                starts_at: "2026-06-15T14:00:00.000Z",
                ends_at: "2026-06-15T17:30:00.000Z",
                speaker: undefined,
                image_url: "https://cdn.example/new.png",
                version: "v2",
              },
            },
            onShow: vi.fn(),
            onUseLatest: vi.fn(),
            onSaveAnyway: vi.fn(),
          },
        })}
      />
    )

    const notice = screen.getByRole("region", { name: "editConflict.title" })
    const termFor = (label: string) => within(notice).getByText(label).closest("dt")

    expect(termFor("events:form.title_en")).not.toHaveTextContent("editConflict.changedMark")
    expect(termFor("events:form.start")).not.toHaveTextContent("editConflict.changedMark")
    expect(within(notice).getByText("2026-06-15 10:00")).toBeInTheDocument()

    expect(termFor("events:form.type_en")).toHaveTextContent("editConflict.changedMark")
    expect(within(notice).getByText("Conference")).toBeInTheDocument()
    expect(termFor("events:form.description_en")).toHaveTextContent("editConflict.changedMark")
    expect(within(notice).getByText("Updated description")).toBeInTheDocument()
    expect(termFor("events:form.location_en")).toHaveTextContent("editConflict.changedMark")
    expect(within(notice).getByText("Hall B")).toBeInTheDocument()
    expect(termFor("events:form.end")).toHaveTextContent("editConflict.changedMark")
    expect(within(notice).getByText("2026-06-15 13:30")).toBeInTheDocument()
    expect(termFor("events:form.speaker")).toHaveTextContent("editConflict.changedMark")
    expect(within(notice).getByText("editConflict.empty")).toBeInTheDocument()
    expect(within(notice).queryByText("undefined")).not.toBeInTheDocument()

    const preview = within(notice).getByAltText("editConflict.imageAlt")
    expect(preview).toHaveAttribute("src", "https://cdn.example/new.png")
    expect(termFor("events:form.image")).toHaveTextContent("editConflict.changedMark")
  })
})
