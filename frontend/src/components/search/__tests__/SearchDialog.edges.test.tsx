import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}))

const apiGetMock = vi.hoisted(() => vi.fn())
vi.mock("@/api/client", () => ({
  default: { get: apiGetMock },
  fetchAnonymousGroupSchedule: vi.fn(),
  fetchAnonymousScheduleGroups: vi.fn(),
}))

// Preload the lazy campus chunk so tests do not race its first import.
import "@/components/search/campusEntries"
import { SearchDialog } from "@/components/search/SearchDialog"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const RECENT_SEARCHES_KEY = "ue:recent-searches:user-1"
const OFFLINE_NOTE = "No connection: news, events and chats were not searched."

const TEST_USER: User = {
  id: "user-1",
  email: "student@university.edu",
  full_name: "Test Student",
  is_active: true,
  role: "student",
  group_id: "group-1",
}

const clients: QueryClient[] = []

function renderDialog() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  clients.push(client)
  render(
    <QueryClientProvider client={client}>
      <SearchDialog />
    </QueryClientProvider>
  )
  fireEvent.keyDown(document, { key: "k", ctrlKey: true })
  const input = screen.getByRole("textbox")
  return { client, input }
}

describe("SearchDialog edge gaps", () => {
  beforeEach(() => {
    useAuthStore.setState({ user: TEST_USER, loading: false })
    apiGetMock.mockReset().mockResolvedValue({ data: { query: "", results: {} } })
    localStorage.clear()
    onlineManager.setOnline(true)
  })

  afterEach(() => {
    onlineManager.setOnline(true)
    for (const client of clients.splice(0)) {
      client.clear()
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it("shows the Esc, arrow, and Enter keycap hints in the open dialog", () => {
    renderDialog()
    const dialog = screen.getByRole("dialog", { name: "Search" })

    expect(within(dialog).getByText("Esc")).toBeInTheDocument()
    expect(within(dialog).getByText("↑↓")).toBeInTheDocument()
    expect(within(dialog).getByText("↵")).toBeInTheDocument()
  })

  it("hides the hint alongside recent searches and swaps them on a 1-char query", () => {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(["calculus"]))
    const { input } = renderDialog()

    expect(screen.getByText("Recent searches")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "calculus" })).toBeInTheDocument()
    expect(screen.queryByText("Use the arrow keys to navigate")).not.toBeInTheDocument()

    fireEvent.change(input, { target: { value: "c" } })

    expect(screen.queryByText("Recent searches")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "calculus" })).not.toBeInTheDocument()
    expect(screen.getByText("Use the arrow keys to navigate")).toBeInTheDocument()
  })

  it("hides the loading indicator before a 2-char query while auth re-verifies", () => {
    const { input } = renderDialog()

    act(() => {
      useAuthStore.setState({ loading: true })
    })

    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
    expect(screen.getByText("Use the arrow keys to navigate")).toBeInTheDocument()

    fireEvent.change(input, { target: { value: "a" } })

    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
    expect(screen.getByText("Use the arrow keys to navigate")).toBeInTheDocument()
  })

  it("waits for pending sources before replacing the progressbar with an alert", async () => {
    vi.useFakeTimers()
    let rejectSearch!: (error: Error) => void
    let resolveSchedule!: (value: { data: [] }) => void
    apiGetMock.mockImplementation((url: string) => {
      if (url === "/search") {
        return new Promise((_resolve, reject) => {
          rejectSearch = reject
        })
      }
      if (url === "/schedule/group-1") {
        return new Promise((resolve) => {
          resolveSchedule = resolve
        })
      }
      return Promise.reject(new Error(`unexpected request ${url}`))
    })
    const { client, input } = renderDialog()

    fireEvent.change(input, { target: { value: "zzzz" } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })

    expect(apiGetMock.mock.calls.map((call) => call[0])).toContain("/search")
    expect(apiGetMock.mock.calls.map((call) => call[0])).toContain("/schedule/group-1")

    await act(async () => {
      rejectSearch(new Error("503"))
      await vi.advanceTimersByTimeAsync(1)
    })

    expect(client.getQueryState(["search", "zzzz", "user-1"])?.status).toBe("error")
    expect(screen.getByRole("progressbar", { name: "Searching…" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()

    await act(async () => {
      resolveSchedule({ data: [] })
      await vi.advanceTimersByTimeAsync(1)
    })

    expect(screen.getByRole("alert")).toHaveTextContent("An error occurred")
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
  })

  it("hides an error alert immediately when clearing a failed query", async () => {
    vi.useFakeTimers()
    apiGetMock.mockImplementation((url: string) => {
      if (url === "/search") return Promise.reject(new Error("503"))
      if (url === "/schedule/group-1") return Promise.resolve({ data: [] })
      return Promise.reject(new Error(`unexpected request ${url}`))
    })
    const { input } = renderDialog()

    fireEvent.change(input, { target: { value: "zzzz" } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(201)
    })

    expect(screen.getByRole("alert")).toHaveTextContent("An error occurred")

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))

    expect(input).toHaveValue("")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByText("Use the arrow keys to navigate")).toBeInTheDocument()
  })

  it("hides the offline notice immediately when clearing a paused query", async () => {
    onlineManager.setOnline(false)
    vi.useFakeTimers()
    const { input } = renderDialog()

    fireEvent.change(input, { target: { value: "zzzz" } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(201)
    })

    expect(screen.getAllByText(OFFLINE_NOTE)).toHaveLength(2)

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))

    expect(input).toHaveValue("")
    expect(screen.queryByText(OFFLINE_NOTE)).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toBeEmptyDOMElement()
  })
})
