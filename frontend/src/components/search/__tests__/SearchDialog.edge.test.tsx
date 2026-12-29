import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { renderToStaticMarkup } from "react-dom/server"
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import compiledCss from "@/styles/tailwind.css?inline"
import enCommon from "@/i18n/locales/en/common.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const navigateMock = vi.hoisted(() => vi.fn())
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
}))

const apiGetMock = vi.hoisted(() => vi.fn())
vi.mock("@/api/client", () => ({ default: { get: apiGetMock } }))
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

import { SearchDialog } from "@/components/search/SearchDialog"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const HIGHLIGHT_OPEN = "\u0000MARK_OPEN\u0000"
const HIGHLIGHT_CLOSE = "\u0000MARK_CLOSE\u0000"
const RECENT_KEY = "ue:recent-searches:user-1"
const SHARED_RECENT_KEY = "ue:recent-searches"

const TEST_USER: User = {
  id: "user-1",
  email: "student@university.edu",
  full_name: "Test Student",
  is_active: true,
  role: "student",
}

const SAMPLE_RESPONSE = {
  query: "physics",
  results: {
    news: [
      {
        id: "n1",
        type: "news" as const,
        title: "Physics news",
        summary: "New campus laboratory",
        score: 0.5,
        url: "/news/n1",
      },
    ],
    events: [
      {
        id: "e1",
        type: "events" as const,
        title: "Physics seminar",
        summary: "",
        score: 0.9,
        url: "/events/e1",
      },
    ],
  },
}

const activeClients: QueryClient[] = []

const I18N_RESOURCES = {
  en: { common: enCommon },
}

function renderSearchDialog(subscribeOpenRequest?: (listener: () => void) => () => void) {
  const i18n = createLazyI18n(I18N_RESOURCES)
  const client = new QueryClient()
  activeClients.push(client)
  const view = render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <SearchDialog subscribeOpenRequest={subscribeOpenRequest} />
      </QueryClientProvider>
    </I18nextProvider>
  )
  return { ...view, client, i18n }
}

function openSearch() {
  fireEvent.keyDown(document, { key: "k", ctrlKey: true })
  return screen.getByRole("textbox")
}

beforeEach(() => {
  useAuthStore.setState({ user: TEST_USER, loading: false })
  apiGetMock.mockReset().mockResolvedValue({ data: SAMPLE_RESPONSE })
  navigateMock.mockReset()
  localStorage.clear()
  onlineManager.setOnline(true)
})

afterEach(() => {
  onlineManager.setOnline(true)
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe("SearchDialog edge behaviors", () => {
  it("loads the common namespace lazily and wires accessible dialog name and description", () => {
    renderSearchDialog()
    openSearch()

    const dialog = screen.getByRole("dialog", { name: "Search" })
    expect(dialog).toHaveAccessibleDescription("Search the application")
    expect(screen.getByRole("textbox", { name: "Search the application" })).toHaveAttribute(
      "placeholder",
      "Search…"
    )
  })

  it("keeps raw text when a closing sentinel precedes a highlight pair or repeats within a segment", async () => {
    const closeBeforeOpen = `bad${HIGHLIGHT_CLOSE} ${HIGHLIGHT_OPEN}physics${HIGHLIGHT_CLOSE} end`
    const extraCloseInSegment = `pre ${HIGHLIGHT_OPEN}physics${HIGHLIGHT_CLOSE} mid ${HIGHLIGHT_CLOSE} post`

    apiGetMock.mockResolvedValueOnce({
      data: {
        query: "physics",
        results: {
          news: [
            {
              id: "n1",
              type: "news",
              title: "Leading close",
              summary: closeBeforeOpen,
              score: 0.9,
              url: "/news/n1",
            },
            {
              id: "n2",
              type: "news",
              title: "Duplicate close",
              summary: extraCloseInSegment,
              score: 0.8,
              url: "/news/n2",
            },
          ],
          events: [],
        },
      },
    })

    renderSearchDialog()
    const input = openSearch()
    fireEvent.change(input, { target: { value: "physics" } })

    const firstButton = await screen.findByRole("button", { name: /^Leading close/u })
    const secondButton = screen.getByRole("button", { name: /^Duplicate close/u })

    const firstSummary = firstButton.querySelectorAll("p").item(1)
    expect(firstSummary.querySelectorAll("mark")).toHaveLength(0)
    expect(firstSummary.textContent).toBe(closeBeforeOpen)

    const secondSummary = secondButton.querySelectorAll("p").item(1)
    expect(secondSummary.querySelectorAll("mark")).toHaveLength(0)
    expect(secondSummary.textContent).toBe(extraCloseInSegment)
  })

  it("defers reading recent searches until open and clears legacy storage on open", () => {
    localStorage.setItem(SHARED_RECENT_KEY, JSON.stringify(["legacy"]))
    renderSearchDialog()

    // While closed, recent-search storage (including legacy cleanup) is untouched.
    expect(localStorage.getItem(SHARED_RECENT_KEY)).not.toBeNull()

    openSearch()

    expect(screen.queryByText("Recent searches")).not.toBeInTheDocument()
    expect(localStorage.getItem(SHARED_RECENT_KEY)).toBeNull()
    expect(screen.getByText("Use the arrow keys to navigate")).toBeInTheDocument()
  })

  it("replaces visible recent searches immediately when the signed-in account changes while open", () => {
    localStorage.setItem(RECENT_KEY, JSON.stringify(["user-1 secret query"]))
    localStorage.setItem("ue:recent-searches:user-2", JSON.stringify(["user-2 public query"]))

    renderSearchDialog()
    openSearch()

    expect(screen.getByRole("button", { name: "user-1 secret query" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "user-2 public query" })).not.toBeInTheDocument()

    act(() => {
      useAuthStore.setState({
        user: { ...TEST_USER, id: "user-2", email: "user2@university.edu" },
        loading: false,
      })
    })

    expect(screen.queryByRole("button", { name: "user-1 secret query" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "user-2 public query" })).toBeInTheDocument()

    act(() => {
      useAuthStore.setState({ user: null, loading: false })
    })

    expect(screen.queryByRole("button", { name: "user-2 public query" })).not.toBeInTheDocument()
  })

  it("does not send search requests while the dialog is closed even if the search query is invalidated", async () => {
    vi.useFakeTimers()
    const { client } = renderSearchDialog()
    const input = openSearch()
    fireEvent.change(input, { target: { value: "physics" } })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350)
    })
    expect(apiGetMock).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["search"] })
    })
    expect(apiGetMock).toHaveBeenCalledTimes(1)
  })

  it("renders safely during SSR when global navigator is undefined", () => {
    vi.stubGlobal("navigator", undefined)
    const i18n = createLazyI18n(I18N_RESOURCES)
    const client = new QueryClient()
    activeClients.push(client)

    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <SearchDialog />
        </QueryClientProvider>
      </I18nextProvider>
    )

    expect(markup).toBe("")
  })

  it("prevents default on Escape while open and resubscribes when subscribeOpenRequest changes", () => {
    const unsubscribeFirst = vi.fn()
    const subscribeFirst = vi.fn<() => () => void>(() => unsubscribeFirst)
    const unsubscribeSecond = vi.fn()
    let openSecond!: () => void
    const subscribeSecond = vi.fn<(listener: () => void) => () => void>((listener) => {
      openSecond = listener
      return unsubscribeSecond
    })

    const i18n = createLazyI18n(I18N_RESOURCES)
    const client = new QueryClient()
    activeClients.push(client)

    const { rerender, unmount } = render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <SearchDialog subscribeOpenRequest={subscribeFirst} />
        </QueryClientProvider>
      </I18nextProvider>
    )

    expect(subscribeFirst).toHaveBeenCalledOnce()

    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <SearchDialog subscribeOpenRequest={subscribeSecond} />
        </QueryClientProvider>
      </I18nextProvider>
    )

    expect(unsubscribeFirst).toHaveBeenCalledOnce()
    expect(subscribeSecond).toHaveBeenCalledOnce()

    act(() => openSecond())
    expect(screen.getByRole("dialog", { name: "Search" })).toBeInTheDocument()

    const escEvent = createEvent.keyDown(document, { key: "Escape", cancelable: true })
    fireEvent(document, escEvent)
    expect(escEvent.defaultPrevented).toBe(true)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    unmount()
    expect(unsubscribeSecond).toHaveBeenCalledOnce()
  })

  it("resets active selection to none on close so reopening via a recent search selects no item", async () => {
    localStorage.setItem(RECENT_KEY, JSON.stringify(["physics"]))
    renderSearchDialog()

    const firstInput = openSearch()
    fireEvent.click(screen.getByRole("button", { name: "physics" }))
    await screen.findByRole("button", { name: "Physics seminar" })

    fireEvent.keyDown(firstInput, { key: "ArrowDown" })
    expect(screen.getByRole("status")).toHaveTextContent("Physics seminar")

    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    openSearch()
    fireEvent.click(screen.getByRole("button", { name: "physics" }))
    await screen.findByRole("button", { name: "Physics seminar" })

    expect(screen.getByRole("status")).toHaveTextContent("Results found: 2")

    const enterEvent = createEvent.keyDown(screen.getByRole("textbox"), {
      key: "Enter",
      cancelable: true,
    })
    fireEvent(screen.getByRole("textbox"), enterEvent)
    expect(enterEvent.defaultPrevented).toBe(false)
    expect(navigateMock).not.toHaveBeenCalled()
    expect(screen.getByRole("dialog", { name: "Search" })).toBeInTheDocument()
  })

  it("says that nothing was searched when a query is paused offline without data", async () => {
    onlineManager.setOnline(false)
    vi.useFakeTimers()
    renderSearchDialog()

    const input = openSearch()
    fireEvent.change(input, { target: { value: "physics" } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })

    expect(apiGetMock).not.toHaveBeenCalled()
    const note = "No connection: news, events and chats were not searched."
    expect(screen.getByRole("status")).toHaveTextContent(note)
    expect(screen.getAllByText(note)).toHaveLength(2)
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
  })

  it("pauses offline without calling /search when the query client defaults to offlineFirst", async () => {
    onlineManager.setOnline(false)
    vi.useFakeTimers()
    apiGetMock.mockRejectedValue(new Error("Network unavailable"))
    const i18n = createLazyI18n(I18N_RESOURCES)
    const client = new QueryClient({
      defaultOptions: { queries: { networkMode: "offlineFirst", retry: false } },
    })
    activeClients.push(client)

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <SearchDialog />
        </QueryClientProvider>
      </I18nextProvider>
    )

    try {
      const input = openSearch()
      fireEvent.change(input, { target: { value: "physics" } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250)
      })

      expect(apiGetMock).not.toHaveBeenCalledWith("/search", expect.any(Object))
      expect(screen.getByRole("status")).toHaveTextContent(enCommon.search.offline)
      expect(screen.getAllByText(enCommon.search.offline)).toHaveLength(2)
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    } finally {
      unmount()
      client.clear()
    }
  })

  it("labels the loading indicator and shows empty state when no items match", async () => {
    let resolveSearch!: (value: { data: { query: string; results: object } }) => void
    apiGetMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSearch = resolve
      })
    )

    renderSearchDialog()
    const input = openSearch()
    fireEvent.change(input, { target: { value: "nothing" } })

    await waitFor(() => expect(apiGetMock).toHaveBeenCalledOnce())
    const busyIndicator = screen.getByRole("dialog").querySelector('[aria-busy="true"]')
    expect(busyIndicator).not.toBeNull()
    expect(busyIndicator).toHaveAttribute("aria-label", "Searching…")

    await act(async () => {
      resolveSearch({ data: { query: "nothing", results: { news: [], events: [] } } })
    })

    expect(await screen.findByText("No matching results")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Physics seminar" })).not.toBeInTheDocument()
  })

  it("visually distinguishes the active search result from inactive rows", async () => {
    const style = document.createElement("style")
    style.textContent = compiledCss
    document.head.append(style)

    try {
      renderSearchDialog()
      const input = openSearch()
      fireEvent.change(input, { target: { value: "physics" } })

      const eventItem = await screen.findByRole("button", { name: "Physics seminar" })
      const newsItem = screen.getByRole("button", { name: "Physics news New campus laboratory" })

      const inactiveColor = getComputedStyle(eventItem).color
      expect(inactiveColor).toBe(getComputedStyle(newsItem).color)

      fireEvent.keyDown(input, { key: "ArrowDown" })
      const activeColor = getComputedStyle(eventItem).color
      expect(activeColor).not.toBe(inactiveColor)
      expect(getComputedStyle(newsItem).color).toBe(inactiveColor)
    } finally {
      style.remove()
    }
  })
})
