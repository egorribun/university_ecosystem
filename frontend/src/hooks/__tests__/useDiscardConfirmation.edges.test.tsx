import { useState, type ReactElement, type ReactNode } from "react"
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type FocusTrapModule = typeof import("focus-trap")

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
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

import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"
import { createI18nInstance } from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const COPY = {
  title: "Discard your changes?",
  keepEditing: "Keep editing",
  discardChanges: "Discard changes",
}

const testUser: User = {
  id: "user-1",
  email: "student@university.edu",
  is_active: true,
}

interface FormPageProps {
  dirty: boolean
  saving?: boolean
  onCloseWhileSaving?: () => void
}

function FormPage({ dirty, saving = false, onCloseWhileSaving }: FormPageProps): ReactElement {
  const [open, setOpen] = useState(true)

  const { requestClose, confirmation } = useDiscardConfirmation({
    open,
    dirty,
    saving,
    ...(onCloseWhileSaving ? { onCloseWhileSaving } : {}),
    onClose: () => setOpen(false),
  })

  if (!open) {
    return (
      <>
        <div>Form closed</div>
        {confirmation}
      </>
    )
  }

  return (
    <div>
      <h1>Form page</h1>
      <button type="button" onClick={requestClose}>
        Cancel
      </button>
      <button type="button" onClick={() => setOpen(false)}>
        Close externally
      </button>
      <Link<TestRouter, "/form", "/next"> to="/next">Go next</Link>
      {confirmation}
    </div>
  )
}

function createTestRouter(history: ReturnType<typeof createBrowserHistory>, props: FormPageProps) {
  const rootRoute = createRootRoute({ component: Outlet })
  const prevRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/prev",
    component: () => <div>Previous page</div>,
  })
  const formRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/form",
    component: () => <FormPage {...props} />,
  })
  const nextRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/next",
    component: () => <div>Next page</div>,
  })
  const routeTree = rootRoute.addChildren([prevRoute, formRoute, nextRoute])
  return createRouter({ routeTree, history })
}

type TestRouter = ReturnType<typeof createTestRouter>

function dispatchBeforeUnload(): Event {
  const event = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(event)
  return event
}

let previousUrl = ""
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | undefined

async function mountForm(props: FormPageProps) {
  window.history.replaceState(null, "", "/prev")

  const history = createBrowserHistory()
  activeHistory = history
  const router = createTestRouter(history, props)

  await router.load()
  router.history.push("/form", {})
  history.flush()
  await router.load()
  expect(router.state.location.pathname).toBe("/form")

  const i18n = createI18nInstance("en")
  const user = userEvent.setup()

  render(
    <I18nextProvider i18n={i18n}>
      <RouterProvider router={router} />
    </I18nextProvider>
  )

  await screen.findByRole("heading", { name: "Form page" })

  return { router, user }
}

describe("useDiscardConfirmation edges", () => {
  beforeEach(() => {
    previousUrl = window.location.pathname + window.location.search + window.location.hash
    previousState = window.history.state
    activeHistory = undefined
    useAuthStore.setState({ user: testUser })
  })

  afterEach(() => {
    cleanup()
    activeHistory?.destroy()
    activeHistory = undefined
    window.history.replaceState(previousState, "", previousUrl)
    useAuthStore.setState({ user: null })
  })

  it("forgets a cancelled route leave so discarding later only closes the form", async () => {
    const { router, user } = await mountForm({ dirty: true })

    await user.click(screen.getByRole("link", { name: "Go next" }))
    await screen.findByRole("alertdialog", { name: COPY.title })
    await user.click(screen.getByRole("button", { name: COPY.keepEditing }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(window.location.pathname).toBe("/form")
    expect(router.state.location.pathname).toBe("/form")

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await screen.findByRole("alertdialog", { name: COPY.title })
    await user.click(screen.getByRole("button", { name: COPY.discardChanges }))

    expect(await screen.findByText("Form closed")).toBeInTheDocument()
    expect(window.location.pathname).toBe("/form")
    expect(router.state.location.pathname).toBe("/form")
  })

  it("does not guard navigation or beforeunload when a dirty form is closed", async () => {
    const { router, user } = await mountForm({ dirty: true })

    await user.click(screen.getByRole("button", { name: "Close externally" }))
    expect(await screen.findByText("Form closed")).toBeInTheDocument()
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    window.history.back()

    await waitFor(() => {
      expect(window.location.pathname).toBe("/prev")
      expect(router.state.location.pathname).toBe("/prev")
    })
    expect(await screen.findByText("Previous page")).toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("guards navigation and beforeunload while a clean form is saving", async () => {
    const onCloseWhileSaving = vi.fn()
    const { router, user } = await mountForm({
      dirty: false,
      saving: true,
      onCloseWhileSaving,
    })

    expect(dispatchBeforeUnload().defaultPrevented).toBe(true)

    await user.click(screen.getByRole("link", { name: "Go next" }))

    expect(window.location.pathname).toBe("/form")
    expect(router.state.location.pathname).toBe("/form")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Form page" })).toBeInTheDocument()
    expect(onCloseWhileSaving).toHaveBeenCalledOnce()
  })

  it("drops a blocked route leave without throwing when onCloseWhileSaving is omitted", async () => {
    const { router, user } = await mountForm({ dirty: false, saving: true })

    await user.click(screen.getByRole("link", { name: "Go next" }))

    expect(window.location.pathname).toBe("/form")
    expect(router.state.location.pathname).toBe("/form")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("reports whether the confirmation question is open via asking", () => {
    const onClose = vi.fn()
    const i18n = createI18nInstance("en")
    const wrapper = ({ children }: { children: ReactNode }) => (
      <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
    )
    const { result, rerender } = renderHook(
      ({ open }: { open: boolean }) => useDiscardConfirmation({ open, dirty: true, onClose }),
      { initialProps: { open: true }, wrapper }
    )

    expect(result.current.asking).toBe(false)

    act(() => result.current.requestClose())
    expect(result.current.asking).toBe(true)

    act(() => result.current.requestClose())
    expect(result.current.asking).toBe(false)

    act(() => result.current.requestClose())
    expect(result.current.asking).toBe(true)

    rerender({ open: false })
    expect(result.current.asking).toBe(false)
  })
})
