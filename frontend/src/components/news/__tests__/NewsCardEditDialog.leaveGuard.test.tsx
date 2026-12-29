import { useState } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AxiosHeaders, type AxiosResponse } from "axios"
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

import api from "@/api/client"
import { NewsCardEditDialog, type NewsEditData } from "@/components/news/NewsCardEditDialog"
import { createI18nInstance } from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import { createTestQueryClient } from "@/tests/helpers/renderWithRouter"
import { testUser } from "@/tests/mocks/handlers"
import { withExpectedConsole } from "@/tests/strictConsole"

const i18n = createI18nInstance("en")
const t = (key: string) => i18n.t(key)

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const initialData: NewsEditData = {
  title: "Student council update",
  content: "Applications close at the end of the month.",
  title_en: "Student council update",
  content_en: "Applications close at the end of the month.",
  image_url: "",
}

let previousUrl = "/"
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | null = null
let activeQueryClient: QueryClient | null = null

function makeAxiosResponse<T>(data: T): AxiosResponse<T> {
  return {
    data,
    status: 200,
    statusText: "OK",
    headers: {},
    config: { headers: new AxiosHeaders() },
  }
}

function renderRouter<TRouter extends AnyRouter>(router: TRouter, queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <RouterProvider router={router} />
      </I18nextProvider>
    </QueryClientProvider>
  )
}

async function mountOnForm() {
  const onClose = vi.fn()
  const onSuccess = vi.fn()

  function FormPage() {
    const [open, setOpen] = useState(true)
    return (
      <NewsCardEditDialog
        id="news-1"
        open={open}
        onClose={() => {
          onClose()
          setOpen(false)
        }}
        initialData={initialData}
        onSuccess={onSuccess}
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
  await screen.findByRole("dialog", { name: t("news:dialogs.edit.title") })

  return { router, onClose, onSuccess }
}

const titleInput = () => screen.getByLabelText(/^Title\*$/)

function dispatchBeforeUnload() {
  const event = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(event)
  return event
}

describe("NewsCardEditDialog leave guard", () => {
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
    const { router, onClose } = await mountOnForm()

    await user.type(titleInput(), " updated")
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
    const { router, onClose } = await mountOnForm()

    await user.type(titleInput(), " kept")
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
    expect(screen.getByRole("dialog", { name: t("news:dialogs.edit.title") })).toBeVisible()
    expect(titleInput()).toHaveValue(`${initialData.title} kept`)
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/form")
      expect(window.location.pathname).toBe("/form")
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it("resets the draft, closes the form, and navigates back to /prev when changes are discarded", async () => {
    const user = userEvent.setup()
    const { router, onClose } = await mountOnForm()

    await user.type(titleInput(), " discarded")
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
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    await act(async () => {
      router.history.push("/form", {})
    })
    await screen.findByRole("dialog", { name: t("news:dialogs.edit.title") })
    expect(titleInput()).toHaveValue(initialData.title)
  })

  it("leaves immediately to /prev without asking when the form is untouched", async () => {
    const { router } = await mountOnForm()

    window.history.back()

    await waitFor(() => expect(router.state.location.pathname).toBe("/prev"))
    expect(
      screen.queryByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    ).not.toBeInTheDocument()
  })

  it("leaves immediately to /prev without asking after a successful save", async () => {
    const user = userEvent.setup()
    const patchSpy = vi.spyOn(api, "patch").mockResolvedValueOnce(makeAxiosResponse({}))
    const { router, onClose, onSuccess } = await mountOnForm()

    await user.type(titleInput(), " saved")
    await user.click(screen.getByRole("button", { name: t("common:buttons.save") }))

    await waitFor(() => expect(patchSpy).toHaveBeenCalledOnce())
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    window.history.back()

    await waitFor(() => expect(router.state.location.pathname).toBe("/prev"))
    expect(
      screen.queryByRole("dialog", { name: t("common:dialogs.unsavedChanges.title") })
    ).not.toBeInTheDocument()
  })

  it("stays on the form and asks nothing when back is pressed while saving", async () => {
    const user = userEvent.setup()
    let resolvePatch: (value: AxiosResponse<Record<string, never>>) => void = () => undefined
    const patchSpy = vi.spyOn(api, "patch").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve
        })
    )
    const { router } = await mountOnForm()

    try {
      await user.type(titleInput(), " saving")
      await user.click(screen.getByRole("button", { name: t("common:buttons.save") }))
      await waitFor(() => expect(patchSpy).toHaveBeenCalledOnce())
      expect(titleInput()).toBeDisabled()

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
        resolvePatch(makeAxiosResponse({}))
      })
    }
  })

  it("stays on an unchanged form that is saving, and forgets that back once it fails", async () => {
    const user = userEvent.setup()
    let rejectPatch: (reason: Error) => void = () => undefined
    const patchSpy = vi.spyOn(api, "patch").mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPatch = reject
        })
    )
    const { router, onClose } = await mountOnForm()

    await user.click(screen.getByRole("button", { name: t("common:buttons.save") }))
    await waitFor(() => expect(patchSpy).toHaveBeenCalledOnce())
    const popped = new Promise((resolve) =>
      window.addEventListener("popstate", resolve, { once: true })
    )
    window.history.back()
    await popped
    await waitFor(() => expect(window.location.pathname).toBe("/form"))
    expect(router.state.location.pathname).toBe("/form")

    const refusal = new Error("refused")
    await withExpectedConsole(
      "error",
      (args) => args[0] === refusal,
      () =>
        act(async () => {
          rejectPatch(refusal)
        })
    )
    await user.type(titleInput(), " again")
    await user.click(screen.getByRole("button", { name: t("common:buttons.cancel") }))
    await user.click(screen.getByRole("button", { name: t("common:buttons.discardChanges") }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(router.state.location.pathname).toBe("/form")
  })

  it("stays on the form and asks nothing when back is pressed while uploading an image", async () => {
    const user = userEvent.setup()
    let recordedSignal: AbortSignal | undefined
    const getSignal = () => recordedSignal
    const postSpy = vi.spyOn(api, "post").mockImplementationOnce((_url, _data, config) => {
      recordedSignal = config?.signal instanceof AbortSignal ? config.signal : undefined
      return new Promise<AxiosResponse<{ url: string }>>(() => undefined)
    })
    const { router, onClose } = await mountOnForm()

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!fileInput) throw new Error("Image input not found")
    fireEvent.change(fileInput, {
      target: { files: [new File([PNG_BYTES], "cover.png", { type: "image/png" })] },
    })
    await user.click(screen.getByRole("button", { name: t("common:buttons.save") }))
    await waitFor(() => expect(postSpy).toHaveBeenCalledOnce())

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
    expect(getSignal()?.aborted).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })
})
