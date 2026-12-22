import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SearchDialog } from "@/components/search/SearchDialog"
import i18n from "@/i18n/config"
import { checkA11y } from "@/tests/axeTest"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const navigate = vi.hoisted(() => vi.fn())
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigate,
}))

const apiGet = vi.hoisted(() => vi.fn())
vi.mock("@/api/client", () => ({
  default: { get: apiGet },
  fetchAnonymousGroupSchedule: vi.fn(),
  fetchAnonymousScheduleGroups: vi.fn(),
}))

const LESSONS = [
  {
    id: "lesson-wed",
    weekday: "wednesday",
    parity: "odd",
    start_time: "12:00:00",
    end_time: "13:30:00",
    subject: "Linear algebra",
    teacher: "Prof. Euler",
    room: "A-301",
    lesson_type: "lecture",
  },
  {
    id: "lesson-mon-late",
    weekday: "Monday",
    parity: "both",
    start_time: "14:00:00",
    end_time: "15:30:00",
    subject: "Algebra workshop",
    teacher: "Prof. Gauss",
    room: "B-202",
    lesson_type: "practice",
  },
  {
    id: "lesson-mon-early",
    weekday: "monday",
    parity: "both",
    start_time: "09:00:00",
    end_time: "10:30:00",
    subject: "Algebra basics",
    teacher: "Prof. Noether",
    room: "B-101",
    lesson_type: "seminar",
  },
]

interface ServerResults {
  news?: object[]
  events?: object[]
  chats?: object[]
}

let serverResults: ServerResults
let answerSearch: () => Promise<unknown>
let clients: QueryClient[] = []

function signIn(user: Partial<UserState> = {}) {
  useAuthStore.setState({
    user: { id: "user-1", role: "student", group_id: "group-1", ...user } as UserState,
    loading: false,
  })
}

function renderDialog() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  clients.push(client)
  const view = render(
    <QueryClientProvider client={client}>
      <SearchDialog />
    </QueryClientProvider>
  )
  fireEvent.keyDown(document, { key: "k", ctrlKey: true })
  const input = screen.getByRole("textbox")
  return { ...view, client, input }
}

const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } })

function press(input: HTMLElement, key: string) {
  const event = createEvent.keyDown(input, { key, cancelable: true })
  fireEvent(input, event)
  return event
}

const group = (name: string) => screen.findByRole("group", { name })

/** The title of every result row of a group, in the order shown. */
const rows = (element: HTMLElement) =>
  within(element)
    .getAllByRole("button")
    .map((button) => button.querySelector("p")?.textContent)

const headings = () =>
  screen.queryAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)

const openedUrl = () => decodeURIComponent(navigate.mock.lastCall?.[0].href as string)

const requestedUrls = () => apiGet.mock.calls.map((call) => call[0] as string)

const chat = (id: string, title: string, summary = "") => ({
  id,
  type: "chat",
  title,
  summary,
  score: 2,
  url: `/messenger/${id}`,
})

beforeEach(() => {
  signIn()
  serverResults = {}
  answerSearch = () => Promise.resolve({ data: { query: "", results: serverResults } })
  navigate.mockReset()
  apiGet.mockReset()
  apiGet.mockImplementation((url: string) => {
    if (url === "/search") return answerSearch()
    if (url === "/schedule/group-1") return Promise.resolve({ data: LESSONS })
    return Promise.reject(new Error(`unexpected request ${url}`))
  })
  localStorage.clear()
})

afterEach(() => {
  clients.forEach((client) => client.clear())
  clients = []
  onlineManager.setOnline(true)
  localStorage.clear()
})

describe("search dialog: pages and settings", () => {
  it("finds a setting and opens its tab", async () => {
    const { input } = renderDialog()
    type(input, "password")

    const sections = await group("Pages and settings")
    const row = within(sections).getByRole("button", { name: /^Password/u })
    expect(row).toHaveTextContent("Settings · Security")
    // A source that answered with nothing gets no heading of its own.
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Results found: 1"))
    expect(headings()).toEqual(["Pages and settings"])
    expect(screen.queryByText(/No connection/u)).not.toBeInTheDocument()
    fireEvent.click(row)

    expect(openedUrl()).toBe("/settings?tab=security")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it.each([
    ["theme", "Theme", "/settings?tab=general"],
    ["interface language", "Interface language", "/settings?tab=general"],
    ["recovery", "Recovery codes", "/settings?tab=security"],
    ["push notif", "Push notifications", "/settings?tab=notifications"],
    ["quiet hours", "Turn on quiet hours", "/settings?tab=notifications"],
    ["sessions", "Sessions", "/settings?tab=sessions"],
    ["messages", "Messages", "/messenger"],
    ["campus map", "Campus map", "/map"],
  ])("opens the destination found by %s", async (query, title, url) => {
    const { input } = renderDialog()
    type(input, query)

    const sections = await group("Pages and settings")
    expect(rows(sections)[0]).toBe(title)
    fireEvent.click(within(sections).getAllByRole("button")[0]!)

    expect(openedUrl()).toBe(url)
    expect(JSON.parse(localStorage.getItem("ue:recent-searches:user-1") ?? "[]")).toEqual([query])
  })

  it("speaks the language of the interface", async () => {
    await i18n.changeLanguage("ru")
    const { input } = renderDialog()
    type(input, "пароль")

    const sections = await group("Разделы и настройки")
    expect(rows(sections)).toEqual(["Пароль"])
  })

  it("offers the admin pages to an admin only", async () => {
    const student = renderDialog()
    type(student.input, "feature flags")
    await screen.findByText("No matching results")
    expect(screen.queryByRole("group")).not.toBeInTheDocument()
    student.unmount()

    signIn({ role: "admin", group_id: undefined })
    const admin = renderDialog()
    type(admin.input, "feature flags")

    fireEvent.click(within(await group("Pages and settings")).getByRole("button"))
    expect(openedUrl()).toBe("/admin/feature-flags")
  })

  it("lets the arrow keys move the caret when a failed search lists nothing", async () => {
    answerSearch = () => Promise.reject(new Error("boom"))
    const { input } = renderDialog()
    type(input, "zzzz")
    await screen.findByRole("alert")

    // `fireEvent` answers false when the default action was prevented.
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(true)
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true)
  })

  it("lists the browser's rows from the second character on", async () => {
    const { input } = renderDialog()
    type(input, "se")

    expect(rows(await group("Pages and settings"))[0]).toBe("Settings")
  })

  it.each([
    ["admin pages", "feature flags"],
    ["a schedule", "algebra"],
  ])("offers no %s before the account is confirmed", async (_what, query) => {
    signIn({ id: "ssr-stub", role: query === "algebra" ? "student" : "admin" })
    const { input } = renderDialog()
    type(input, query)

    await screen.findByText("No matching results")
    expect(screen.queryByRole("group")).not.toBeInTheDocument()
    expect(requestedUrls()).toEqual(["/search"])
  })

  it("does not list anything, or load the schedule, for a single character", async () => {
    const { input } = renderDialog()
    type(input, "a")
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)))

    expect(screen.queryByRole("group")).not.toBeInTheDocument()
    expect(requestedUrls()).toEqual([])
  })
})

describe("search dialog: own schedule", () => {
  it("lists the student's lessons in the order of the week with their details", async () => {
    const { input } = renderDialog()
    type(input, "algebra")

    const schedule = await group("My schedule")
    expect(rows(schedule)).toEqual(["Algebra basics", "Algebra workshop", "Linear algebra"])
    const [first, , last] = within(schedule).getAllByRole("button")
    expect(first).toHaveTextContent("Monday · 09:00–10:30 · B-101 · Prof. Noether · Seminar")
    expect(first).not.toHaveTextContent("week")
    expect(last).toHaveTextContent(
      "Wednesday · 12:00–13:30 · A-301 · Prof. Euler · Lecture · Odd week"
    )

    fireEvent.click(last!)
    expect(openedUrl()).toBe("/schedule?lesson=lesson-wed")
  })

  it.each([
    ["euler", "Linear algebra"],
    ["b-101", "Algebra basics"],
    ["wednesday", "Linear algebra"],
    ["odd week", "Linear algebra"],
  ])("finds a lesson by %s", async (query, subject) => {
    const { input } = renderDialog()
    type(input, query)

    expect(rows(await group("My schedule"))).toEqual([subject])
  })

  it.each<[string, Partial<UserState>]>([
    ["teacher", { role: "teacher" }],
    ["admin", { role: "admin" }],
    ["student without a group", { group_id: undefined }],
  ])("asks for no schedule for a %s", async (_who, user) => {
    signIn(user)
    const { input } = renderDialog()
    type(input, "algebra")

    await screen.findByText("No matching results")
    expect(screen.queryByRole("group", { name: "My schedule" })).not.toBeInTheDocument()
    expect(requestedUrls()).toEqual(["/search"])
  })

  it("works offline from the cached schedule and says what was not searched", async () => {
    onlineManager.setOnline(false)
    const { input, client } = renderDialog()
    client.setQueryData(["schedule", "group", "group-1"], LESSONS)
    type(input, "linear")

    expect(rows(await group("My schedule"))).toEqual(["Linear algebra"])
    const note = "No connection: news, events and chats were not searched."
    expect(screen.getAllByText(note)).toHaveLength(2)
    expect(screen.getByRole("status")).toHaveTextContent(note)
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    expect(requestedUrls()).toEqual([])
  })
})

describe("search dialog: campus", () => {
  it("finds a room by its number and opens it on the map", async () => {
    const { input } = renderDialog()
    type(input, "гук-101")

    const campus = await group("Campus")
    expect(rows(campus)).toEqual(["ГУК-101 · Main Lecture Hall"])
    fireEvent.click(within(campus).getByRole("button"))

    expect(openedUrl()).toBe("/map?place=ГУК-101")
  })

  it("puts a building before its rooms when its letters are typed", async () => {
    const { input } = renderDialog()
    type(input, "гук")

    const campus = await group("Campus")
    const found = rows(campus)
    expect(found).toHaveLength(5)
    expect(found[0]).toBe("Main Building (GUK)")
    fireEvent.click(within(campus).getAllByRole("button")[0]!)

    expect(openedUrl()).toBe("/map?place=ГУК")
  })

  it("finds a place around the campus", async () => {
    const { input } = renderDialog()
    type(input, "vykhino metro")

    const campus = await group("Campus")
    const row = within(campus).getByRole("button", { name: /^Vykhino Metro Station/u })
    expect(row).toHaveTextContent("Transport")
    fireEvent.click(row)

    expect(openedUrl()).toBe("/map?place=metro-vykhino")
  })
})

describe("search dialog: own chats", () => {
  it("shows the server's chats and names a group without a title", async () => {
    serverResults = {
      chats: [chat("c1", "Algebra club"), chat("c2", "", "Ann Algebraist")],
    }
    const { input } = renderDialog()
    type(input, "algebra")

    const chats = await group("Chats")
    expect(rows(chats)).toEqual(["Algebra club", "Group chat"])
    const untitled = within(chats).getByRole("button", { name: /^Group chat/u })
    expect(untitled).toHaveTextContent("Ann Algebraist")
    fireEvent.click(untitled)

    expect(openedUrl()).toBe("/messenger/c2")
  })

  it("shows five chats at most", async () => {
    serverResults = { chats: [1, 2, 3, 4, 5, 6, 7].map((n) => chat(`c${n}`, `Room ${n}`)) }
    const { input } = renderDialog()
    type(input, "room")

    expect(rows(await group("Chats"))).toEqual(["Room 1", "Room 2", "Room 3", "Room 4", "Room 5"])
  })

  it("never shows another account the chats found for the previous one", async () => {
    serverResults = { chats: [chat("c1", "Secret club")] }
    const { input, client } = renderDialog()
    type(input, "club")
    await group("Chats")

    serverResults = {}
    act(() => signIn({ id: "user-2", group_id: undefined }))
    expect(screen.queryByText("Secret club")).not.toBeInTheDocument()
    await screen.findByText("No matching results")
    expect(screen.queryByText("Secret club")).not.toBeInTheDocument()

    const cached = client.getQueryCache().findAll({ queryKey: ["search"] })
    expect(cached.length).toBeGreaterThan(0)
    for (const query of cached) expect(query.meta).toEqual({ persist: false })
  })
})

describe("search dialog: cached answers offline", () => {
  const offlineNote = "No connection: news, events and chats were not searched."

  /** An answer the dialog already holds, old enough to be asked for again. */
  function searchOfflineWithCached(results: ServerResults) {
    onlineManager.setOnline(false)
    const view = renderDialog()
    view.client.setQueryData(
      ["search", "zzzz", "user-1"],
      { query: "zzzz", results },
      { updatedAt: 1 }
    )
    type(view.input, "zzzz")
    return view
  }

  it("shows the cached rows without calling them unsearched", async () => {
    searchOfflineWithCached({ chats: [chat("c1", "Zzzz club")] })

    expect(rows(await group("Chats"))).toEqual(["Zzzz club"])
    expect(screen.queryByText(offlineNote)).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("Results found: 1")
  })

  it("says that a cached empty answer matched nothing", async () => {
    searchOfflineWithCached({})

    expect(await screen.findByText("No matching results")).toBeInTheDocument()
    expect(screen.queryByText(offlineNote)).not.toBeInTheDocument()
  })
})

describe("search dialog: groups together", () => {
  const news = {
    id: "n1",
    type: "news",
    title: "Algebra olympiad",
    summary: "",
    score: 1,
    url: "/news/n1",
  }

  it("marks every row with the icon of what it is", async () => {
    serverResults = {
      news: [news],
      events: [{ ...news, id: "e1", type: "events", title: "Algebra night", url: "/events/e1" }],
      chats: [chat("c1", "Algebra club")],
    }
    const { input } = renderDialog()
    const icon = (name: string | RegExp) =>
      screen.getByRole("button", { name }).querySelector("svg")?.getAttribute("class")
    type(input, "algebra")
    await group("Chats")

    expect(icon(/^Algebra basics/u)).toContain("lucide-calendar-clock")
    expect(icon("Algebra club")).toContain("lucide-message-square")
    expect(icon("Algebra olympiad")).toContain("lucide-file-text")
    expect(icon("Algebra night")).toContain("lucide-calendar ")

    type(input, "password")
    await group("Pages and settings")
    expect(icon(/^Password/u)).toContain("lucide-compass")

    type(input, "гук")
    await group("Campus")
    expect(icon(/^Main Building/u)).toContain("lucide-building")
    expect(icon(/^ГУК-101/u)).toContain("lucide-door-open")

    type(input, "vykhino")
    await waitFor(() => expect(icon(/^Vykhino/u)).toContain("lucide-map-pin"))
  })

  it("orders the groups and keeps the selected row while the server answers", async () => {
    let answer: () => void = () => {}
    serverResults = { news: [news], chats: [chat("c1", "Algebra club")] }
    const payload = { data: { query: "algebra", results: serverResults } }
    answerSearch = () =>
      new Promise((resolve) => {
        answer = () => resolve(payload)
      })
    const { input } = renderDialog()
    type(input, "algebra")
    await group("My schedule")
    expect(headings()).toEqual(["My schedule"])

    press(input, "ArrowDown")
    expect(screen.getByRole("status")).toHaveTextContent("Searching…")
    act(() => answer())
    await group("Chats")

    expect(headings()).toEqual(["My schedule", "Chats", "News and events"])
    expect(screen.getByRole("status")).toHaveTextContent("Selected result: Algebra basics")

    // Three lessons, then the chat, then the news item; the last row is the end.
    for (let step = 0; step < 3; step += 1) press(input, "ArrowDown")
    expect(screen.getByRole("status")).toHaveTextContent("Selected result: Algebra club")
    press(input, "ArrowDown")
    press(input, "ArrowDown")
    expect(screen.getByRole("status")).toHaveTextContent("Selected result: Algebra olympiad")
    press(input, "Enter")

    expect(openedUrl()).toBe("/news/n1")
  })

  it("counts the rows of every group for a screen reader", async () => {
    serverResults = { news: [news], chats: [chat("c1", "Algebra club")] }
    const { input } = renderDialog()
    type(input, "algebra")

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Results found: 5"))
    expect(screen.getAllByRole("button", { name: /algebra/iu })).toHaveLength(5)
  })

  it("keeps the browser's results usable when the server fails", async () => {
    answerSearch = () => Promise.reject(new Error("503"))
    const { input } = renderDialog()
    type(input, "password")

    expect(await screen.findByRole("alert")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument()
    expect(rows(await group("Pages and settings"))).toEqual(["Password"])
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()

    press(input, "ArrowDown")
    press(input, "Enter")
    expect(openedUrl()).toBe("/settings?tab=security")
  })

  it("says that nothing matched when no source has a row", async () => {
    const { input } = renderDialog()
    type(input, "zzzz")

    expect(await screen.findByText("No matching results")).toBeInTheDocument()
    expect(screen.queryByRole("group")).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("Results found: 0")
  })

  it("has no accessibility violations with several groups", async () => {
    serverResults = { news: [news], chats: [chat("c1", "Algebra club")] }
    const { input } = renderDialog()
    type(input, "algebra")
    await group("Chats")

    await checkA11y(screen.getByRole("dialog"))
  })
})
