import { Profiler } from "react"
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { renderToStaticMarkup } from "react-dom/server"
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import i18next, { type BackendModule } from "i18next"
import { I18nextProvider, initReactI18next } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import compiledCss from "@/styles/tailwind.css?inline"
import enCommon from "@/i18n/locales/en/common.json"

const motionCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>)

vi.mock("framer-motion", async () => {
  const base = (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
  const baseDiv = base.m.div!
  return {
    ...base,
    m: {
      ...base.m,
      div: (props: Parameters<typeof baseDiv>[0]) => {
        motionCalls.push(props)
        return baseDiv(props)
      },
    },
  }
})

const navigateMock = vi.hoisted(() => vi.fn())
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
}))

const apiGetMock = vi.hoisted(() => vi.fn())
vi.mock("@/api/client", () => ({ default: { get: apiGetMock } }))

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

function createLazyI18n() {
  const backend: BackendModule = {
    type: "backend",
    init() {},
    read(language, namespace, callback) {
      if (language === "en" && namespace === "common") {
        callback(null, enCommon)
      } else {
        callback(new Error(`Missing namespace ${language}/${namespace}`), false)
      }
    },
  }
  const instance = i18next.createInstance()
  void instance
    .use(backend)
    .use(initReactI18next)
    .init({
      lng: "en",
      fallbackLng: false,
      ns: [],
      defaultNS: false,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
  return instance
}

function renderSearchDialog(subscribeOpenRequest?: (listener: () => void) => () => void) {
  const i18n = createLazyI18n()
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

function stubReducedMotion(reduced: boolean) {
  const original = window.matchMedia
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: reduced && query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    }),
  })
  return () => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: original,
    })
  }
}

beforeEach(() => {
  useAuthStore.setState({ user: TEST_USER, loading: false })
  motionCalls.length = 0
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

  it("keys consecutive highlight marks by source offset so surviving marks keep DOM identity across updates", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const firstSummary = `${HIGHLIGHT_OPEN}aa${HIGHLIGHT_CLOSE}${HIGHLIGHT_OPEN}two${HIGHLIGHT_CLOSE}`
    const secondMarkOffset = HIGHLIGHT_OPEN.length + "aa".length + HIGHLIGHT_CLOSE.length
    const updatedSummary = `${"a".repeat(secondMarkOffset)}${HIGHLIGHT_OPEN}two${HIGHLIGHT_CLOSE}`

    apiGetMock.mockResolvedValueOnce({
      data: {
        query: "physics",
        results: {
          news: [
            {
              id: "n1",
              type: "news",
              title: "Physics news",
              summary: firstSummary,
              score: 0.9,
              url: "/news/n1",
            },
          ],
          events: [],
        },
      },
    })

    const { client } = renderSearchDialog()
    const input = openSearch()
    fireEvent.change(input, { target: { value: "physics" } })

    const resultButton = await screen.findByRole("button", { name: /^Physics news/u })
    const summaryParagraph = resultButton.querySelectorAll("p").item(1)
    const initialMarks = summaryParagraph.querySelectorAll("mark")
    expect(initialMarks).toHaveLength(2)
    expect(initialMarks.item(0)).toHaveTextContent("aa")
    expect(initialMarks.item(1)).toHaveTextContent("two")
    const secondMarkNode = initialMarks.item(1)

    apiGetMock.mockResolvedValueOnce({
      data: {
        query: "physics",
        results: {
          news: [
            {
              id: "n1",
              type: "news",
              title: "Physics news",
              summary: updatedSummary,
              score: 0.9,
              url: "/news/n1",
            },
          ],
          events: [],
        },
      },
    })

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["search", "physics"] })
    })

    await waitFor(() => expect(summaryParagraph.querySelectorAll("mark")).toHaveLength(1))
    expect(summaryParagraph.querySelectorAll("mark").item(0)).toBe(secondMarkNode)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
  })

  it("defers reading recent searches until open and renders no initial recent-searches flash when history is empty", () => {
    localStorage.setItem(SHARED_RECENT_KEY, JSON.stringify(["legacy"]))
    const { container } = renderSearchDialog()

    // While closed, recent-search storage (including legacy cleanup) is untouched.
    expect(localStorage.getItem(SHARED_RECENT_KEY)).not.toBeNull()

    const observer = new MutationObserver(() => undefined)
    observer.observe(container, { childList: true, subtree: true })

    openSearch()

    const mutatedText = observer
      .takeRecords()
      .flatMap((record) => [...record.addedNodes, ...record.removedNodes])
      .map((node) => node.textContent ?? "")
      .join(" ")
    observer.disconnect()

    expect(mutatedText).not.toContain("Recent searches")
    expect(localStorage.getItem(SHARED_RECENT_KEY)).toBeNull()
    expect(screen.getByText("Use the arrow keys to navigate")).toBeInTheDocument()
  })

  it("renders safely during SSR when global navigator is undefined", () => {
    vi.stubGlobal("navigator", undefined)
    const i18n = createLazyI18n()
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

    const i18n = createLazyI18n()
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

    openSearch()
    fireEvent.click(screen.getByRole("button", { name: "physics" }))
    await screen.findByRole("button", { name: "Physics seminar" })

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

  it("keeps status silent when a debounced query is paused offline without data", async () => {
    onlineManager.setOnline(false)
    vi.useFakeTimers()
    renderSearchDialog()

    const input = openSearch()
    fireEvent.change(input, { target: { value: "physics" } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })

    expect(apiGetMock).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
  })

  it("labels the loading indicator and omits an empty results wrapper when no items match", async () => {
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

    const noResults = await screen.findByText("No matching results")
    const resultsScrollArea = noResults.parentElement?.parentElement
    expect(resultsScrollArea).not.toBeNull()
    expect(resultsScrollArea!.children).toHaveLength(1)
  })

  it("passes full backdrop and dialog motion props for both standard and reduced motion", () => {
    const restoreStandard = stubReducedMotion(false)
    try {
      const { unmount } = renderSearchDialog()
      openSearch()

      const backdrop = motionCalls.filter((props) => props.role === "presentation").at(-1)
      const dialog = motionCalls.filter((props) => props.role === "dialog").at(-1)
      expect(backdrop).toMatchObject({
        initial: { opacity: 0 },
        animate: { opacity: 1 },
        exit: { opacity: 0 },
        transition: undefined,
      })
      expect(dialog).toMatchObject({
        initial: { opacity: 0, scale: 0.95, y: -20 },
        animate: { opacity: 1, scale: 1, y: 0 },
        exit: { opacity: 0, scale: 0.95, y: -20 },
        transition: { type: "spring", stiffness: 400, damping: 30 },
      })
      unmount()
    } finally {
      restoreStandard()
    }

    motionCalls.length = 0
    const restoreReduced = stubReducedMotion(true)
    try {
      renderSearchDialog()
      openSearch()

      const backdrop = motionCalls.filter((props) => props.role === "presentation").at(-1)
      const dialog = motionCalls.filter((props) => props.role === "dialog").at(-1)
      expect(backdrop).toMatchObject({
        initial: false,
        animate: { opacity: 1 },
        exit: { opacity: 0 },
        transition: { duration: 0 },
      })
      expect(dialog).toMatchObject({
        initial: false,
        animate: { opacity: 1, scale: 1, y: 0 },
        exit: { opacity: 0 },
        transition: { duration: 0 },
      })
    } finally {
      restoreReduced()
    }
  })

  it("differentiates active result styling and news vs events icon badge colors in compiled CSS", async () => {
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

      const eventBadge = eventItem.querySelector("svg")?.parentElement
      const newsBadge = newsItem.querySelector("svg")?.parentElement
      expect(eventBadge).not.toBeNull()
      expect(newsBadge).not.toBeNull()

      expect(getComputedStyle(newsBadge!).color).toBe(activeColor)
      expect(getComputedStyle(eventBadge!).color).not.toBe(activeColor)
      expect(getComputedStyle(eventBadge!).backgroundColor).not.toBe(
        getComputedStyle(newsBadge!).backgroundColor
      )
    } finally {
      style.remove()
    }
  })

  it("mounts closed without an extra state-reset render pass", () => {
    const onRender = vi.fn()
    const i18n = i18next.createInstance()
    void i18n.use(initReactI18next).init({
      lng: "en",
      fallbackLng: false,
      ns: ["common"],
      defaultNS: "common",
      resources: { en: { common: enCommon } },
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
      initAsync: false,
    })
    const client = new QueryClient()
    activeClients.push(client)

    render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <Profiler id="search-dialog" onRender={onRender}>
            <SearchDialog />
          </Profiler>
        </QueryClientProvider>
      </I18nextProvider>
    )

    expect(onRender).toHaveBeenCalledTimes(1)
  })

  it("skips querying search result items for scrolling when active selection clears", async () => {
    renderSearchDialog()
    const input = openSearch()
    fireEvent.change(input, { target: { value: "physics" } })
    await screen.findByRole("button", { name: "Physics seminar" })

    fireEvent.keyDown(input, { key: "ArrowDown" })
    const queryAllSpy = vi.spyOn(Element.prototype, "querySelectorAll")
    queryAllSpy.mockClear()

    fireEvent.keyDown(input, { key: "ArrowUp" })

    expect(queryAllSpy).not.toHaveBeenCalledWith("[data-search-item]")
  })
})
