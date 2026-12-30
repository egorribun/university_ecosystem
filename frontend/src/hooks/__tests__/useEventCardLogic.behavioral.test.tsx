// Behavioral tests for useEventCardLogic i18n namespaces, mutations, and card state.
import { Activity, useLayoutEffect, useRef, type PropsWithChildren } from "react"
import { createInstance } from "i18next"
import { I18nextProvider } from "react-i18next"
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { fallbackLng, namespaces, resources, supportedLngs } from "@/i18n/config"
import { defaultNS } from "@/i18n/metadata"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import type { User } from "@/types/User"

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
  get: vi.fn(),
  user: null as User | null,
}))

const adminUser: User = {
  id: "admin-1",
  email: "admin@campus.example",
  is_active: true,
  role: "admin",
}

const secondAdminUser: User = {
  id: "admin-2",
  email: "admin2@campus.example",
  is_active: true,
  role: "admin",
}

const studentUser: User = {
  id: "student-1",
  email: "student@campus.example",
  is_active: true,
  role: "student",
}

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: mocks.user }),
}))

vi.mock("@/hooks/useEventRegistration", () => ({
  useEventRegistration: () => ({
    isRegistered: false,
    participantCount: 0,
    isLoading: false,
    register: vi.fn(),
    unregister: vi.fn(),
    sync: vi.fn(),
  }),
}))

vi.mock("@/api/client", () => ({
  default: {
    post: (...args: unknown[]) => mocks.post(...args),
    patch: (...args: unknown[]) => mocks.patch(...args),
    delete: (...args: unknown[]) => mocks.delete(...args),
    get: (...args: unknown[]) => mocks.get(...args),
  },
}))

import { useEventCardLogic } from "../useEventCardLogic"
import { deferred } from "@/tests/helpers/testHarness"
import { editConflictError } from "@/tests/helpers/editConflictError"

type LogicProps = Parameters<typeof useEventCardLogic>[0]
type LogicReturn = ReturnType<typeof useEventCardLogic>

const baseProps: LogicProps = {
  id: "event-1",
  title: "Campus Talk",
  starts_at: "2026-12-01T10:00:00.000Z",
  ends_at: "2026-12-01T12:00:00.000Z",
}

function CampusWrapper({ children }: PropsWithChildren) {
  return <CampusTimezoneProvider timeZone="America/New_York">{children}</CampusTimezoneProvider>
}

function LogicActivityProbe({
  props,
  onCapture,
}: {
  props: LogicProps
  onCapture: (logic: LogicReturn) => void
}) {
  const logic = useEventCardLogic(props)
  useLayoutEffect(() => {
    onCapture(logic)
  })
  return (
    <div>
      <output aria-label="loading">{String(logic.loading)}</output>
      <output aria-label="image-loading">{String(logic.imageLoading)}</output>
      <output aria-label="edit-open">{String(logic.editOpen)}</output>
      <output aria-label="snackbar">{logic.snackbar}</output>
    </div>
  )
}

function renderActivityProbe(mode: "visible" | "hidden", onCapture: (logic: LogicReturn) => void) {
  return (
    <CampusWrapper>
      <Activity mode={mode}>
        <LogicActivityProbe props={baseProps} onCapture={onCapture} />
      </Activity>
    </CampusWrapper>
  )
}

function PreMountInvokeProbe({ props, action }: { props: LogicProps; action: "delete" | "edit" }) {
  const logic = useEventCardLogic(props)
  const invokedRef = useRef(false)
  useLayoutEffect(() => {
    if (invokedRef.current) return
    invokedRef.current = true
    if (action === "delete") {
      void logic.handleDelete()
    } else {
      void logic.handleEdit()
    }
  }, [action, logic])
  return null
}

describe("useEventCardLogic behavioral contracts", () => {
  beforeEach(() => {
    mocks.user = adminUser
    mocks.post.mockReset().mockResolvedValue({ data: { url: "/media/uploaded.png" } })
    mocks.patch.mockReset().mockResolvedValue({ data: {} })
    mocks.delete.mockReset().mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    cleanup()
    localStorage.removeItem("ecosystem.session.generation.v1")
    acceptBrowserSessionGeneration()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("loads both events and common translation namespaces", () => {
    const fallbackI18n = createInstance()
    void fallbackI18n.init({
      defaultNS,
      fallbackLng,
      supportedLngs,
      ns: namespaces,
      resources,
      lng: "en",
      initAsync: false,
      react: { useSuspense: false, nsMode: "fallback" },
    })

    const { result } = renderHook(() => useEventCardLogic(baseProps), {
      wrapper: ({ children }: PropsWithChildren) => (
        <I18nextProvider i18n={fallbackI18n}>
          <CampusWrapper>{children}</CampusWrapper>
        </I18nextProvider>
      ),
    })

    expect(result.current.t("pageTitle")).toBe("Events")
    expect(result.current.t("buttons.save")).toBe("Save")
  })

  it("parses RFC dates containing both spaces and T without corrupting them", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-01T11:00:00Z"))

    const { result } = renderHook(
      () =>
        useEventCardLogic({
          ...baseProps,
          starts_at: "Tue, 01 Dec 2026 10:00:00 GMT",
          ends_at: "Tue, 01 Dec 2026 12:00:00 GMT",
        }),
      { wrapper: CampusWrapper }
    )

    expect(result.current.timeStatus).toEqual({ status: "live" })
    expect(result.current.eventEnded).toBe(false)
  })

  it("normalizes space-separated ISO timestamps lacking T before parsing", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-01T09:00:00Z"))

    const { result } = renderHook(
      () =>
        useEventCardLogic({
          ...baseProps,
          starts_at: "0026-12-01 10:00:00Z",
          ends_at: "0026-12-01 12:00:00Z",
        }),
      { wrapper: CampusWrapper }
    )

    expect(result.current.eventEnded).toBe(true)
  })

  it("updates menuId when event id changes", () => {
    const { result, rerender } = renderHook((props: LogicProps) => useEventCardLogic(props), {
      initialProps: baseProps,
      wrapper: CampusWrapper,
    })

    expect(result.current.menuId).toBe("event-card-menu-event-1")

    rerender({ ...baseProps, id: "event-2" })

    expect(result.current.menuId).toBe("event-card-menu-event-2")
  })

  it("ignores delete and edit invocations before mount effects have committed", () => {
    render(
      <CampusWrapper>
        <PreMountInvokeProbe props={baseProps} action="delete" />
        <PreMountInvokeProbe props={baseProps} action="edit" />
      </CampusWrapper>
    )

    expect(mocks.delete).not.toHaveBeenCalled()
    expect(mocks.patch).not.toHaveBeenCalled()
  })

  it("preserves untouched ambiguous DST fold instants using the original event timestamps", async () => {
    // 2026-11-01T01:30 occurs twice in America/New_York (EDT UTC-4 and EST UTC-5).
    const foldStartIso = "2026-11-01T05:30:00.000Z"
    const foldEndIso = "2026-11-01T08:00:00.000Z"

    const { result } = renderHook(
      () =>
        useEventCardLogic({
          ...baseProps,
          starts_at: foldStartIso,
          ends_at: foldEndIso,
        }),
      { wrapper: CampusWrapper }
    )

    act(() => {
      result.current.setEditOpen(true)
      result.current.setEditData({
        ...result.current.editData,
        title_en: "Renamed Fold Event",
        starts_at: "2026-11-01T01:30",
        ends_at: "2026-11-01T03:30",
      })
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mocks.patch).toHaveBeenCalledOnce()
    expect(mocks.patch).toHaveBeenCalledWith(
      "/events/event-1",
      expect.objectContaining({
        title_en: "Renamed Fold Event",
        starts_at: foldStartIso,
        ends_at: "2026-11-01T08:30:00.000Z",
      }),
      { headers: {} }
    )
    expect(result.current.snackbar).toBe("Changes saved")
  })

  it("blocks saving when both timestamps parse cleanly but end is not after start", async () => {
    const { result } = renderHook(() => useEventCardLogic(baseProps), { wrapper: CampusWrapper })

    act(() => {
      result.current.setEditData({
        ...result.current.editData,
        starts_at: "2026-12-01T14:00",
        ends_at: "2026-12-01T13:00",
      })
    })

    await act(async () => {
      await result.current.handleEdit()
    })

    expect(mocks.patch).not.toHaveBeenCalled()
    expect(result.current.snackbar).toBe("End time must be after the start time")
  })

  it("clears imageLoading as soon as the upload finishes while the patch request is still in flight", async () => {
    const upload = deferred<{ data: { url: string } }>()
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.post.mockReturnValueOnce(upload.promise)
    mocks.patch.mockReturnValueOnce(patch.promise)

    const { result } = renderHook(() => useEventCardLogic(baseProps), { wrapper: CampusWrapper })
    const file = new File(["img"], "cover.png", { type: "image/png" })

    act(() => {
      result.current.setEditOpen(true)
      result.current.setNewImage(file)
    })

    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleEdit()
    })
    expect(result.current.imageLoading).toBe(true)
    expect(result.current.loading).toBe(true)

    await act(async () => {
      upload.resolve({ data: { url: "/media/cover.png" } })
      await upload.promise
    })

    expect(mocks.patch).toHaveBeenCalledOnce()
    expect(result.current.imageLoading).toBe(false)
    expect(result.current.loading).toBe(true)

    await act(async () => {
      patch.resolve({ data: {} })
      await savePromise
    })

    expect(result.current.loading).toBe(false)
    expect(result.current.imageLoading).toBe(false)
  })

  it("advances the edit session monotonically across hidden Activity cleanup and reopening (session started after open)", async () => {
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.patch.mockReturnValueOnce(patch.promise)

    let latest!: LogicReturn
    const { rerender } = render(
      <CampusWrapper>
        <Activity mode="visible">
          <LogicActivityProbe props={baseProps} onCapture={(logic) => (latest = logic)} />
        </Activity>
      </CampusWrapper>
    )

    act(() => {
      latest.setEditOpen(true)
    })
    let savePromise!: Promise<void>
    act(() => {
      savePromise = latest.handleEdit()
    })

    rerender(
      <CampusWrapper>
        <Activity mode="hidden">
          <LogicActivityProbe props={baseProps} onCapture={(logic) => (latest = logic)} />
        </Activity>
      </CampusWrapper>
    )

    rerender(
      <CampusWrapper>
        <Activity mode="visible">
          <LogicActivityProbe props={baseProps} onCapture={(logic) => (latest = logic)} />
        </Activity>
      </CampusWrapper>
    )

    act(() => {
      latest.setEditOpen(true)
    })

    await act(async () => {
      patch.resolve({ data: {} })
      await savePromise
    })

    expect(screen.getByLabelText("edit-open")).toHaveTextContent("true")
    expect(screen.getByLabelText("snackbar")).toHaveTextContent("")
  })

  it("advances the edit session monotonically across hidden Activity cleanup and reopening (session started before open)", async () => {
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.patch.mockReturnValueOnce(patch.promise)

    let latest!: LogicReturn
    const { rerender } = render(
      <CampusWrapper>
        <Activity mode="visible">
          <LogicActivityProbe props={baseProps} onCapture={(logic) => (latest = logic)} />
        </Activity>
      </CampusWrapper>
    )

    let savePromise!: Promise<void>
    act(() => {
      savePromise = latest.handleEdit()
    })

    rerender(
      <CampusWrapper>
        <Activity mode="hidden">
          <LogicActivityProbe props={baseProps} onCapture={(logic) => (latest = logic)} />
        </Activity>
      </CampusWrapper>
    )

    rerender(
      <CampusWrapper>
        <Activity mode="visible">
          <LogicActivityProbe props={baseProps} onCapture={(logic) => (latest = logic)} />
        </Activity>
      </CampusWrapper>
    )

    act(() => {
      latest.setEditOpen(true)
    })

    await act(async () => {
      patch.resolve({ data: {} })
      await savePromise
    })

    expect(screen.getByLabelText("edit-open")).toHaveTextContent("true")
    expect(screen.getByLabelText("snackbar")).toHaveTextContent("")
  })

  it("clears the busy flag when a delete settles while the card is hidden", async () => {
    const pending = deferred<{ data: Record<string, never> }>()
    mocks.delete.mockReturnValueOnce(pending.promise)
    let latest!: LogicReturn
    const capture = (logic: LogicReturn) => (latest = logic)
    const { rerender } = render(renderActivityProbe("visible", capture))

    let deletePromise!: Promise<void>
    act(() => {
      deletePromise = latest.handleDelete()
    })
    expect(screen.getByLabelText("loading")).toHaveTextContent("true")

    rerender(renderActivityProbe("hidden", capture))
    await act(async () => {
      pending.resolve({ data: {} })
      await deletePromise
    })
    rerender(renderActivityProbe("visible", capture))

    expect(screen.getByLabelText("loading")).toHaveTextContent("false")
  })

  it("reports a delete failure that settles while the card is hidden once it is shown again", async () => {
    const pending = deferred<{ data: Record<string, never> }>()
    mocks.delete.mockReturnValueOnce(pending.promise)
    let latest!: LogicReturn
    const capture = (logic: LogicReturn) => (latest = logic)
    const { rerender } = render(renderActivityProbe("visible", capture))

    let deletePromise!: Promise<void>
    act(() => {
      deletePromise = latest.handleDelete()
    })

    rerender(renderActivityProbe("hidden", capture))
    await act(async () => {
      pending.reject(new Error("offline"))
      await deletePromise
    })
    rerender(renderActivityProbe("visible", capture))

    expect(screen.getByLabelText("snackbar")).toHaveTextContent("Couldn't delete the event")
    expect(screen.getByLabelText("loading")).toHaveTextContent("false")
  })

  it("clears the busy flags when a save settles while the card is hidden", async () => {
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    let latest!: LogicReturn
    const capture = (logic: LogicReturn) => (latest = logic)
    const { rerender } = render(renderActivityProbe("visible", capture))

    let savePromise!: Promise<void>
    act(() => {
      savePromise = latest.handleEdit()
    })
    expect(screen.getByLabelText("loading")).toHaveTextContent("true")

    rerender(renderActivityProbe("hidden", capture))
    await act(async () => {
      patch.resolve({ data: {} })
      await savePromise
    })
    rerender(renderActivityProbe("visible", capture))

    expect(screen.getByLabelText("loading")).toHaveTextContent("false")
    expect(screen.getByLabelText("image-loading")).toHaveTextContent("false")
  })

  it("stops the image-upload indicator when the upload finishes while the card is hidden", async () => {
    const upload = deferred<{ data: { url: string } }>()
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.post.mockReturnValueOnce(upload.promise)
    mocks.patch.mockReturnValueOnce(patch.promise)
    let latest!: LogicReturn
    const capture = (logic: LogicReturn) => (latest = logic)
    const { rerender } = render(renderActivityProbe("visible", capture))

    act(() => {
      latest.setNewImage(new File(["img"], "cover.png", { type: "image/png" }))
    })
    let savePromise!: Promise<void>
    act(() => {
      savePromise = latest.handleEdit()
    })
    expect(screen.getByLabelText("image-loading")).toHaveTextContent("true")

    rerender(renderActivityProbe("hidden", capture))
    await act(async () => {
      upload.resolve({ data: { url: "/media/cover.png" } })
      await upload.promise
    })
    rerender(renderActivityProbe("visible", capture))

    expect(mocks.patch).toHaveBeenCalledOnce()
    expect(screen.getByLabelText("image-loading")).toHaveTextContent("false")
    expect(screen.getByLabelText("loading")).toHaveTextContent("true")

    await act(async () => {
      patch.resolve({ data: {} })
      await savePromise
    })
    expect(screen.getByLabelText("loading")).toHaveTextContent("false")
  })

  it("stops the image-upload indicator when the upload fails while the card is hidden", async () => {
    const upload = deferred<{ data: { url: string } }>()
    mocks.post.mockReturnValueOnce(upload.promise)
    let latest!: LogicReturn
    const capture = (logic: LogicReturn) => (latest = logic)
    const { rerender } = render(renderActivityProbe("visible", capture))

    act(() => {
      latest.setNewImage(new File(["img"], "cover.png", { type: "image/png" }))
    })
    let savePromise!: Promise<void>
    act(() => {
      savePromise = latest.handleEdit()
    })
    expect(screen.getByLabelText("image-loading")).toHaveTextContent("true")

    rerender(renderActivityProbe("hidden", capture))
    await act(async () => {
      upload.reject(new Error("upload failed"))
      await savePromise
    })
    rerender(renderActivityProbe("visible", capture))

    expect(mocks.patch).not.toHaveBeenCalled()
    expect(screen.getByLabelText("image-loading")).toHaveTextContent("false")
    expect(screen.getByLabelText("loading")).toHaveTextContent("false")
  })

  it("closes open dialogs and aborts an in-flight upload when switching from one admin to another", async () => {
    const upload = deferred<{ data: { url: string } }>()
    mocks.post.mockReturnValueOnce(upload.promise)
    const props: LogicProps = { ...baseProps, created_by: adminUser.id }

    const { result, rerender } = renderHook(
      (nextProps: LogicProps) => useEventCardLogic(nextProps),
      {
        initialProps: props,
        wrapper: CampusWrapper,
      }
    )
    const file = new File(["img"], "cover.png", { type: "image/png" })

    act(() => {
      result.current.setEditOpen(true)
      result.current.setConfirmDeleteOpen(true)
      result.current.setNewImage(file)
    })

    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleEdit()
    })

    expect(result.current.editOpen).toBe(true)
    expect(result.current.confirmDeleteOpen).toBe(true)
    expect(result.current.imageLoading).toBe(true)
    expect(result.current.loading).toBe(true)
    expect(mocks.post).toHaveBeenCalledOnce()
    const uploadConfig = mocks.post.mock.calls[0]?.[2] as { signal?: AbortSignal } | undefined

    mocks.user = secondAdminUser
    rerender({ ...props })

    expect(result.current.editOpen).toBe(false)
    expect(result.current.confirmDeleteOpen).toBe(false)
    expect(uploadConfig?.signal?.aborted).toBe(true)
    expect(result.current.imageLoading).toBe(false)
    expect(result.current.loading).toBe(false)

    await act(async () => {
      upload.resolve({ data: { url: "/media/cover.png" } })
      await savePromise
    })

    expect(mocks.patch).not.toHaveBeenCalled()
    expect(result.current.snackbar).toBe("")
    expect(result.current.imageLoading).toBe(false)
    expect(result.current.loading).toBe(false)
  })

  it("resets loading and ignores a late save response after switching from one admin to another in the same epoch", async () => {
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    const onChange = vi.fn()
    const props: LogicProps = { ...baseProps, created_by: adminUser.id, onChange }

    const { result, rerender } = renderHook(
      (nextProps: LogicProps) => useEventCardLogic(nextProps),
      {
        initialProps: props,
        wrapper: CampusWrapper,
      }
    )

    act(() => {
      result.current.setEditOpen(true)
    })

    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleEdit()
    })

    expect(result.current.loading).toBe(true)

    mocks.user = secondAdminUser
    rerender({ ...props })

    expect(result.current.editOpen).toBe(false)
    const loadingAfterSwitch = result.current.loading

    await act(async () => {
      patch.resolve({ data: {} })
      await savePromise
    })

    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.editOpen).toBe(false)
    expect(result.current.snackbar).toBe("")
    expect(loadingAfterSwitch).toBe(false)
    expect(result.current.loading).toBe(false)
  })

  it("resets loading and ignores a late save failure after switching from one admin to another in the same epoch", async () => {
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    const onChange = vi.fn()
    const props: LogicProps = { ...baseProps, created_by: adminUser.id, onChange }

    const { result, rerender } = renderHook(
      (nextProps: LogicProps) => useEventCardLogic(nextProps),
      {
        initialProps: props,
        wrapper: CampusWrapper,
      }
    )

    act(() => {
      result.current.setEditOpen(true)
    })

    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleEdit()
    })

    expect(result.current.loading).toBe(true)

    mocks.user = secondAdminUser
    rerender({ ...props })

    expect(result.current.editOpen).toBe(false)
    const loadingAfterSwitch = result.current.loading

    await act(async () => {
      patch.reject(new Error("offline"))
      await savePromise
    })

    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.editConflict.state).toEqual({ status: "none" })
    expect(result.current.snackbar).toBe("")
    expect(loadingAfterSwitch).toBe(false)
    expect(result.current.loading).toBe(false)
  })

  it("resets loading and ignores a late delete response after switching from one admin to another in the same epoch", async () => {
    const pending = deferred<{ data: Record<string, never> }>()
    mocks.delete.mockReturnValueOnce(pending.promise)
    const onChange = vi.fn()
    const props: LogicProps = { ...baseProps, created_by: adminUser.id, onChange }

    const { result, rerender } = renderHook(
      (nextProps: LogicProps) => useEventCardLogic(nextProps),
      {
        initialProps: props,
        wrapper: CampusWrapper,
      }
    )

    act(() => {
      result.current.setConfirmDeleteOpen(true)
    })

    let deletePromise!: Promise<void>
    act(() => {
      deletePromise = result.current.handleDelete()
    })

    expect(result.current.loading).toBe(true)

    mocks.user = secondAdminUser
    rerender({ ...props })

    expect(result.current.confirmDeleteOpen).toBe(false)
    const loadingAfterSwitch = result.current.loading

    await act(async () => {
      pending.resolve({ data: {} })
      await deletePromise
    })

    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.confirmDeleteOpen).toBe(false)
    expect(result.current.snackbar).toBe("")
    expect(loadingAfterSwitch).toBe(false)
    expect(result.current.loading).toBe(false)
  })

  it("resets loading and ignores a late delete failure after switching from one admin to another in the same epoch", async () => {
    const pending = deferred<{ data: Record<string, never> }>()
    mocks.delete.mockReturnValueOnce(pending.promise)
    const onChange = vi.fn()
    const props: LogicProps = { ...baseProps, created_by: adminUser.id, onChange }

    const { result, rerender } = renderHook(
      (nextProps: LogicProps) => useEventCardLogic(nextProps),
      {
        initialProps: props,
        wrapper: CampusWrapper,
      }
    )

    act(() => {
      result.current.setConfirmDeleteOpen(true)
    })

    let deletePromise!: Promise<void>
    act(() => {
      deletePromise = result.current.handleDelete()
    })

    expect(result.current.loading).toBe(true)

    mocks.user = secondAdminUser
    rerender({ ...props })

    expect(result.current.confirmDeleteOpen).toBe(false)
    const loadingAfterSwitch = result.current.loading

    await act(async () => {
      pending.reject(new Error("offline"))
      await deletePromise
    })

    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.confirmDeleteOpen).toBe(false)
    expect(result.current.snackbar).toBe("")
    expect(loadingAfterSwitch).toBe(false)
    expect(result.current.loading).toBe(false)
  })

  it("clears the unuploaded preview image and resets edit state when switching from admin to student", () => {
    const props: LogicProps = {
      ...baseProps,
      created_by: adminUser.id,
      image_url: "https://example.test/original.png",
    }
    const { result, rerender } = renderHook(
      (nextProps: LogicProps) => useEventCardLogic(nextProps),
      {
        initialProps: props,
        wrapper: CampusWrapper,
      }
    )

    act(() => {
      result.current.setEditOpen(true)
      result.current.setNewImage(new File(["img"], "draft.png", { type: "image/png" }))
    })

    expect(result.current.editOpen).toBe(true)
    expect(result.current.previewUrl).toBe("blob:mock-url")
    expect(result.current.cardImageUrl).toBe("blob:mock-url")

    mocks.user = studentUser
    rerender({ ...props })

    expect(result.current.cardImageUrl).toBe("https://example.test/original.png")
    expect(result.current.previewUrl).toBeNull()
    expect(result.current.newImage).toBeNull()
    expect(result.current.editOpen).toBe(false)
  })

  it("ignores a save response that resolves after the session epoch changes", async () => {
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    const onChange = vi.fn()

    const { result } = renderHook(() => useEventCardLogic({ ...baseProps, onChange }), {
      wrapper: CampusWrapper,
    })

    act(() => {
      result.current.setEditOpen(true)
    })

    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleEdit()
    })

    invalidateSessionEpoch()
    await act(async () => {
      patch.resolve({ data: {} })
      await savePromise
    })

    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.editOpen).toBe(true)
    expect(result.current.snackbar).toBe("")
    expect(result.current.loading).toBe(false)
  })

  it("ignores a save failure that arrives after the session epoch changes", async () => {
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.patch.mockReturnValueOnce(patch.promise)
    const onChange = vi.fn()

    const { result } = renderHook(() => useEventCardLogic({ ...baseProps, onChange }), {
      wrapper: CampusWrapper,
    })

    act(() => {
      result.current.setEditOpen(true)
    })

    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleEdit()
    })

    invalidateSessionEpoch()
    await act(async () => {
      patch.reject(new Error("offline"))
      await savePromise
    })

    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.editOpen).toBe(true)
    expect(result.current.editConflict.state).toEqual({ status: "none" })
    expect(result.current.snackbar).toBe("")
    expect(result.current.loading).toBe(false)
  })

  it("stops saving after an upload finishes if the session epoch changed", async () => {
    const upload = deferred<{ data: { url: string } }>()
    mocks.post.mockReturnValueOnce(upload.promise)
    const onChange = vi.fn()

    const { result } = renderHook(() => useEventCardLogic({ ...baseProps, onChange }), {
      wrapper: CampusWrapper,
    })

    act(() => {
      result.current.setEditOpen(true)
      result.current.setNewImage(new File(["img"], "cover.png", { type: "image/png" }))
    })

    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleEdit()
    })

    expect(mocks.post).toHaveBeenCalledOnce()
    invalidateSessionEpoch()
    await act(async () => {
      upload.resolve({ data: { url: "/media/cover.png" } })
      await savePromise
    })

    expect(mocks.patch).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.snackbar).toBe("")
    expect(result.current.imageLoading).toBe(false)
    expect(result.current.loading).toBe(false)
  })

  it("ignores a delete response that resolves after the session epoch changes", async () => {
    const pending = deferred<{ data: Record<string, never> }>()
    mocks.delete.mockReturnValueOnce(pending.promise)
    const onChange = vi.fn()

    const { result } = renderHook(() => useEventCardLogic({ ...baseProps, onChange }), {
      wrapper: CampusWrapper,
    })

    act(() => {
      result.current.setConfirmDeleteOpen(true)
    })

    let deletePromise!: Promise<void>
    act(() => {
      deletePromise = result.current.handleDelete()
    })

    invalidateSessionEpoch()
    await act(async () => {
      pending.resolve({ data: {} })
      await deletePromise
    })

    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.confirmDeleteOpen).toBe(true)
    expect(result.current.snackbar).toBe("")
    expect(result.current.loading).toBe(false)
  })

  it("ignores a delete failure that arrives after the session epoch changes", async () => {
    const pending = deferred<{ data: Record<string, never> }>()
    mocks.delete.mockReturnValueOnce(pending.promise)
    const onChange = vi.fn()

    const { result } = renderHook(() => useEventCardLogic({ ...baseProps, onChange }), {
      wrapper: CampusWrapper,
    })

    act(() => {
      result.current.setConfirmDeleteOpen(true)
    })

    let deletePromise!: Promise<void>
    act(() => {
      deletePromise = result.current.handleDelete()
    })

    invalidateSessionEpoch()
    await act(async () => {
      pending.reject(new Error("offline"))
      await deletePromise
    })

    expect(onChange).not.toHaveBeenCalled()
    expect(result.current.confirmDeleteOpen).toBe(true)
    expect(result.current.snackbar).toBe("")
    expect(result.current.loading).toBe(false)
  })

  it("reports a save failure when the patch fails after the edit dialog was closed", async () => {
    const patch = deferred<{ data: Record<string, never> }>()
    mocks.patch.mockReturnValueOnce(patch.promise)

    const { result } = renderHook(() => useEventCardLogic(baseProps), { wrapper: CampusWrapper })

    act(() => {
      result.current.setEditOpen(true)
    })

    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleEdit()
    })

    act(() => {
      result.current.setEditOpen(false)
    })

    await act(async () => {
      patch.reject(new Error("network down"))
      await savePromise
    })

    expect(result.current.editOpen).toBe(false)
    expect(result.current.snackbar).toBe("Couldn't save changes")
  })

  it("closes the delete confirmation dialog and reports an error when deletion fails", async () => {
    const pending = deferred<{ data: Record<string, never> }>()
    mocks.delete.mockReturnValueOnce(pending.promise)
    const onChange = vi.fn()

    const { result } = renderHook(() => useEventCardLogic({ ...baseProps, onChange }), {
      wrapper: CampusWrapper,
    })

    act(() => {
      result.current.setConfirmDeleteOpen(true)
    })
    expect(result.current.confirmDeleteOpen).toBe(true)

    let deletePromise!: Promise<void>
    act(() => {
      deletePromise = result.current.handleDelete()
    })

    await act(async () => {
      pending.reject(new Error("server error"))
      await deletePromise
    })

    expect(result.current.confirmDeleteOpen).toBe(false)
    expect(result.current.snackbar).toBe("Couldn't delete the event")
    expect(result.current.loading).toBe(false)
    expect(onChange).not.toHaveBeenCalled()
  })

  it("aborts an in-flight upload and clears conflict state on a same-owner session validity change", async () => {
    const upload = deferred<{ data: { url: string } }>()
    mocks.post.mockReturnValueOnce(upload.promise)
    mocks.patch.mockRejectedValueOnce(editConflictError())
    const props: LogicProps = { ...baseProps, version: "v1", created_by: adminUser.id }

    const { result } = renderHook(() => useEventCardLogic(props), { wrapper: CampusWrapper })
    act(() => {
      result.current.setEditOpen(true)
    })
    await act(async () => {
      await result.current.handleEdit()
    })
    expect(result.current.editConflict.state).toEqual({ status: "refused", refused: "v1" })

    act(() => {
      result.current.setNewImage(new File(["img"], "cover.png", { type: "image/png" }))
    })
    let firstSave!: Promise<void>
    act(() => {
      firstSave = result.current.handleEdit()
    })
    await waitFor(() => expect(mocks.post).toHaveBeenCalledOnce())
    const uploadConfig = mocks.post.mock.calls[0]?.[2] as { signal?: AbortSignal } | undefined
    expect(uploadConfig?.signal?.aborted).toBe(false)

    await act(async () => {
      localStorage.setItem("ecosystem.session.generation.v1", "not-json")
      window.dispatchEvent(new StorageEvent("storage", { key: "ecosystem.session.generation.v1" }))
      await Promise.resolve()
    })

    expect(uploadConfig?.signal?.aborted).toBe(true)
    expect(result.current.editConflict.state).toEqual({ status: "none" })
    expect(result.current.imageLoading).toBe(false)
    expect(result.current.loading).toBe(false)

    mocks.patch.mockResolvedValueOnce({ data: {} })
    act(() => {
      result.current.setNewImage(null)
    })
    await act(async () => {
      await result.current.handleEdit()
    })
    expect(mocks.patch).toHaveBeenCalledTimes(2)

    await act(async () => {
      upload.resolve({ data: { url: "/media/stale.png" } })
      await firstSave
    })
  })

  it("clears the upload abort controller after an upload rejects before a later owner switch", async () => {
    const upload = deferred<{ data: { url: string } }>()
    mocks.post.mockReturnValueOnce(upload.promise)
    const props: LogicProps = { ...baseProps, created_by: adminUser.id }

    const { result, rerender } = renderHook(
      (nextProps: LogicProps) => useEventCardLogic(nextProps),
      { initialProps: props, wrapper: CampusWrapper }
    )
    act(() => {
      result.current.setEditOpen(true)
      result.current.setNewImage(new File(["img"], "broken.png", { type: "image/png" }))
    })
    let savePromise!: Promise<void>
    act(() => {
      savePromise = result.current.handleEdit()
    })
    await waitFor(() => expect(mocks.post).toHaveBeenCalledOnce())
    const uploadConfig = mocks.post.mock.calls[0]?.[2] as { signal?: AbortSignal } | undefined
    expect(uploadConfig?.signal?.aborted).toBe(false)

    await act(async () => {
      upload.reject(new Error("upload rejected"))
      await savePromise
    })
    expect(result.current.imageLoading).toBe(false)
    expect(result.current.loading).toBe(false)

    mocks.user = secondAdminUser
    rerender({ ...props })

    expect(uploadConfig?.signal?.aborted).toBe(false)
  })
})

describe("useEventCardLogic - somebody else saved first", () => {
  const props: LogicProps = { ...baseProps, version: "v1" }
  const theirs = {
    ...baseProps,
    title: "Their title",
    description: "Their text",
    version: "v2",
  }

  beforeEach(() => {
    mocks.user = adminUser
    mocks.patch.mockReset().mockResolvedValue({ data: {} })
    mocks.patch.mockRejectedValueOnce(editConflictError())
    mocks.get.mockReset().mockResolvedValue({ data: theirs })
  })

  async function refuseSave(onChange = vi.fn()) {
    const view = renderHook(() => useEventCardLogic({ ...props, onChange }), {
      wrapper: CampusWrapper,
    })
    act(() => view.result.current.setEditOpen(true))
    act(() =>
      view.result.current.setEditData({ ...view.result.current.editData, title: "My title" })
    )
    await act(() => view.result.current.handleEdit())
    return { ...view, onChange }
  }

  async function showLatest(result: { current: LogicReturn }) {
    await act(async () => result.current.editConflict.onShow())
    const { state } = result.current.editConflict
    if (state.status !== "shown") throw new Error(`not shown: ${state.status}`)
    return state.latest
  }

  it("keeps the typed text and asks instead of reporting a failure", async () => {
    const { result, onChange } = await refuseSave()

    expect(mocks.patch).toHaveBeenCalledExactlyOnceWith(
      "/events/event-1",
      { title: "My title" },
      { headers: { "If-Match": '"v1"' } }
    )
    expect(result.current.editConflict.state).toEqual({ status: "refused", refused: "v1" })
    expect(result.current.editData.title).toBe("My title")
    expect(result.current.editOpen).toBe(true)
    expect(result.current.snackbar).toBe("")
    expect(onChange).not.toHaveBeenCalled()
  })

  it("saves the typed field over the version it has shown", async () => {
    const { result, onChange } = await refuseSave()
    const latest = await showLatest(result)
    expect(mocks.get).toHaveBeenCalledExactlyOnceWith("/events/event-1", {
      params: { lang: "en" },
    })

    await act(async () => result.current.editConflict.onSaveAnyway(latest))

    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/event-1",
      { title: "My title" },
      { headers: { "If-Match": '"v2"' } }
    )
    expect(onChange).toHaveBeenCalledOnce()
    expect(result.current.editOpen).toBe(false)
    expect(result.current.editConflict.state).toEqual({ status: "none" })
  })

  it("reuses the uploaded image when saving over a newer version after a conflict", async () => {
    const onChange = vi.fn()
    mocks.post.mockReset().mockResolvedValue({ data: { url: "/media/mine.png" } })
    mocks.get.mockReset().mockResolvedValue({
      data: { ...theirs, image_url: "/media/theirs.png" },
    })
    const { result } = renderHook(() => useEventCardLogic({ ...props, onChange }), {
      wrapper: CampusWrapper,
    })
    const file = new File(["img"], "mine.png", { type: "image/png" })

    act(() => result.current.setEditOpen(true))
    act(() => {
      result.current.setEditData({ ...result.current.editData, title: "My title" })
      result.current.setNewImage(file)
    })
    await act(() => result.current.handleEdit())
    expect(result.current.editConflict.state).toEqual({ status: "refused", refused: "v1" })
    expect(mocks.post).toHaveBeenCalledTimes(1)

    const latest = await showLatest(result)
    await act(async () => result.current.editConflict.onSaveAnyway(latest))
    await waitFor(() => expect(onChange).toHaveBeenCalledOnce())

    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect(mocks.patch).toHaveBeenCalledTimes(2)
    expect(mocks.patch).toHaveBeenLastCalledWith(
      "/events/event-1",
      { title: "My title", image_url: "/media/mine.png" },
      { headers: { "If-Match": '"v2"' } }
    )
    expect(result.current.editOpen).toBe(false)
    expect(result.current.editConflict.state).toEqual({ status: "none" })
  })

  it("takes the new version into the form and drops the chosen picture", async () => {
    const { result } = await refuseSave()
    act(() => result.current.setNewImage(new File(["x"], "mine.png", { type: "image/png" })))
    const latest = await showLatest(result)

    act(() => result.current.editConflict.onUseLatest(latest))

    expect(result.current.editData).toEqual(latest)
    expect(result.current.openedData).toEqual(latest)
    expect(result.current.newImage).toBeNull()
    expect(result.current.editConflict.state).toEqual({ status: "replaced" })
  })

  it("reports a failure instead of opening a conflict when the editor was closed before the refusal arrived", async () => {
    const patch = deferred<{ data: object }>()
    mocks.patch.mockReset().mockReturnValueOnce(patch.promise)
    const { result } = renderHook(() => useEventCardLogic(props), { wrapper: CampusWrapper })
    act(() => result.current.setEditOpen(true))
    let saved!: Promise<void>
    act(() => {
      saved = result.current.handleEdit()
    })

    act(() => result.current.setEditOpen(false))
    await act(async () => {
      patch.reject(editConflictError())
      await saved
    })

    expect(result.current.editConflict.state).toEqual({ status: "none" })
    expect(result.current.snackbar).toBe("Couldn't save changes")
  })
})
