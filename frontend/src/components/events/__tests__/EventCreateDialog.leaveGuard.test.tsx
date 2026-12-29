import { useState } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type AnyRouter,
} from "@tanstack/react-router"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import {
  EventCreateDialog,
  EventImageAttachError,
  type EventCreateSubmitOptions,
} from "@/components/events/EventCreateDialog"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { createI18nInstance } from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

type OnCreated = (data: unknown, options?: EventCreateSubmitOptions) => void | Promise<void>

const i18n = createI18nInstance("en")
const t = (key: string) => i18n.t(key)

let previousUrl = "/"
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | null = null
let activeQueryClient: QueryClient | null = null

function renderRouter<TRouter extends AnyRouter>(router: TRouter, queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="America/New_York">
          <RouterProvider router={router} />
        </CampusTimezoneProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
}

async function mountOnForm(onCreated: OnCreated) {
  const onClose = vi.fn()

  function FormPage() {
    const [open, setOpen] = useState(true)
    return (
      <EventCreateDialog
        open={open}
        onClose={() => {
          onClose()
          setOpen(false)
        }}
        onCreated={onCreated}
        language="en"
      />
    )
  }

  window.history.replaceState({}, "", "/prev")
  const history = createBrowserHistory()
  activeHistory = history
  const queryClient = createTestQueryClient()
  activeQueryClient = queryClient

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
  renderRouter(router, queryClient)
  await screen.findByText("previous page")
  await act(async () => {
    router.history.push("/form", {})
  })
  await screen.findByRole("dialog", { name: t("events:dialogs.create.title") })

  return { router, onClose }
}

function fillValidEventForm() {
  fireEvent.change(screen.getByLabelText(t("events:form.title_en")), {
    target: { value: "Campus Hack" },
  })
  fireEvent.change(screen.getByLabelText(t("events:form.location_en")), {
    target: { value: "Main Hall" },
  })
  fireEvent.change(screen.getByLabelText(t("events:form.start")), {
    target: { value: "2026-01-15T10:00" },
  })
  fireEvent.change(screen.getByLabelText(t("events:form.end")), {
    target: { value: "2026-01-15T11:00" },
  })
}

function dispatchBeforeUnload() {
  const event = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(event)
  return event
}

describe("EventCreateDialog leave guard", () => {
  beforeEach(() => {
    previousUrl = window.location.pathname + window.location.search + window.location.hash
    previousState = window.history.state
    useAuthStore.setState({ user: testUser })
  })

  afterEach(() => {
    try {
      cleanup()
      activeHistory?.destroy()
      activeQueryClient?.clear()
    } finally {
      activeHistory = null
      activeQueryClient = null
      window.history.replaceState(previousState, "", previousUrl)
      useAuthStore.setState({ user: null })
      vi.restoreAllMocks()
    }
  })

  it("asks once with its own discard dialog and stays on /form when back is pressed with typed text", async () => {
    const user = userEvent.setup()
    const { router, onClose } = await mountOnForm(vi.fn())

    await user.type(screen.getByLabelText(t("events:form.title_en")), "Draft event")
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true)
    window.history.back()

    const questions = await screen.findAllByRole("dialog", {
      name: t("common:dialogs.unsavedChanges.title"),
    })
    expect(questions).toHaveLength(1)
    expect(screen.queryAllByRole("alertdialog")).toHaveLength(0)
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/form")
      expect(window.location.pathname).toBe("/form")
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it("keeps editing on /form with the typed title preserved", async () => {
    const user = userEvent.setup()
    const { router, onClose } = await mountOnForm(vi.fn())

    await user.type(screen.getByLabelText(t("events:form.title_en")), "Preserved title")
    window.history.back()

    await screen.findByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/form")
      expect(window.location.pathname).toBe("/form")
    })
    await user.click(screen.getByRole("button", { name: t("common:buttons.keepEditing") }))

    expect(
      screen.queryByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    ).not.toBeInTheDocument()
    expect(screen.getByRole("dialog", { name: t("events:dialogs.create.title") })).toBeVisible()
    expect(screen.getByLabelText(t("events:form.title_en"))).toHaveValue("Preserved title")
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/form")
      expect(window.location.pathname).toBe("/form")
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it("closes the form and navigates back to /prev when changes are discarded", async () => {
    const user = userEvent.setup()
    const { router, onClose } = await mountOnForm(vi.fn())

    await user.type(screen.getByLabelText(t("events:form.title_en")), "Discard me")
    window.history.back()

    await screen.findByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/form")
      expect(window.location.pathname).toBe("/form")
    })
    await user.click(screen.getByRole("button", { name: t("common:buttons.discardChanges") }))

    await waitFor(() => expect(router.state.location.pathname).toBe("/prev"))
    expect(onClose).toHaveBeenCalledOnce()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("leaves immediately to /prev without asking when the form is untouched", async () => {
    const { router } = await mountOnForm(vi.fn())

    window.history.back()

    await waitFor(() => expect(router.state.location.pathname).toBe("/prev"))
    expect(
      screen.queryByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    ).not.toBeInTheDocument()
  })

  it("leaves immediately to /prev without asking and does not block beforeunload after saving", async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn().mockResolvedValue(undefined)
    const { router, onClose } = await mountOnForm(onCreated)

    fillValidEventForm()
    await user.click(screen.getByRole("button", { name: t("common:buttons.create") }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    window.history.back()

    await waitFor(() => expect(router.state.location.pathname).toBe("/prev"))
    expect(
      screen.queryByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    ).not.toBeInTheDocument()
  })

  it("stays on the form and asks nothing when back is pressed while creation is running", async () => {
    const user = userEvent.setup()
    let resolveCreate: () => void = () => undefined
    const onCreated = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCreate = resolve
        })
    )
    const { router } = await mountOnForm(onCreated)

    try {
      fillValidEventForm()
      const submit = screen.getByRole("button", { name: t("common:buttons.create") })
      await user.click(submit)
      await waitFor(() => expect(submit).toHaveAttribute("aria-busy", "true"))

      const popped = new Promise((resolve) =>
        window.addEventListener("popstate", resolve, { once: true })
      )
      window.history.back()
      await popped

      await waitFor(() => expect(window.location.pathname).toBe("/form"))
      expect(router.state.location.pathname).toBe("/form")
      expect(
        screen.queryByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
      ).not.toBeInTheDocument()
    } finally {
      await act(async () => {
        resolveCreate()
      })
    }
  })

  it("forgets a back pressed during a creation that then failed", async () => {
    const user = userEvent.setup()
    let rejectCreate: (reason: Error) => void = () => undefined
    const onCreated = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCreate = reject
        })
    )
    const { router, onClose } = await mountOnForm(onCreated)

    fillValidEventForm()
    const submit = screen.getByRole("button", { name: t("common:buttons.create") })
    await user.click(submit)
    await waitFor(() => expect(submit).toHaveAttribute("aria-busy", "true"))
    const popped = new Promise((resolve) =>
      window.addEventListener("popstate", resolve, { once: true })
    )
    window.history.back()
    await popped
    await act(async () => {
      rejectCreate(new Error("refused"))
    })

    await user.click(screen.getByRole("button", { name: t("common:buttons.cancel") }))
    await user.click(screen.getByRole("button", { name: t("common:buttons.discardChanges") }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(router.state.location.pathname).toBe("/form")
  })

  it("asks once when back is pressed with only an image selected", async () => {
    const user = userEvent.setup()
    const { router, onClose } = await mountOnForm(vi.fn())

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Image input not found")
    await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    await screen.findByAltText(t("events:alt.preview"))

    window.history.back()

    const questions = await screen.findAllByRole("dialog", {
      name: t("common:dialogs.unsavedChanges.title"),
    })
    expect(questions).toHaveLength(1)
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/form")
      expect(window.location.pathname).toBe("/form")
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it("asks once when back is pressed after image attachment failed for a created event", async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn().mockRejectedValueOnce(new EventImageAttachError("evt-9"))
    const { router, onClose } = await mountOnForm(onCreated)

    fillValidEventForm()
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Image input not found")
    await user.upload(fileInput, new File([PNG_BYTES], "cover.png", { type: "image/png" }))
    await screen.findByAltText(t("events:alt.preview"))
    await user.click(screen.getByRole("button", { name: t("common:buttons.create") }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      t("events:detail.upload.errors.failed")
    )

    window.history.back()

    const questions = await screen.findAllByRole("dialog", {
      name: t("common:dialogs.unsavedChanges.title"),
    })
    expect(questions).toHaveLength(1)
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/form")
      expect(window.location.pathname).toBe("/form")
    })
    expect(onClose).not.toHaveBeenCalled()
  })
})
