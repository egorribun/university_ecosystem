import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { createInstance } from "i18next"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SearchDialog } from "@/components/search/SearchDialog"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"
import enCommon from "@/i18n/locales/en/common.json"
import ruCommon from "@/i18n/locales/ru/common.json"

const motionProps = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }))
vi.mock("framer-motion", async () => {
  const base = (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
  const motionDiv = base.m.div!
  return {
    ...base,
    m: {
      ...base.m,
      div: (props: Parameters<typeof motionDiv>[0]) => {
        motionProps.calls.push(props)
        return motionDiv(props)
      },
    },
  }
})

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

const RECENT_SEARCHES_KEY = "ue:recent-searches:user-1"
const signIn = (id = "user-1") =>
  useAuthStore.setState({ user: { id } as UserState, loading: false })
const clients: QueryClient[] = []

const response = {
  query: "physics",
  results: {
    news: [
      {
        id: "101",
        type: "news",
        title: "Physics news",
        summary: "New campus laboratory",
        score: 0.5,
        url: "/news/101",
      },
    ],
    events: [
      {
        id: "202",
        type: "events",
        title: "Physics seminar",
        summary: "",
        score: 0.9,
        url: "/events/202",
      },
    ],
  },
}

async function renderSearch(
  language = "en",
  subscribeOpenRequest?: (listener: () => void) => () => void
) {
  const i18n = createInstance()
  await i18n.init({
    lng: language,
    resources: { en: { common: enCommon }, ru: { common: ruCommon } },
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  clients.push(client)
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <SearchDialog subscribeOpenRequest={subscribeOpenRequest} />
        <Outlet />
      </>
    ),
  })
  const routes = ["/", "/news/$id", "/events/$id"].map((path) =>
    createRoute({ getParentRoute: () => rootRoute, path, component: () => null })
  )
  const router = createRouter({
    routeTree: rootRoute.addChildren(routes),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  })
  await router.load()
  const view = render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>
    </I18nextProvider>
  )
  return { ...view, router, client }
}

function openSearch() {
  fireEvent.keyDown(document, { key: "k", ctrlKey: true })
  return screen.getByRole("textbox")
}

async function showResults() {
  const input = openSearch()
  fireEvent.change(input, { target: { value: "physics" } })
  await screen.findByRole("button", { name: "Physics seminar" })
  return input
}

function press(input: HTMLElement, key: string) {
  const event = createEvent.keyDown(input, { key, cancelable: true })
  fireEvent(input, event)
  return event
}

const HIGHLIGHT_OPEN = "\u0000MARK_OPEN\u0000"
const HIGHLIGHT_CLOSE = "\u0000MARK_CLOSE\u0000"

async function showSearchSummary(summary: string) {
  apiGet.mockResolvedValue({
    data: {
      ...response,
      results: {
        ...response.results,
        news: [{ ...response.results.news[0], summary }],
      },
    },
  })
  await renderSearch()
  const htmlSetter = vi.spyOn(Element.prototype, "innerHTML", "set")
  await showResults()
  const result = screen.getByRole("button", { name: /^Physics news/u })
  const paragraphs = result.querySelectorAll("p")
  expect(paragraphs).toHaveLength(2)
  expect(htmlSetter).not.toHaveBeenCalled()
  return paragraphs.item(1)
}

describe("SearchDialog user behavior", () => {
  beforeEach(() => {
    signIn()
    localStorage.clear()
    motionProps.calls = []
    apiGet.mockReset().mockResolvedValue({ data: response })
  })

  afterEach(() => {
    cleanup()
    clients.splice(0).forEach((client) => client.clear())
    vi.useRealTimers()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it("announces arrow-key selection and clears the announcement when the query is cleared", async () => {
    await renderSearch()
    const input = await showResults()
    const status = screen.getByRole("status")
    expect(status).toHaveAttribute("aria-live", "polite")
    expect(status).toHaveAttribute("aria-atomic", "true")
    expect(status).toHaveTextContent("Results found: 2")

    press(input, "ArrowDown")
    expect(status).toHaveTextContent("Selected result: Physics seminar")
    press(input, "ArrowDown")
    expect(status).toHaveTextContent("Selected result: Physics news")
    press(input, "ArrowUp")
    expect(status).toHaveTextContent("Selected result: Physics seminar")

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
    expect(status).toBeEmptyDOMElement()
  })

  it.each([
    ["en", "Searching…", "Results found: 2"],
    ["ru", "Поиск…", "Найдено результатов: 2"],
  ])("announces an in-flight search in %s", async (language, announcement, completed) => {
    let settle: (value: { data: typeof response }) => void = () => {}
    apiGet.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve
      })
    )
    await renderSearch(language)
    fireEvent.change(openSearch(), { target: { value: "physics" } })
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(announcement))

    await act(async () => settle({ data: response }))
    await screen.findByRole("button", { name: "Physics seminar" })
    expect(screen.getByRole("status")).toHaveTextContent(completed)
  })

  it.each([
    ["en", "Results found: 0"],
    ["ru", "Найдено результатов: 0"],
  ])("announces a successful empty search in %s", async (language, announcement) => {
    apiGet.mockResolvedValue({ data: { query: "physics", results: {} } })
    await renderSearch(language)
    const input = openSearch()
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
    fireEvent.change(input, { target: { value: "physics" } })
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(announcement))
    fireEvent.change(input, { target: { value: "chemistry" } })
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
  })

  it.each([true, false])("honors reduced motion: %s", async (reduced) => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(prefers-reduced-motion: reduce)" && reduced,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    }))
    await renderSearch()
    openSearch()
    const dialog = motionProps.calls.filter((props) => props.role === "dialog").pop()
    const backdrop = motionProps.calls.filter((props) => props.role === "presentation").pop()
    expect(dialog).toBeDefined()
    expect(backdrop).toBeDefined()
    if (reduced) {
      expect(dialog?.initial).toBe(false)
      expect(backdrop?.initial).toBe(false)
      expect(dialog?.transition).toEqual({ duration: 0 })
      expect(backdrop?.transition).toEqual({ duration: 0 })
      expect(dialog?.exit).toEqual({ opacity: 0 })
    } else {
      expect(dialog?.initial).toEqual({ opacity: 0, scale: 0.95, y: -20 })
      expect(dialog?.transition).toMatchObject({ type: "spring" })
      expect(backdrop?.initial).toEqual({ opacity: 0 })
    }
  })

  it.each(['"physics"', '[{"query":"physics"}]', "[42]", "[null]", '["physics", {"query":"lab"}]'])(
    "ignores structurally invalid recent-search storage: %s",
    async (stored) => {
      localStorage.setItem(RECENT_SEARCHES_KEY, stored)
      await renderSearch()
      expect(openSearch()).toHaveValue("")
      expect(screen.getByRole("dialog", { name: "Search" })).toBeInTheDocument()
      expect(screen.getByText("Use the arrow keys to navigate")).toBeInTheDocument()
      expect(screen.queryByText("Recent searches")).not.toBeInTheDocument()
    }
  )

  it("announces a failed search instead of an empty result and retries on request", async () => {
    apiGet.mockRejectedValueOnce(new Error("Search unavailable"))
    await renderSearch()
    const input = openSearch()
    fireEvent.change(input, { target: { value: "physics" } })

    expect(await screen.findByRole("alert")).toHaveTextContent("An error occurred")
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(await screen.findByRole("button", { name: "Physics seminar" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    expect(apiGet).toHaveBeenCalledTimes(2)
  })

  it("does not select retained stale results after a failed refresh", async () => {
    const { client, router } = await renderSearch()
    const input = await showResults()
    press(input, "ArrowDown")
    apiGet.mockRejectedValue(new Error("Search unavailable"))

    await act(() => client.invalidateQueries({ queryKey: ["search", "physics"] }))
    expect(await screen.findByRole("alert")).toHaveTextContent("An error occurred")
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
    expect(press(input, "Enter").defaultPrevented).toBe(false)
    expect(router.state.location.pathname).toBe("/")
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("waits for the 200ms typing pause and sends only the latest eligible query", async () => {
    await renderSearch()
    vi.useFakeTimers()
    const input = openSearch()
    expect(apiGet).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: "p" } })
    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(apiGet).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: "ph" } })
    expect(screen.getByText("Use the arrow keys to navigate")).toBeInTheDocument()
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(199))
    expect(apiGet).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: "physics" } })
    await act(() => vi.advanceTimersByTimeAsync(199))
    expect(apiGet).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(apiGet).toHaveBeenCalledWith("/search", {
      params: { q: "physics", type: "all", limit: 8 },
    })
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByRole("button", { name: "Physics seminar" })).toBeInTheDocument()
  })

  it("does not submit a pending query after the dialog closes", async () => {
    await renderSearch()
    vi.useFakeTimers()
    fireEvent.change(openSearch(), { target: { value: "physics" } })
    fireEvent.keyDown(document, { key: "Escape" })
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(apiGet).not.toHaveBeenCalled()
    expect(openSearch()).toHaveValue("")
  })

  it("opens from the external toolbar request and unsubscribes on unmount", async () => {
    const unsubscribe = vi.fn()
    const subscribe = vi.fn<(listener: () => void) => () => void>().mockReturnValue(unsubscribe)
    const view = await renderSearch("en", subscribe)
    expect(subscribe).toHaveBeenCalledOnce()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    const openFromToolbar = subscribe.mock.calls[0]?.[0]
    expect(openFromToolbar).toBeTypeOf("function")
    act(() => openFromToolbar?.())
    expect(screen.getByRole("dialog", { name: "Search" })).toBeInTheDocument()
    view.unmount()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it("ignores an unmodified K and displays the Windows shortcut", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32")
    await renderSearch()
    fireEvent.keyDown(document, { key: "k" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    openSearch()
    expect(screen.getByText("Ctrl+K")).toBeInTheDocument()
    expect(screen.queryByText("⌘+K")).not.toBeInTheDocument()
  })

  it.each(["close", "unmount"])(
    "safely drains a queued focus frame after %s before the frame runs",
    async (interruption) => {
      const view = await renderSearch()
      vi.useFakeTimers()
      const input = openSearch()
      const focus = vi.spyOn(input, "focus")
      if (interruption === "close") {
        fireEvent.keyDown(document, { key: "Escape" })
      } else {
        view.unmount()
      }
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
      await act(() => vi.advanceTimersToNextFrame())
      expect(focus).not.toHaveBeenCalled()
    }
  )

  it.each([
    ["en", "Search", "Search the application", "Search…", "Clear search"],
    ["ru", "Поиск", "Поиск по приложению", "Поиск…", "Очистить поиск"],
  ])("shows the existing %s translations", async (language, title, label, placeholder, clear) => {
    await renderSearch(language)
    const input = openSearch()
    expect(screen.getByRole("dialog", { name: title })).toBeInTheDocument()
    expect(screen.getByRole("textbox", { name: label })).toHaveAttribute("placeholder", placeholder)
    fireEvent.change(input, { target: { value: "p" } })
    expect(screen.getByRole("button", { name: clear })).toBeInTheDocument()
  })

  it("prevents arrow-key scrolling and Enter submission only for the selected result", async () => {
    const { router } = await renderSearch()
    const input = await showResults()
    expect(press(input, "Enter").defaultPrevented).toBe(false)
    expect(router.state.location.pathname).toBe("/")
    expect(press(input, "ArrowDown").defaultPrevented).toBe(true)
    expect(press(input, "ArrowUp").defaultPrevented).toBe(true)
    expect(press(input, "Enter").defaultPrevented).toBe(false)
    press(input, "ArrowDown")
    expect(press(input, "Tab").defaultPrevented).toBe(true)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/")
    expect(press(input, "Enter").defaultPrevented).toBe(true)
    await waitFor(() => expect(router.state.location.pathname).toBe("/events/202"))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("keeps Tab focus inside the open dialog instead of leaving it for the page", async () => {
    await renderSearch()
    const input = await showResults()

    const tab = press(input, "Tab")
    expect(tab.defaultPrevented).toBe(true)
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement)
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true })
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement)
  })

  it("clears the active result after closing and reopening a cached search", async () => {
    const { router } = await renderSearch()
    const input = await showResults()
    press(input, "ArrowDown")
    press(input, "ArrowDown")
    fireEvent.keyDown(document, { key: "Escape" })
    fireEvent.change(openSearch(), { target: { value: "physics" } })
    await screen.findByRole("button", { name: "Physics seminar" })
    expect(press(screen.getByRole("textbox"), "Enter").defaultPrevented).toBe(false)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/")
  })

  it("clears the keyboard selection immediately when Clear search is pressed", async () => {
    const { router } = await renderSearch()
    const input = await showResults()
    vi.useFakeTimers()
    press(input, "ArrowDown")
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
    expect(input).toHaveValue("")
    expect(press(input, "Enter").defaultPrevented).toBe(false)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/")
    expect(localStorage.getItem(RECENT_SEARCHES_KEY)).toBeNull()
    await act(() => vi.advanceTimersByTimeAsync(201))
    expect(router.state.location.pathname).toBe("/")
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
    expect(screen.getByText("Use the arrow keys to navigate")).toBeInTheDocument()
  })

  it("cannot reselect a stale result while the cleared query is still debouncing", async () => {
    const { router } = await renderSearch()
    const input = await showResults()
    vi.useFakeTimers()
    press(input, "ArrowDown")
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
    press(input, "ArrowDown")
    expect(press(input, "Enter").defaultPrevented).toBe(false)
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(201))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/")
    expect(localStorage.getItem(RECENT_SEARCHES_KEY)).toBeNull()
  })

  it.each(["pointer", "keyboard"] as const)(
    "does not offer old results for %s selection during a new query",
    async (interaction) => {
      const { router } = await renderSearch()
      const input = await showResults()
      vi.useFakeTimers()
      apiGet.mockResolvedValue({
        data: {
          query: "chemistry",
          results: {
            news: [
              {
                id: "303",
                type: "news",
                title: "Chemistry workshop",
                score: 0.8,
                url: "/news/303",
              },
            ],
            events: [],
          },
        },
      })

      fireEvent.change(input, { target: { value: "chemistry" } })
      if (interaction === "pointer") {
        expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
      } else {
        expect(press(input, "ArrowDown").defaultPrevented).toBe(false)
        expect(press(input, "Enter").defaultPrevented).toBe(false)
      }
      expect(router.state.location.pathname).toBe("/")
      expect(localStorage.getItem(RECENT_SEARCHES_KEY)).toBeNull()

      await act(() => vi.advanceTimersByTimeAsync(200))
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(apiGet).toHaveBeenLastCalledWith("/search", {
        params: { q: "chemistry", type: "all", limit: 8 },
      })
      const result = screen.getByRole("button", { name: "Chemistry workshop" })
      if (interaction === "pointer") {
        fireEvent.click(result)
      } else {
        press(input, "ArrowDown")
        expect(press(input, "Enter").defaultPrevented).toBe(true)
      }
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(router.state.location.pathname).toBe("/news/303")
      expect(JSON.parse(localStorage.getItem(RECENT_SEARCHES_KEY) ?? "[]")).toEqual(["chemistry"])
    }
  )

  it("keeps a late old response out of the current keyboard selection", async () => {
    let resolveOld!: (value: { data: typeof response }) => void
    const oldResponse = new Promise<{ data: typeof response }>((resolve) => {
      resolveOld = resolve
    })
    const nextResponse = {
      ...response,
      query: "chemistry",
      results: {
        news: [
          {
            ...response.results.news[0],
            id: "303",
            title: "Chemistry workshop",
            summary: "",
            url: "/news/303",
          },
        ],
        events: [],
      },
    }
    apiGet.mockImplementation((_path: string, config: { params: { q: string } }) =>
      config.params.q === "physics" ? oldResponse : Promise.resolve({ data: nextResponse })
    )
    const { client, router } = await renderSearch()
    const input = openSearch()
    fireEvent.change(input, { target: { value: "physics" } })
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(1))
    fireEvent.change(input, { target: { value: "chemistry" } })
    const clear = screen.getByRole("button", { name: "Clear search" })
    clear.focus()
    expect(clear).toHaveFocus()
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
    await screen.findByRole("button", { name: "Chemistry workshop" })
    await act(async () => resolveOld({ data: response }))
    await waitFor(() =>
      expect(client.getQueryData(["search", "physics", "user-1"])).toEqual(response)
    )
    expect(screen.getByRole("button", { name: "Chemistry workshop" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
    input.focus()
    press(input, "ArrowDown")
    expect(press(input, "Enter").defaultPrevented).toBe(true)
    await waitFor(() => expect(router.state.location.pathname).toBe("/news/303"))
  })

  it("reuses cached results only when they match the visible query and clears them immediately", async () => {
    const nextResponse = {
      ...response,
      query: "chemistry",
      results: {
        news: [
          {
            ...response.results.news[0],
            id: "303",
            title: "Chemistry workshop",
            summary: "",
            url: "/news/303",
          },
        ],
        events: [],
      },
    }
    apiGet.mockImplementation((_path: string, config: { params: { q: string } }) =>
      Promise.resolve({ data: config.params.q === "physics" ? response : nextResponse })
    )
    await renderSearch()
    const input = await showResults()
    fireEvent.change(input, { target: { value: "chemistry" } })
    await screen.findByRole("button", { name: "Chemistry workshop" })
    fireEvent.change(input, { target: { value: "physics" } })
    expect(screen.queryByRole("button", { name: "Chemistry workshop" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
    await screen.findByRole("button", { name: "Physics seminar" })
    expect(apiGet.mock.calls.filter(([, config]) => config.params.q === "physics")).toHaveLength(1)
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
    expect(input).toHaveValue("")
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
    expect(press(input, "Enter").defaultPrevented).toBe(false)
  })

  it("clears an in-flight search without rendering its late response and keeps input focus", async () => {
    let resolveOld!: (value: { data: typeof response }) => void
    apiGet.mockReturnValue(
      new Promise((resolve) => {
        resolveOld = resolve
      })
    )
    await renderSearch()
    const input = openSearch()
    fireEvent.change(input, { target: { value: "physics" } })
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(1))
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Clear search" }))
    expect(input).toHaveValue("")
    expect(input).toHaveFocus()
    await act(async () => resolveOld({ data: response }))
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
    expect(press(input, "Enter").defaultPrevented).toBe(false)
  })

  it("starts a recent search without restoring the selection from before Clear", async () => {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(["physics"]))
    const { router } = await renderSearch()
    const input = await showResults()
    press(input, "ArrowDown")
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
    fireEvent.click(screen.getByRole("button", { name: "physics" }))
    await screen.findByRole("button", { name: "Physics seminar" })
    expect(press(input, "Enter").defaultPrevented).toBe(false)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/")
  })

  it("keeps keyboard navigation safe when a refresh removes the selected results", async () => {
    const { client, router } = await renderSearch()
    const input = await showResults()
    press(input, "ArrowDown")
    press(input, "ArrowDown")
    apiGet.mockResolvedValue({ data: { query: "physics", results: { news: [], events: [] } } })
    await act(() => client.invalidateQueries({ queryKey: ["search", "physics"] }))
    await screen.findByText("No matching results")
    expect(press(input, "ArrowUp").defaultPrevented).toBe(true)
    expect(press(input, "Enter").defaultPrevented).toBe(false)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(router.state.location.pathname).toBe("/")
  })

  it("moves the selection affordance through score-ordered results", async () => {
    await renderSearch()
    const input = await showResults()
    const event = screen.getByRole("button", { name: "Physics seminar" })
    const news = screen.getByRole("button", { name: "Physics news New campus laboratory" })
    const results = [...document.querySelectorAll("[data-search-item]")]
    expect(results).toEqual([event, news])
    expect(event.querySelectorAll("p")).toHaveLength(1)
    expect(news.querySelectorAll("p")).toHaveLength(2)
    expect(event.querySelector(".lucide-arrow-right")).toHaveClass("opacity-0")
    expect(news.querySelector(".lucide-arrow-right")).toHaveClass("opacity-0")
    press(input, "ArrowDown")
    expect(event.querySelector(".lucide-arrow-right")).toHaveClass("opacity-100")
    expect(news.querySelector(".lucide-arrow-right")).toHaveClass("opacity-0")
    press(input, "ArrowDown")
    expect(event.querySelector(".lucide-arrow-right")).toHaveClass("opacity-0")
    expect(news.querySelector(".lucide-arrow-right")).toHaveClass("opacity-100")
  })

  it("caps a new saved search at five entries and replays it on reopen", async () => {
    localStorage.setItem(
      RECENT_SEARCHES_KEY,
      JSON.stringify(["one", "two", "three", "four", "five"])
    )
    const { router } = await renderSearch()
    await showResults()
    fireEvent.click(screen.getByRole("button", { name: "Physics seminar" }))
    await waitFor(() => expect(router.state.location.pathname).toBe("/events/202"))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(RECENT_SEARCHES_KEY) ?? "null")).toEqual([
      "physics",
      "one",
      "two",
      "three",
      "four",
    ])
    openSearch()
    fireEvent.click(screen.getByRole("button", { name: "physics" }))
    expect(screen.getByRole("textbox")).toHaveValue("physics")
    await screen.findByRole("button", { name: "Physics seminar" })
  })

  it("replaces the loading indicator with the empty response message", async () => {
    let resolve: (value: { data: { query: string; results: object } }) => void = () => {}
    apiGet.mockReturnValue(
      new Promise((settle) => {
        resolve = settle
      })
    )
    await renderSearch()
    // The dialog is portalled to <body>.
    const container = document.body
    const input = openSearch()
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument()
    fireEvent.change(input, { target: { value: "unknown" } })
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(1))
    expect(container.querySelector(".animate-spin")).toBeInTheDocument()
    expect(container.querySelector(".animate-spin")).toHaveClass("motion-reduce:animate-none")
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    await act(async () =>
      resolve({ data: { query: "unknown", results: { news: [], events: [] } } })
    )
    await screen.findByText("No matching results")
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument()
  })

  it("renders a valid highlight pair while escaping all supplied text", async () => {
    const before = '<img src=x onerror="void 0"> Before & '
    const matched = "<strong>physics & lab</strong>"
    const after = " after <script>void 0</script>"
    const summary = await showSearchSummary(
      `${before}${HIGHLIGHT_OPEN}${matched}${HIGHLIGHT_CLOSE}${after}`
    )

    expect(summary.textContent).toBe(`${before}${matched}${after}`)
    const marks = summary.querySelectorAll("mark")
    expect(marks).toHaveLength(1)
    expect(marks.item(0)).toHaveTextContent(matched)
    expect(marks.item(0).childElementCount).toBe(0)
    expect(summary.querySelector("img, script, strong, [onerror]")).toBeNull()
    expect(summary.textContent).not.toContain(HIGHLIGHT_OPEN)
    expect(summary.textContent).not.toContain(HIGHLIGHT_CLOSE)
  })

  it("keeps raw HTML-like summaries as text rather than treating them as highlights", async () => {
    const supplied = '<mark>physics</mark> & <img src=x onerror="void 0">'
    const summary = await showSearchSummary(supplied)

    expect(summary.textContent).toBe(supplied)
    expect(summary.childElementCount).toBe(0)
  })

  it.each([
    ["unclosed", `${HIGHLIGHT_OPEN}physics <img src=x>`],
    ["orphan close", `physics${HIGHLIGHT_CLOSE}<script>void 0</script>`],
    ["nested", `${HIGHLIGHT_OPEN}outer${HIGHLIGHT_OPEN}inner${HIGHLIGHT_CLOSE}${HIGHLIGHT_CLOSE}`],
    ["unknown", "\u0000MARK_UNKNOWN\u0000physics <img src=x>"],
  ])("keeps %s highlight syntax as literal safe text", async (_kind, supplied) => {
    const summary = await showSearchSummary(supplied)

    expect(summary.textContent).toBe(supplied)
    expect(summary.childElementCount).toBe(0)
  })

  it("ignores Escape when defaultPrevented is already true", async () => {
    await renderSearch()
    openSearch()
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })
    escEvent.preventDefault()
    act(() => {
      document.dispatchEvent(escEvent)
    })

    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("does not query /search while signed out", async () => {
    useAuthStore.setState({ user: null, loading: false })
    await renderSearch()
    vi.useFakeTimers()
    const input = openSearch()
    fireEvent.change(input, { target: { value: "ab" } })
    await act(() => vi.advanceTimersByTimeAsync(250))

    expect(apiGet).not.toHaveBeenCalledWith("/search", expect.anything())
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it.each([
    ["Shift-modified", { key: "k", ctrlKey: true, shiftKey: true }],
    ["Alt-modified", { key: "k", ctrlKey: true, altKey: true }],
  ])("ignores a %s Ctrl+K shortcut when closed", async (_kind, init) => {
    await renderSearch()
    const event = createEvent.keyDown(document, { ...init, cancelable: true })
    fireEvent(document, event)

    expect(event.defaultPrevented).toBe(false)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("prevents the browser shortcut for repeated Ctrl+K when closed without opening", async () => {
    await renderSearch()
    const event = createEvent.keyDown(document, {
      key: "k",
      ctrlKey: true,
      repeat: true,
      cancelable: true,
    })
    fireEvent(document, event)

    expect(event.defaultPrevented).toBe(true)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("prevents the browser shortcut for repeated Ctrl+K while the dialog is open without closing", async () => {
    await renderSearch()
    openSearch()
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    const event = createEvent.keyDown(document, {
      key: "k",
      ctrlKey: true,
      repeat: true,
      cancelable: true,
    })
    fireEvent(document, event)

    expect(event.defaultPrevented).toBe(true)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })
})
