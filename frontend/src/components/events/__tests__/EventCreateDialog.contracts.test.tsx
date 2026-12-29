import { useState } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import {
  EventCreateDialog,
  EventImageAttachError,
  EventUploadCancelledError,
  type EventCreateSubmitOptions,
} from "@/components/events/EventCreateDialog"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { createI18nInstance } from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import { deferred } from "@/tests/helpers/testHarness"
import { testUser } from "@/tests/mocks/handlers"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const i18n = createI18nInstance("en")
const t = (key: string) => i18n.t(key)

let previousUrl = "/"
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | null = null
let originalCreateObjectURL: PropertyDescriptor | undefined
let originalRevokeObjectURL: PropertyDescriptor | undefined

function stubObjectUrl() {
  originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL")
  originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL")
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(() => "blob:contract-create"),
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(() => undefined),
  })
}

function restoreObjectUrl() {
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, "createObjectURL", originalCreateObjectURL)
  } else {
    Reflect.deleteProperty(URL, "createObjectURL")
  }
  if (originalRevokeObjectURL) {
    Object.defineProperty(URL, "revokeObjectURL", originalRevokeObjectURL)
  } else {
    Reflect.deleteProperty(URL, "revokeObjectURL")
  }
}

function fillRequiredFields() {
  fireEvent.change(screen.getByLabelText(t("events:form.title_en")), {
    target: { value: "Contract event" },
  })
  fireEvent.change(screen.getByLabelText(t("events:form.location_en")), {
    target: { value: "Main Hall" },
  })
  fireEvent.change(screen.getByLabelText(t("events:form.start")), {
    target: { value: "2030-01-15T10:00" },
  })
  fireEvent.change(screen.getByLabelText(t("events:form.end")), {
    target: { value: "2030-01-15T11:00" },
  })
}

function renderStandalone(
  onCreated: (data: unknown, options?: EventCreateSubmitOptions) => void | Promise<void>
) {
  const onClose = vi.fn()
  const build = (open: boolean) => (
    <I18nextProvider i18n={i18n}>
      <CampusTimezoneProvider timeZone="America/New_York">
        <EventCreateDialog open={open} onClose={onClose} onCreated={onCreated} language="en" />
      </CampusTimezoneProvider>
    </I18nextProvider>
  )
  const view = render(build(true))
  return {
    ...view,
    onClose,
    rerenderOpen: (open: boolean) => view.rerender(build(open)),
  }
}

describe("EventCreateDialog contracts", () => {
  beforeEach(() => {
    previousUrl = window.location.pathname + window.location.search + window.location.hash
    previousState = window.history.state
    stubObjectUrl()
    useAuthStore.setState({ user: testUser })
  })

  afterEach(() => {
    cleanup()
    activeHistory?.destroy()
    activeHistory = null
    window.history.replaceState(previousState, "", previousUrl)
    useAuthStore.setState({ user: null })
    restoreObjectUrl()
    vi.restoreAllMocks()
  })

  it("constructs EventUploadCancelledError with stable name and message", () => {
    const error = new EventUploadCancelledError()
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("EventUploadCancelledError")
    expect(error.message).toBe("Event image upload cancelled")
  })

  it("aborts upload, clears flags, and ignores stale phase callbacks on close", async () => {
    const first = deferred<void>()
    let capturedSignal: AbortSignal | undefined
    let capturedPhase: ((uploading: boolean) => void) | undefined
    const onCreated = vi.fn((_data: unknown, options?: EventCreateSubmitOptions) => {
      capturedSignal = options?.signal
      capturedPhase = options?.onUploadPhaseChange
      options?.onUploadPhaseChange?.(true)
      return first.promise
    })

    const { rerenderOpen } = renderStandalone(onCreated)
    fillRequiredFields()
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!input) throw new Error("Expected file input")
    fireEvent.change(input, {
      target: { files: [new File([PNG_BYTES], "cover.png", { type: "image/png" })] },
    })
    await screen.findByAltText(t("events:alt.preview"))

    fireEvent.click(screen.getByRole("button", { name: t("common:buttons.create") }))
    await waitFor(() =>
      expect(screen.getByRole("button", { name: t("common:buttons.cancelUpload") })).toBeVisible()
    )

    rerenderOpen(false)
    expect(capturedSignal?.aborted).toBe(true)

    rerenderOpen(true)
    expect(
      screen.queryByRole("button", { name: t("common:buttons.cancelUpload") })
    ).not.toBeInTheDocument()

    act(() => {
      capturedPhase?.(true)
    })
    expect(
      screen.queryByRole("button", { name: t("common:buttons.cancelUpload") })
    ).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText(t("events:form.title_en")), {
      target: { value: "Dirty before parent close" },
    })
    fireEvent.click(screen.getByRole("button", { name: t("common:buttons.cancel") }))
    expect(
      screen.getByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    ).toBeInTheDocument()

    rerenderOpen(false)
    rerenderOpen(true)
    expect(screen.getByRole("dialog", { name: t("events:dialogs.create.title") })).toBeVisible()
    expect(
      screen.queryByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    ).not.toBeInTheDocument()
  })

  it("drops a pending image check and submit lock when closed and reopened", async () => {
    const onCreated = vi.fn().mockResolvedValue(undefined)
    const { rerenderOpen } = renderStandalone(onCreated)
    fillRequiredFields()

    const buffer = deferred<ArrayBuffer>()
    const file = new File([PNG_BYTES], "pending.png", { type: "image/png" })
    vi.spyOn(file, "slice").mockReturnValue({ arrayBuffer: () => buffer.promise } as Blob)
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!input) throw new Error("Expected file input")
    fireEvent.change(input, { target: { files: [file] } })

    const form = screen.getByRole("button", { name: t("common:buttons.create") }).closest("form")
    if (!form) throw new Error("Expected form")
    fireEvent.submit(form)
    expect(onCreated).not.toHaveBeenCalled()

    rerenderOpen(false)
    rerenderOpen(true)
    fillRequiredFields()
    const reopenedForm = screen
      .getByRole("button", { name: t("common:buttons.create") })
      .closest("form")
    if (!reopenedForm) throw new Error("Expected form")
    fireEvent.submit(reopenedForm)

    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce())
  })

  it("drops a blocked leave after Keep editing so a later discard stays on the page", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    function FormPage() {
      const [open, setOpen] = useState(true)
      return (
        <EventCreateDialog
          open={open}
          onClose={() => {
            setOpen(false)
            onClose()
          }}
          onCreated={vi.fn()}
          language="en"
        />
      )
    }

    window.history.replaceState({}, "", "/prev")
    const history = createBrowserHistory()
    activeHistory = history
    const rootRoute = createRootRoute({ component: Outlet })
    const prevRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/prev",
      component: () => <div>previous page</div>,
    })
    const formRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/form",
      component: FormPage,
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([prevRoute, formRoute]),
      history,
    })
    await router.load()
    render(
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="America/New_York">
          <RouterProvider router={router} />
        </CampusTimezoneProvider>
      </I18nextProvider>
    )
    await screen.findByText("previous page")
    await act(async () => {
      router.history.push("/form", {})
    })
    await screen.findByRole("dialog", { name: t("events:dialogs.create.title") })

    await user.type(screen.getByLabelText(t("events:form.title_en")), "Keep me")
    window.history.back()
    await screen.findByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    await user.click(screen.getByRole("button", { name: t("common:buttons.keepEditing") }))

    await user.click(screen.getByRole("button", { name: t("common:buttons.cancel") }))
    await user.click(screen.getByRole("button", { name: t("common:buttons.discardChanges") }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(router.state.location.pathname).toBe("/form")
  })

  it("clears the upload controller after fulfilled and rejected submissions", async () => {
    const signals: AbortSignal[] = []
    const onCreated = vi
      .fn((_data: unknown, options?: EventCreateSubmitOptions) => {
        if (options?.signal) signals.push(options.signal)
        return Promise.resolve()
      })
      .mockImplementationOnce((_data: unknown, options?: EventCreateSubmitOptions) => {
        if (options?.signal) signals.push(options.signal)
        return Promise.resolve()
      })
      .mockImplementationOnce((_data: unknown, options?: EventCreateSubmitOptions) => {
        if (options?.signal) signals.push(options.signal)
        return Promise.reject(new EventImageAttachError("evt-7"))
      })

    const first = renderStandalone(onCreated)
    fillRequiredFields()
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!input) throw new Error("Expected file input")
    fireEvent.change(input, {
      target: { files: [new File([PNG_BYTES], "first.png", { type: "image/png" })] },
    })
    await screen.findByAltText(t("events:alt.preview"))
    fireEvent.click(screen.getByRole("button", { name: t("common:buttons.create") }))

    await waitFor(() => expect(first.onClose).toHaveBeenCalledOnce())
    expect(signals[0]?.aborted).toBe(false)
    first.unmount()

    renderStandalone(onCreated)
    fillRequiredFields()
    const secondInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!secondInput) throw new Error("Expected file input")
    fireEvent.change(secondInput, {
      target: { files: [new File([PNG_BYTES], "second.png", { type: "image/png" })] },
    })
    await screen.findByAltText(t("events:alt.preview"))
    fireEvent.click(screen.getByRole("button", { name: t("common:buttons.create") }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      t("events:detail.upload.errors.failed")
    )

    fireEvent.click(screen.getByRole("button", { name: t("common:buttons.cancel") }))
    fireEvent.click(screen.getByRole("button", { name: t("common:buttons.discardChanges") }))
    expect(signals[1]?.aborted).toBe(false)
  })
})
