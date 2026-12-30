import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SearchDialog } from "@/components/search/SearchDialog"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import { saveRecentSearch } from "@/utils/recentSearches"

/**
 * Wiring contract: the search modal is role=dialog + aria-modal, so it
 * must contain focus with the shared useFocusTrap hook and hand focus back to
 * the opener on close. focus-trap is replaced here because jsdom has no layout
 * and the real library cannot find tabbable nodes in it.
 */
const focusTrap = vi.hoisted(() => ({
  containers: [] as HTMLElement[],
  options: [] as Array<Record<string, unknown>>,
  activate: vi.fn(),
  deactivate: vi.fn(),
}))

vi.mock("focus-trap", () => ({
  createFocusTrap: (container: HTMLElement, options: Record<string, unknown>) => {
    focusTrap.containers.push(container)
    focusTrap.options.push(options)
    return { activate: focusTrap.activate, deactivate: focusTrap.deactivate }
  },
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const apiGet = vi.hoisted(() => vi.fn())
vi.mock("@/api/client", () => ({ default: { get: apiGet } }))
// This file's contracts are about the server's answer. The sources the browser
// matches itself are covered by SearchDialog.local-sources.test.tsx.
vi.mock("@/components/search/useLocalSearch", () => ({
  useLocalSearch: () => ({
    groups: [],
    isPending: false,
    isPaused: false,
    isError: false,
    retry: () => {},
  }),
}))

function renderDialog(subscribeOpenRequest?: (listener: () => void) => () => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <SearchDialog subscribeOpenRequest={subscribeOpenRequest} />
    </QueryClientProvider>
  )
}

describe("SearchDialog focus containment", () => {
  const initialAuth = {
    user: useAuthStore.getState().user,
    loading: useAuthStore.getState().loading,
  }

  beforeEach(() => {
    focusTrap.containers.length = 0
    focusTrap.options.length = 0
    focusTrap.activate.mockReset()
    focusTrap.deactivate.mockReset()
    apiGet.mockReset()
    apiGet.mockResolvedValue({ data: { query: "", results: {} } })
    localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
    useAuthStore.setState(initialAuth)
  })

  it("activates a focus trap around the dialog panel while it is open", () => {
    renderDialog()
    fireEvent.keyDown(document, { key: "k", ctrlKey: true })

    const dialog = screen.getByRole("dialog")
    expect(focusTrap.activate).toHaveBeenCalledOnce()
    expect(focusTrap.containers.at(-1)).toBe(dialog)
    expect(focusTrap.options.at(-1)).toMatchObject({
      escapeDeactivates: false,
      returnFocusOnDeactivate: true,
    })
  })

  it("returns focus to the query after keyboard activation of Clear", async () => {
    const user = userEvent.setup()
    renderDialog()
    fireEvent.keyDown(document, { key: "k", ctrlKey: true })

    const input = screen.getByRole("textbox", { name: "common:search.inputLabel" })
    await waitFor(() => expect(input).toHaveFocus())
    await user.keyboard("x")
    await user.tab()
    expect(screen.getByRole("button", { name: "common:search.clear" })).toHaveFocus()
    await user.keyboard("{Enter}")

    expect(screen.queryByRole("button", { name: "common:search.clear" })).not.toBeInTheDocument()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(input).toHaveValue("")
    expect(input).toHaveFocus()
    await user.keyboard("y")
    expect(input).toHaveValue("y")
  })

  it("returns focus to the query after clicking a recent search", async () => {
    const user = userEvent.setup()
    useAuthStore.setState({
      user: { id: "user-1", role: "student" } as UserState,
      loading: false,
    })
    saveRecentSearch("user-1", "linear algebra")
    renderDialog()
    fireEvent.keyDown(document, { key: "k", ctrlKey: true })

    const input = screen.getByRole("textbox", { name: "common:search.inputLabel" })
    await waitFor(() => expect(input).toHaveFocus())
    const recentButton = await screen.findByRole("button", { name: "linear algebra" })
    await user.click(recentButton)

    expect(screen.queryByRole("button", { name: "linear algebra" })).not.toBeInTheDocument()
    expect(input).toHaveValue("linear algebra")
    expect(input).toHaveFocus()
  })

  it("returns focus to the query after clicking retry on a failed search", async () => {
    useAuthStore.setState({ user: { id: "reader-1" } as UserState, loading: false })
    const user = userEvent.setup()
    apiGet
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ data: { query: "algebra", results: {} } })
    renderDialog()
    fireEvent.keyDown(document, { key: "k", ctrlKey: true })

    const input = screen.getByRole("textbox", { name: "common:search.inputLabel" })
    await waitFor(() => expect(input).toHaveFocus())
    await user.paste("algebra")

    const retryButton = await screen.findByRole("button", { name: "common:errorBoundary.retry" })
    await user.click(retryButton)

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
    expect(apiGet).toHaveBeenCalledTimes(2)
    expect(input).toHaveFocus()
  })

  it("focuses the input when the external opener requests the dialog", async () => {
    const unsubscribe = vi.fn()
    const subscribe = vi.fn<NonNullable<Parameters<typeof renderDialog>[0]>>(() => unsubscribe)
    const view = renderDialog(subscribe)
    const [requestOpen] = subscribe.mock.calls[0]!
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    act(requestOpen)

    const input = screen.getByRole("textbox", { name: "common:search.inputLabel" })
    await waitFor(() => expect(input).toHaveFocus())
    view.unmount()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it("releases the trap when the dialog closes", () => {
    renderDialog()
    fireEvent.keyDown(document, { key: "k", ctrlKey: true })
    expect(focusTrap.deactivate).not.toHaveBeenCalled()

    fireEvent.keyDown(document, { key: "Escape" })

    expect(focusTrap.deactivate).toHaveBeenCalled()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("does not trap focus while the dialog is closed", () => {
    renderDialog()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(focusTrap.activate).not.toHaveBeenCalled()
  })
})
