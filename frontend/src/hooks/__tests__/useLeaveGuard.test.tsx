import { useState, type ReactElement } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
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

type Language = "en" | "ru"

const COPY: Record<
  Language,
  { title: string; description: string; keepEditing: string; discardChanges: string }
> = {
  en: {
    title: "Discard your changes?",
    description: "You have unsaved changes. Do you want to discard them?",
    keepEditing: "Keep editing",
    discardChanges: "Discard changes",
  },
  ru: {
    title: "Отменить изменения?",
    description: "Есть несохранённые изменения. Отменить их?",
    keepEditing: "Продолжить редактирование",
    discardChanges: "Отменить изменения",
  },
}

const testUser: User = {
  id: "user-1",
  email: "student@university.edu",
  is_active: true,
}

function FormPage(): ReactElement {
  const [open, setOpen] = useState(true)
  const [saving, setSaving] = useState(false)
  const [held, setHeld] = useState(0)
  const [note, setNote] = useState("")
  const [savedNote, setSavedNote] = useState("")
  const dirty = note !== savedNote

  const { requestClose, confirmation } = useDiscardConfirmation({
    open,
    dirty,
    saving,
    onCloseWhileSaving: () => setHeld((count) => count + 1),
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
      <output aria-label="Held leaves">{held}</output>
      <input aria-label="Note" value={note} onChange={(event) => setNote(event.target.value)} />
      <button
        type="button"
        onClick={() => {
          setSavedNote(note)
          setOpen(false)
        }}
      >
        Save
      </button>
      <button type="button" onClick={requestClose}>
        Cancel
      </button>
      <button type="button" onClick={() => setSaving(true)}>
        Start save
      </button>
      <button type="button" onClick={() => setSaving(false)}>
        Fail save
      </button>
      <Link<TestRouter, "/form", "/next"> to="/next">Go next</Link>
      <Link<TestRouter, "/form", "/form"> to="/form" search={{ tab: 2 }}>
        Search tab
      </Link>
      <Link<TestRouter, "/form", "/form"> to="/form" search={true} hash="section">
        Hash section
      </Link>
      {confirmation}
    </div>
  )
}

const rootRoute = createRootRoute({ component: Outlet })
const startRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/start",
  component: () => <div>Start page</div>,
})
const prevRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/prev",
  component: () => <div>Previous page</div>,
})
const formRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/form",
  validateSearch: (search: Record<string, unknown>): { tab?: number } =>
    typeof search.tab === "number" ? { tab: search.tab } : {},
  component: FormPage,
})
const nextRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/next",
  component: () => <div>Next page</div>,
})
const routeTree = rootRoute.addChildren([startRoute, prevRoute, formRoute, nextRoute])

function createTestRouter(history: ReturnType<typeof createBrowserHistory>) {
  return createRouter({ routeTree, history })
}

type TestRouter = ReturnType<typeof createTestRouter>

const noteInput = () => screen.getByRole("textbox", { name: "Note" })

function waitForPopstate(): Promise<void> {
  return new Promise((resolve) => {
    window.addEventListener("popstate", () => resolve(), { once: true })
  })
}

function dispatchBeforeUnload(): Event {
  const event = new Event("beforeunload", { cancelable: true })
  window.dispatchEvent(event)
  return event
}

async function typeNote(user: ReturnType<typeof userEvent.setup>, text: string) {
  const input = noteInput()
  await user.click(input)
  await user.type(input, text)
  expect(input).toHaveValue(text)
}

let previousUrl = ""
let previousState: unknown = null
let activeHistory: ReturnType<typeof createBrowserHistory> | undefined

interface MountOptions {
  language?: Language
  pathsBefore?: readonly ("/start" | "/prev")[]
  forwardPath?: "/next"
}

async function mountForm({
  language = "en",
  pathsBefore = ["/prev"],
  forwardPath,
}: MountOptions = {}) {
  const [initialPath, ...pushedBefore] = pathsBefore
  if (!initialPath) {
    throw new Error("pathsBefore must contain at least one path")
  }
  window.history.replaceState(null, "", initialPath)

  const history = createBrowserHistory()
  activeHistory = history
  const router = createTestRouter(history)

  await router.load()
  for (const path of pushedBefore) {
    router.history.push(path, {})
    history.flush()
  }
  router.history.push("/form", {})
  history.flush()

  if (forwardPath) {
    router.history.push(forwardPath, {})
    history.flush()
    const popped = waitForPopstate()
    window.history.back()
    await popped
    await waitFor(() => {
      expect(window.location.pathname).toBe("/form")
    })
  }
  await router.load()
  expect(router.state.location.pathname).toBe("/form")

  const i18n = createI18nInstance(language)
  const user = userEvent.setup()

  render(
    <I18nextProvider i18n={i18n}>
      <RouterProvider router={router} />
    </I18nextProvider>
  )

  await screen.findByRole("heading", { name: "Form page" })

  return { history, router, user }
}

describe("useDiscardConfirmation route leave guard", () => {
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

  it.each<Language>(["en", "ru"])(
    "asks with shared %s copy and keeps the form when navigating back with typed text",
    async (language) => {
      const copy = COPY[language]
      const { router, user } = await mountForm({ language })
      await typeNote(user, "draft")

      window.history.back()

      const dialog = await screen.findByRole("alertdialog", { name: copy.title })
      expect(dialog).toHaveAccessibleDescription(copy.description)
      const keepEditingButton = screen.getByRole("button", { name: copy.keepEditing })
      expect(screen.getByRole("button", { name: copy.discardChanges })).toBeInTheDocument()
      await waitFor(() => expect(keepEditingButton).toHaveFocus())
      await waitFor(() => {
        expect(window.location.pathname).toBe("/form")
        expect(router.state.location.pathname).toBe("/form")
      })
      expect(noteInput()).toHaveValue("draft")
    }
  )

  it("keeps typed text, stays on /form, and returns focus to the input on Keep editing", async () => {
    const { router, user } = await mountForm()
    await typeNote(user, "draft")

    window.history.back()
    await screen.findByRole("alertdialog", { name: COPY.en.title })

    await user.click(screen.getByRole("button", { name: COPY.en.keepEditing }))

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    await waitFor(() => {
      expect(window.location.pathname).toBe("/form")
      expect(router.state.location.pathname).toBe("/form")
    })
    expect(noteInput()).toHaveValue("draft")
    await waitFor(() => expect(noteInput()).toHaveFocus())
  })

  it("closes the form and navigates back to /prev on Discard changes", async () => {
    const { router, user } = await mountForm()
    await typeNote(user, "draft")

    window.history.back()
    await screen.findByRole("alertdialog", { name: COPY.en.title })

    await user.click(screen.getByRole("button", { name: COPY.en.discardChanges }))

    await waitFor(() => {
      expect(window.location.pathname).toBe("/prev")
      expect(router.state.location.pathname).toBe("/prev")
    })
    expect(await screen.findByText("Previous page")).toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(screen.queryByRole("textbox", { name: "Note" })).not.toBeInTheDocument()
  })

  it("asks on forward navigation and proceeds to /next on Discard changes", async () => {
    const { router, user } = await mountForm({ forwardPath: "/next" })
    await typeNote(user, "draft")

    window.history.forward()

    await screen.findByRole("alertdialog", { name: COPY.en.title })
    await waitFor(() => {
      expect(window.location.pathname).toBe("/form")
      expect(router.state.location.pathname).toBe("/form")
    })
    expect(noteInput()).toHaveValue("draft")

    await user.click(screen.getByRole("button", { name: COPY.en.discardChanges }))

    await waitFor(() => {
      expect(window.location.pathname).toBe("/next")
      expect(router.state.location.pathname).toBe("/next")
    })
    expect(await screen.findByText("Next page")).toBeInTheDocument()
    expect(screen.queryByRole("textbox", { name: "Note" })).not.toBeInTheDocument()
  })

  it("asks on an in-app Link push and navigates to /next on Discard changes", async () => {
    const { router, user } = await mountForm()
    await typeNote(user, "draft")

    await user.click(screen.getByRole("link", { name: "Go next" }))

    await screen.findByRole("alertdialog", { name: COPY.en.title })
    expect(window.location.pathname).toBe("/form")
    expect(router.state.location.pathname).toBe("/form")
    expect(noteInput()).toHaveValue("draft")

    await user.click(screen.getByRole("button", { name: COPY.en.discardChanges }))

    await waitFor(() => {
      expect(window.location.pathname).toBe("/next")
      expect(router.state.location.pathname).toBe("/next")
    })
    expect(await screen.findByText("Next page")).toBeInTheDocument()
    expect(screen.queryByRole("textbox", { name: "Note" })).not.toBeInTheDocument()
  })

  it("asks on replace navigation and keeps the same history index on Discard changes", async () => {
    const { history, router, user } = await mountForm()
    await typeNote(user, "draft")
    const indexBefore = history.location.state.__TSR_index
    const lengthBefore = window.history.length

    act(() => {
      router.history.replace("/next", {})
    })

    await screen.findByRole("alertdialog", { name: COPY.en.title })
    expect(window.location.pathname).toBe("/form")
    expect(router.state.location.pathname).toBe("/form")
    expect(noteInput()).toHaveValue("draft")

    await user.click(screen.getByRole("button", { name: COPY.en.discardChanges }))

    await waitFor(() => {
      expect(window.location.pathname).toBe("/next")
      expect(router.state.location.pathname).toBe("/next")
    })
    history.flush()
    expect(await screen.findByText("Next page")).toBeInTheDocument()
    expect(screen.queryByRole("textbox", { name: "Note" })).not.toBeInTheDocument()
    expect(history.location.state.__TSR_index).toBe(indexBefore)
    expect(window.history.length).toBe(lengthBefore)
  })

  it("allows search-only and hash-only navigations without asking", async () => {
    const { history, user } = await mountForm()
    await typeNote(user, "draft")

    await user.click(screen.getByRole("link", { name: "Search tab" }))

    await waitFor(() => expect(window.location.search).toBe("?tab=2"))
    history.flush()
    expect(window.location.pathname).toBe("/form")
    expect(window.location.hash).toBe("")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(noteInput()).toHaveValue("draft")

    await user.click(screen.getByRole("link", { name: "Hash section" }))

    await waitFor(() => expect(window.location.hash).toBe("#section"))
    history.flush()
    expect(window.location.pathname).toBe("/form")
    expect(window.location.search).toBe("?tab=2")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(noteInput()).toHaveValue("draft")
  })

  it.each(["lesson=uuid-7", "group=g-2&lesson=uuid-7"])(
    "asks before a link to another record on the same page (?%s), as the search dialog sends",
    async (query) => {
      const { history, router, user } = await mountForm()
      await typeNote(user, "draft")

      act(() => {
        void router.navigate({ href: `/form?${query}` })
      })

      await screen.findByRole("alertdialog", { name: COPY.en.title })
      expect(window.location.search).toBe("")
      expect(noteInput()).toHaveValue("draft")

      await user.click(screen.getByRole("button", { name: COPY.en.discardChanges }))
      await screen.findByText("Form closed")
      history.flush()
      await waitFor(() => expect(window.location.search).toBe(`?${query}`))
    }
  )

  it("does not ask when the page drops the record parameters it has used", async () => {
    const { history, router, user } = await mountForm()
    act(() => {
      router.history.push("/form?lesson=uuid-7&group=g-2", {}, { ignoreBlocker: true })
    })
    history.flush()
    await typeNote(user, "draft")

    act(() => {
      router.history.replace("/form?lesson=uuid-7", {})
    })
    history.flush()
    act(() => {
      router.history.replace("/form", {})
    })
    history.flush()

    await waitFor(() => expect(window.location.search).toBe(""))
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(noteInput()).toHaveValue("draft")
  })

  it("keeps URL and rendered route on /form after two quick backs and Keep editing", async () => {
    const { router, user } = await mountForm({ pathsBefore: ["/start", "/prev"] })
    await typeNote(user, "draft")

    window.history.back()
    window.history.back()

    await screen.findByRole("alertdialog", { name: COPY.en.title })
    await user.click(screen.getByRole("button", { name: COPY.en.keepEditing }))

    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
      expect(window.location.pathname).toBe("/form")
      expect(router.state.location.pathname).toBe("/form")
      expect(screen.getByRole("heading", { name: "Form page" })).toBeInTheDocument()
      expect(noteInput()).toHaveValue("draft")
    })
  })

  it("keeps a single alertdialog and stays on /form when back fires while the question is open", async () => {
    const { router, user } = await mountForm()
    await typeNote(user, "draft")

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1)

    await act(async () => {
      const popped = waitForPopstate()
      window.history.back()
      await popped
    })

    await waitFor(() => {
      expect(window.location.pathname).toBe("/form")
      expect(router.state.location.pathname).toBe("/form")
    })
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1)
    expect(screen.queryByText("Previous page")).not.toBeInTheDocument()
    expect(noteInput()).toHaveValue("draft")
  })

  it("leaves an untouched form immediately and does not prevent beforeunload", async () => {
    const { router } = await mountForm()

    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    window.history.back()

    await waitFor(() => {
      expect(window.location.pathname).toBe("/prev")
      expect(router.state.location.pathname).toBe("/prev")
    })
    expect(await screen.findByText("Previous page")).toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("prevents beforeunload while the form has unsaved text", async () => {
    const { user } = await mountForm()
    await typeNote(user, "draft")

    expect(dispatchBeforeUnload().defaultPrevented).toBe(true)
  })

  it("leaves immediately and stops preventing beforeunload after saving", async () => {
    const { router, user } = await mountForm()
    await typeNote(user, "saved draft")

    await user.click(screen.getByRole("button", { name: "Save" }))

    expect(await screen.findByText("Form closed")).toBeInTheDocument()
    expect(screen.queryByRole("textbox", { name: "Note" })).not.toBeInTheDocument()
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    window.history.back()

    await waitFor(() => {
      expect(window.location.pathname).toBe("/prev")
      expect(router.state.location.pathname).toBe("/prev")
    })
    expect(await screen.findByText("Previous page")).toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("leaves immediately and does not prevent beforeunload when signed out", async () => {
    const { router, user } = await mountForm()
    await typeNote(user, "draft")

    act(() => {
      useAuthStore.setState({ user: null })
    })

    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    window.history.back()

    await waitFor(() => {
      expect(window.location.pathname).toBe("/prev")
      expect(router.state.location.pathname).toBe("/prev")
    })
    expect(await screen.findByText("Previous page")).toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("stays on the form and asks nothing while a save runs", async () => {
    const { router, user } = await mountForm()
    await typeNote(user, "draft")
    await user.click(screen.getByRole("button", { name: "Start save" }))

    // A reload would lose the text of a save that then fails, so the browser still asks.
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true)

    await act(async () => {
      const popped = waitForPopstate()
      window.history.back()
      await popped
    })
    await waitFor(() => expect(window.location.pathname).toBe("/form"))
    await user.click(screen.getByRole("link", { name: "Go next" }))

    expect(router.state.location.pathname).toBe("/form")
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
    expect(noteInput()).toHaveValue("draft")
    expect(screen.getByRole("status", { name: "Held leaves" })).toHaveTextContent("2")
  })

  it("forgets a leave held during a save that then failed", async () => {
    const { router, user } = await mountForm()
    await typeNote(user, "draft")
    await user.click(screen.getByRole("button", { name: "Start save" }))
    await user.click(screen.getByRole("link", { name: "Go next" }))
    await user.click(screen.getByRole("button", { name: "Fail save" }))
    expect(noteInput()).toHaveValue("draft")

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await user.click(screen.getByRole("button", { name: COPY.en.discardChanges }))

    expect(await screen.findByText("Form closed")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/form")
  })

  it("forgets a leave started in the same update as a save that then failed", async () => {
    const { router, user } = await mountForm()
    await typeNote(user, "draft")
    const goNext = screen.getByRole("link", { name: "Go next" })
    const startSave = screen.getByRole("button", { name: "Start save" })

    act(() => {
      fireEvent.click(goNext)
      fireEvent.click(startSave)
    })
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Fail save" }))
    expect(noteInput()).toHaveValue("draft")

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await user.click(screen.getByRole("button", { name: COPY.en.discardChanges }))

    expect(await screen.findByText("Form closed")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/form")
    expect(window.location.pathname).toBe("/form")
  })
})
