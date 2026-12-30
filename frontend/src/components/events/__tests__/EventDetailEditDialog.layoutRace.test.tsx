import { useLayoutEffect } from "react"
import { act, render } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  uploadEventImage: vi.fn(),
  logError: vi.fn(),
  lastEditProps: null as null | {
    onSave: (signal: AbortSignal) => void
    setNewImage: (file: File | null) => void
  },
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "America/New_York",
}))
vi.mock("@/api/events", () => ({ uploadEventImage: mocks.uploadEventImage }))
vi.mock("@/api/client", () => ({
  default: { get: mocks.get, patch: mocks.patch },
  resetEtagCache: vi.fn(),
  registerSigningKeyAccessor: vi.fn(),
}))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))
vi.mock("@/components/events/EventEditDialog", () => ({
  EventEditDialog: (props: {
    onSave: (signal: AbortSignal) => void
    setNewImage: (file: File | null) => void
  }) => {
    mocks.lastEditProps = props
    return null
  },
}))

import { EventDetailEditDialog } from "@/components/events/EventDetailEditDialog"
import type { Event } from "@/types/Event"

const baseEvent: Event = {
  id: "evt-1",
  title: "Workshop",
  title_en: "Workshop",
  description: "Description",
  description_en: "Description",
  location: "Room 1",
  location_en: "Room 1",
  event_type: "workshop",
  event_type_en: "Workshop",
  starts_at: "2026-06-15T14:00:00.000Z",
  ends_at: "2026-06-15T16:00:00.000Z",
  created_by: "u1",
  created_at: "2026-05-01T10:00:00.000Z",
  is_active: true,
  speaker: "Dr. Example",
  image_url: "https://cdn.example/existing.png",
  image_url_optimized: null,
  version: "v1",
}

function renderHarness() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const props = {
    open: true,
    onClose: vi.fn(),
    event: baseEvent,
    onSuccess: vi.fn(),
    onError: vi.fn(),
  }
  const view = render(
    <QueryClientProvider client={client}>
      <EventDetailEditDialog {...props} />
    </QueryClientProvider>
  )
  return { ...view, client, props }
}

describe("EventDetailEditDialog upload settlement across closing commit", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.lastEditProps = null
    mocks.patch.mockResolvedValue({ data: {} })
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:layout-race")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("resets savingRef during layout commit and ignores a stale upload resolution with an unaborted signal", async () => {
    let resolveFirstUpload!: (url: string) => void
    mocks.uploadEventImage.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveFirstUpload = resolve
        })
    )
    mocks.patch.mockImplementationOnce(() => new Promise(() => undefined))

    function LayoutSaveTrigger({ active, signal }: { active: boolean; signal: AbortSignal }) {
      useLayoutEffect(() => {
        if (active) mocks.lastEditProps?.onSave(signal)
      }, [active, signal])
      return null
    }

    const { rerender, client, props } = renderHarness()
    const firstController = new AbortController()
    const secondController = new AbortController()

    act(() => {
      mocks.lastEditProps?.setNewImage(new File(["png"], "cover.png", { type: "image/png" }))
    })
    act(() => {
      mocks.lastEditProps?.onSave(firstController.signal)
    })
    expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)

    act(() => {
      rerender(
        <QueryClientProvider client={client}>
          <EventDetailEditDialog {...props} open={false} />
        </QueryClientProvider>
      )
    })
    act(() => {
      rerender(
        <QueryClientProvider client={client}>
          <EventDetailEditDialog {...props} open />
          <LayoutSaveTrigger active signal={secondController.signal} />
        </QueryClientProvider>
      )
    })
    expect(mocks.patch).toHaveBeenCalledTimes(1)
    expect(firstController.signal.aborted).toBe(false)

    await act(async () => {
      resolveFirstUpload("https://cdn.example/stale.png")
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(mocks.patch).toHaveBeenCalledTimes(1)
    expect(props.onSuccess).not.toHaveBeenCalled()
  })

  it("suppresses an upload rejection arriving with an unaborted signal after close", async () => {
    let rejectUpload!: (reason?: unknown) => void
    mocks.uploadEventImage.mockImplementationOnce(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectUpload = reject
        })
    )
    const { rerender, client, props } = renderHarness()
    const controller = new AbortController()

    act(() => {
      mocks.lastEditProps?.setNewImage(new File(["png"], "cover.png", { type: "image/png" }))
    })
    act(() => {
      mocks.lastEditProps?.onSave(controller.signal)
    })
    expect(mocks.uploadEventImage).toHaveBeenCalledTimes(1)

    act(() => {
      rerender(
        <QueryClientProvider client={client}>
          <EventDetailEditDialog {...props} open={false} />
        </QueryClientProvider>
      )
    })
    expect(controller.signal.aborted).toBe(false)

    await act(async () => {
      rejectUpload(new Error("late upload failure"))
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    })

    expect(mocks.logError).not.toHaveBeenCalled()
    expect(props.onError).not.toHaveBeenCalled()
  })
})
