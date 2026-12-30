import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
// The campus data is a chunk of its own. It is loaded with this file, so that no
// assertion races the first import of it on a busy machine.
import "@/components/search/campusEntries"
import { SearchDialog } from "@/components/search/SearchDialog"
import i18n from "@/i18n/config"
import { checkA11y } from "@/tests/axeTest"
import { searchSettled } from "@/tests/helpers/searchSettled"
import {
  acceptBrowserSessionGeneration,
  establishBrowserSession,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { saveRecentSearch } from "@/utils/recentSearches"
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

/** Types a query and waits for every source to answer it or give up. */
async function search(input: HTMLElement, value: string) {
  type(input, value)
  await searchSettled()
}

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
    await search(input, "password")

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
    await search(input, query)

    const sections = await group("Pages and settings")
    expect(rows(sections)[0]).toBe(title)
    fireEvent.click(within(sections).getAllByRole("button")[0]!)

    expect(openedUrl()).toBe(url)
    expect(JSON.parse(localStorage.getItem("ue:recent-searches:user-1") ?? "[]")).toEqual([query])
  })

  it("speaks the language of the interface", async () => {
    await i18n.changeLanguage("ru")
    const { input } = renderDialog()
    await search(input, "пароль")

    const sections = await group("Разделы и настройки")
    expect(rows(sections)).toEqual(["Пароль"])
  })

  it("offers the admin pages to an admin only", async () => {
    const student = renderDialog()
    await search(student.input, "stories")
    await screen.findByText("No matching results")
    expect(screen.queryByRole("group")).not.toBeInTheDocument()
    student.unmount()

    signIn({ role: "admin", group_id: undefined })
    const admin = renderDialog()
    await search(admin.input, "stories")

    fireEvent.click(within(await group("Pages and settings")).getByRole("button"))
    expect(openedUrl()).toBe("/admin/stories")
  })

  it("lets the arrow keys move the caret when a failed search lists nothing", async () => {
    answerSearch = () => Promise.reject(new Error("boom"))
    const { input } = renderDialog()
    await search(input, "zzzz")
    await screen.findByRole("alert")

    // `fireEvent` answers false when the default action was prevented.
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(true)
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true)
  })

  it("lists the browser's rows from the second character on", async () => {
    const { input } = renderDialog()
    await search(input, "se")

    expect(rows(await group("Pages and settings"))[0]).toBe("Settings")
  })

  it.each([
    ["admin pages", "stories"],
    ["a schedule", "algebra"],
  ])("offers no %s before the account is confirmed", async (_what, query) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      signIn({ id: "ssr-stub", role: query === "algebra" ? "student" : "admin" })
      const { input, client } = renderDialog()
      type(input, query)
      await act(() => vi.advanceTimersByTimeAsync(300))

      expect(screen.queryByText(i18n.t("common:search.hint"))).not.toBeInTheDocument()
      expect(screen.queryByRole("group")).not.toBeInTheDocument()
      expect(requestedUrls()).toEqual([])
      expect(client.getQueryData(["search", query, null])).toBeUndefined()
      expect(client.getQueryState(["search", query, null])?.dataUpdatedAt ?? 0).toBe(0)
      expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
      expect(screen.getByRole("status")).toHaveTextContent("Searching…")
    } finally {
      vi.useRealTimers()
    }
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
    await search(input, "algebra")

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
    await search(input, query)

    expect(rows(await group("My schedule"))).toEqual([subject])
  })

  it("asks a teacher's linked lessons instead of a group's", async () => {
    signIn({ role: "teacher" })
    apiGet.mockImplementation((url: string) => {
      if (url === "/search") return answerSearch()
      if (url === "/schedule/mine") return Promise.resolve({ data: LESSONS })
      return Promise.reject(new Error(`unexpected request ${url}`))
    })
    const { input } = renderDialog()
    type(input, "linear")

    expect(rows(await group("My schedule"))).toEqual(["Linear algebra"])
    expect(requestedUrls()).not.toContain("/schedule/group-1")
  })

  it.each<[string, Partial<UserState>]>([
    ["admin", { role: "admin" }],
    ["student without a group", { group_id: undefined }],
  ])("asks for no schedule for a %s", async (_who, user) => {
    signIn(user)
    const { input } = renderDialog()
    await search(input, "algebra")

    await screen.findByText("No matching results")
    expect(screen.queryByRole("group", { name: "My schedule" })).not.toBeInTheDocument()
    expect(requestedUrls()).toEqual(["/search"])
  })

  it("works offline from the cached schedule and says what was not searched", async () => {
    onlineManager.setOnline(false)
    const { input, client } = renderDialog()
    client.setQueryData(["schedule", "group", "group-1", "en"], LESSONS)
    await search(input, "linear")

    expect(rows(await group("My schedule"))).toEqual(["Linear algebra"])
    const note = "No connection: news, events and chats were not searched."
    // The note is the announcement too, once the campus data has arrived.
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(note))
    expect(screen.getAllByText(note)).toHaveLength(2)
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    expect(requestedUrls()).toEqual([])
  })
})

describe("search dialog: campus", () => {
  it("finds a room by its number and opens it on the map", async () => {
    const { input } = renderDialog()
    await search(input, "гук-101")

    const campus = await group("Campus")
    expect(rows(campus)).toEqual(["ГУК-101 · Main Lecture Hall"])
    fireEvent.click(within(campus).getByRole("button"))

    expect(openedUrl()).toBe("/map?place=ГУК-101")
  })

  it("puts a building before its rooms when its letters are typed", async () => {
    const { input } = renderDialog()
    await search(input, "гук")

    const campus = await group("Campus")
    const found = rows(campus)
    expect(found).toHaveLength(5)
    expect(found[0]).toBe("Main Building (GUK)")
    fireEvent.click(within(campus).getAllByRole("button")[0]!)

    expect(openedUrl()).toBe("/map?place=ГУК")
  })

  it("finds a place around the campus", async () => {
    const { input } = renderDialog()
    await search(input, "vykhino metro")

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
    await search(input, "algebra")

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
    await search(input, "room")

    expect(rows(await group("Chats"))).toEqual(["Room 1", "Room 2", "Room 3", "Room 4", "Room 5"])
  })

  it("never shows another account the chats found for the previous one", async () => {
    serverResults = { chats: [chat("c1", "Secret club")] }
    const { input, client } = renderDialog()
    await search(input, "club")
    await group("Chats")

    serverResults = {}
    act(() => signIn({ id: "user-2", group_id: undefined }))
    expect(screen.queryByText("Secret club")).not.toBeInTheDocument()
    // The new account starts with an empty field and searches for itself.
    await search(input, "club")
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
  async function searchOfflineWithCached(results: ServerResults) {
    onlineManager.setOnline(false)
    const view = renderDialog()
    view.client.setQueryData(
      ["search", "zzzz", "user-1"],
      { query: "zzzz", results },
      { updatedAt: 1 }
    )
    await search(view.input, "zzzz")
    return view
  }

  it("shows the cached rows without calling them unsearched", async () => {
    await searchOfflineWithCached({ chats: [chat("c1", "Zzzz club")] })

    expect(rows(await group("Chats"))).toEqual(["Zzzz club"])
    expect(screen.queryByText(offlineNote)).not.toBeInTheDocument()
    // The count is announced once every source has answered.
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Results found: 1"))
  })

  it("says that a cached empty answer matched nothing", async () => {
    signIn({ group_id: undefined })
    await searchOfflineWithCached({})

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
    await search(input, "algebra")
    await group("Chats")

    expect(icon(/^Algebra basics/u)).toContain("lucide-calendar-clock")
    expect(icon("Algebra club")).toContain("lucide-message-square")
    expect(icon("Algebra olympiad")).toContain("lucide-file-text")
    expect(icon("Algebra night")).toContain("lucide-calendar ")

    await search(input, "password")
    await group("Pages and settings")
    expect(icon(/^Password/u)).toContain("lucide-compass")

    await search(input, "гук")
    await group("Campus")
    expect(icon(/^Main Building/u)).toContain("lucide-building")
    expect(icon(/^ГУК-101/u)).toContain("lucide-door-open")

    await search(input, "vykhino")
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
    expect(screen.getByRole("status")).toHaveTextContent("Selected result: Algebra basics")
    act(() => answer())
    await searchSettled()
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
    await search(input, "algebra")

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Results found: 5"))
    expect(screen.getAllByRole("button", { name: /algebra/iu })).toHaveLength(5)
  })

  it("keeps the browser's results usable when the server fails", async () => {
    answerSearch = () => Promise.reject(new Error("503"))
    const { input } = renderDialog()
    await search(input, "password")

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
    await search(input, "zzzz")

    expect(await screen.findByText("No matching results")).toBeInTheDocument()
    expect(screen.queryByRole("group")).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("Results found: 0")
  })

  it("has no accessibility violations with several groups", async () => {
    serverResults = { news: [news], chats: [chat("c1", "Algebra club")] }
    const { input } = renderDialog()
    await search(input, "algebra")
    await group("Chats")

    await checkA11y(screen.getByRole("dialog"))
  })
})

const announced = () => screen.getByRole("status").textContent

/** Every text the server was asked to search, in order. */
const searchedTexts = () =>
  apiGet.mock.calls
    .filter((call) => call[0] === "/search")
    .map((call) => (call[1] as { params: { q: string } }).params.q)

/** Longer than the dialog waits before it asks. */
const pause = () => act(() => new Promise((resolve) => setTimeout(resolve, 300)))

/** The schedule answers when the test says so; the server search answers at once. */
function holdSchedule() {
  let release = () => {}
  apiGet.mockImplementation((url: string) =>
    url === "/search"
      ? answerSearch()
      : new Promise((resolve) => {
          release = () => resolve({ data: LESSONS })
        })
  )
  return () => act(async () => release())
}

describe("search dialog: the selected row", () => {
  it("stays selected when a group arrives above it", async () => {
    const releaseSchedule = holdSchedule()
    serverResults = { chats: [chat("c1", "Algebra club")] }
    const { input, client } = renderDialog()
    type(input, "algebra")
    await group("Chats")
    press(input, "ArrowDown")

    await releaseSchedule()
    await searchSettled()
    await group("My schedule")
    expect(announced()).toContain("Selected result: Algebra club")

    // The row leaves: its place, counted where the row last was, goes to a neighbour.
    serverResults = {}
    await act(() => client.invalidateQueries({ queryKey: ["search"] }))
    await waitFor(() => expect(announced()).toContain("Selected result: Linear algebra"))
  })

  it("opens what was selected, not what moved into its place", async () => {
    const releaseSchedule = holdSchedule()
    serverResults = { chats: [chat("c1", "Algebra club")] }
    const { input } = renderDialog()
    type(input, "algebra")
    await group("Chats")
    press(input, "ArrowDown")
    await releaseSchedule()
    await searchSettled()
    await group("My schedule")

    press(input, "Enter")

    expect(openedUrl()).toBe("/messenger/c1")
  })

  it("passes to the row now in its place when the selected one disappears", async () => {
    const [one, two, three] = ["one", "two", "three"].map((n) => chat(n, `Zzzz ${n}`))
    serverResults = { chats: [one!, two!, three!] }
    const { input, client } = renderDialog()
    const answer = async (chats: object[]) => {
      serverResults = { chats }
      await act(() => client.invalidateQueries({ queryKey: ["search"] }))
    }
    await search(input, "zzzz")
    await group("Chats")
    press(input, "ArrowDown")
    press(input, "ArrowDown")

    await answer([one!, three!])
    await waitFor(() => expect(announced()).toContain("Selected result: Zzzz three"))

    // The last row has no successor: the one before it takes over, and keeps the
    // selection when the others come back.
    await answer([one!])
    await waitFor(() => expect(announced()).toContain("Selected result: Zzzz one"))
    await answer([two!, one!, three!])
    await waitFor(() => expect(rows(screen.getByRole("group"))).toHaveLength(3))
    expect(announced()).toContain("Selected result: Zzzz one")
  })

  it("is announced without a dangling comma when the row has no summary", async () => {
    serverResults = { chats: [chat("c1", "Zzzz club")] }
    const { input } = renderDialog()
    await search(input, "zzzz")
    await group("Chats")

    press(input, "ArrowDown")

    expect(announced()).toBe("Selected result: Zzzz club")
  })

  it("follows its row to the top of the list", async () => {
    const [one, two] = ["one", "two"].map((n) => chat(n, `Zzzz ${n}`))
    serverResults = { chats: [one!, two!] }
    const { input, client } = renderDialog()
    await search(input, "zzzz")
    await group("Chats")
    press(input, "ArrowDown")
    press(input, "ArrowDown")

    serverResults = { chats: [two!, one!] }
    await act(() => client.invalidateQueries({ queryKey: ["search"] }))

    await waitFor(() => expect(rows(screen.getByRole("group"))[0]).toBe("Zzzz two"))
    expect(announced()).toBe("Selected result: Zzzz two")
  })

  it("is dropped when the text is edited", async () => {
    const { input } = renderDialog()
    await search(input, "password")
    await group("Pages and settings")
    press(input, "ArrowDown")
    await waitFor(() => expect(announced()).toContain("Selected result: Password"))

    await search(input, "passwor")

    await waitFor(() => expect(announced()).toBe("Results found: 1"))
  })

  it.each([
    ["is still waiting for the server", false],
    ["has failed on the server", true],
  ])("announces the selection while the search %s", async (_state, failed) => {
    let answer = () => {}
    answerSearch = failed
      ? () => Promise.reject(new Error("503"))
      : () =>
          new Promise((resolve) => {
            answer = () => resolve({ data: { query: "password", results: {} } })
          })
    const { input } = renderDialog()
    type(input, "password")
    await group("Pages and settings")

    press(input, "ArrowDown")

    await waitFor(() => expect(announced()).toContain("Selected result: Password"))
    await act(async () => answer())
    await searchSettled()
  })

  it("announces each of two lessons with the same title", async () => {
    apiGet.mockImplementation((url: string) =>
      url === "/search"
        ? answerSearch()
        : Promise.resolve({ data: LESSONS.map((l) => ({ ...l, subject: "Mathematics" })) })
    )
    const { input } = renderDialog()
    await search(input, "mathem")
    const summaries = within(await group("My schedule"))
      .getAllByRole("button")
      .map((row) => row.querySelectorAll("p")[1]!.textContent)

    press(input, "ArrowDown")
    expect(announced()).toBe(`Selected result: Mathematics, ${summaries[0]}`)
    press(input, "ArrowDown")
    expect(announced()).toBe(`Selected result: Mathematics, ${summaries[1]}`)
  })

  it("announces a highlighted summary as plain text", async () => {
    serverResults = {
      news: [
        {
          id: "n1",
          type: "news",
          title: "Olympiad",
          summary: "\u0000MARK_OPEN\u0000Alg\u0000MARK_CLOSE\u0000ebra rules",
          score: 1,
          url: "/news/n1",
        },
      ],
    }
    const { input } = renderDialog()
    await search(input, "zzzz")
    await group("News and events")

    press(input, "ArrowDown")

    expect(announced()).toBe("Selected result: Olympiad, Algebra rules")
  })
})

describe("search dialog: the typed text belongs to its account", () => {
  it.each([
    ["another account signs in", () => signIn({ id: "user-2", group_id: undefined })],
    ["the user signs out", () => useAuthStore.setState({ user: null, loading: false })],
  ])("forgets the text, and does not send it again, when %s", async (_change, change) => {
    const { input } = renderDialog()
    await search(input, "secret plan")
    await waitFor(() => expect(searchedTexts()).toEqual(["secret plan"]))
    apiGet.mockClear()

    act(() => {
      change()
    })
    await pause()

    expect(input).toHaveValue("")
    expect(searchedTexts()).toEqual([])
  })

  it("keeps the text while the signed-in account cannot be told apart", async () => {
    const { input } = renderDialog()
    await search(input, "zzzz")

    act(() => signIn({ id: "" }))

    expect(input).toHaveValue("zzzz")
  })

  it("keeps the text, and sends nothing, while the account is verified again", async () => {
    const { input } = renderDialog()
    await search(input, "zzzz")
    await screen.findByText("No matching results")
    apiGet.mockClear()

    act(() => useAuthStore.setState({ loading: true }))
    await pause()

    expect(input).toHaveValue("zzzz")
    expect(announced()).toBe("Searching…")
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    expect(searchedTexts()).toEqual([])

    act(() => useAuthStore.setState({ loading: false }))
    expect(await screen.findByText("No matching results")).toBeInTheDocument()
    expect(input).toHaveValue("zzzz")
  })

  it("keeps what was typed before the first account was confirmed", async () => {
    useAuthStore.setState({ user: null, loading: true })
    const { input } = renderDialog()
    type(input, "zzzz")
    await pause()

    expect(requestedUrls()).toEqual([])

    act(() => signIn())
    await screen.findByText("No matching results")

    expect(input).toHaveValue("zzzz")
  })

  it("accepts no more text than the server does", async () => {
    const user = userEvent.setup()
    const { input } = renderDialog()

    await user.click(input)
    await user.paste("a".repeat(300))

    expect(input).toHaveValue("a".repeat(256))
  })
})

describe("search dialog: sources that have not answered", () => {
  const nothing = () => screen.queryByText("No matching results")

  afterEach(() => {
    vi.useRealTimers()
  })

  it("keeps searching while the schedule is on its way", async () => {
    const releaseSchedule = holdSchedule()
    const { input } = renderDialog()
    type(input, "zzzz")
    await waitFor(() => expect(searchedTexts()).toEqual(["zzzz"]))
    await pause()

    expect(nothing()).not.toBeInTheDocument()
    expect(screen.getByLabelText("Searching…", { selector: "[aria-busy]" })).toBeInTheDocument()
    expect(announced()).toBe("Searching…")

    await releaseSchedule()
    await waitFor(() => expect(nothing()).toBeInTheDocument())
  })

  it("has no accessibility violations while a source is still searching", async () => {
    const releaseSchedule = holdSchedule()
    serverResults = { chats: [chat("c1", "ГУК club")] }
    const { input } = renderDialog()
    type(input, "гук")
    // The other sources have answered, so nothing arrives while axe reads the page.
    await group("Campus")
    await group("Chats")
    expect(screen.getByRole("progressbar", { name: "Searching…" })).toBeInTheDocument()

    await checkA11y(screen.getByRole("dialog"))
    await releaseSchedule()
    await searchSettled()
  })

  it("says that a schedule that failed to load was not searched, and retries it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let broken = true
    apiGet.mockImplementation((url: string) => {
      if (url === "/search") return answerSearch()
      return broken ? Promise.reject(new Error("500")) : Promise.resolve({ data: LESSONS })
    })
    const { input } = renderDialog()
    type(input, "algebra")
    // Two retries follow the first attempt, a second and then two seconds apart.
    await act(() => vi.advanceTimersByTimeAsync(5000))

    expect(await screen.findByRole("alert")).toHaveTextContent("An error occurred")
    expect(nothing()).not.toBeInTheDocument()
    expect(announced()).toBe("")

    broken = false
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))

    expect(rows(await group("My schedule"))).toContain("Algebra basics")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await searchSettled()
  })

  it("says offline that a schedule never loaded was not searched", async () => {
    onlineManager.setOnline(false)
    const { input, client } = renderDialog()
    client.setQueryData(["search", "zzzz", "user-1"], { query: "zzzz", results: {} })
    await search(input, "zzzz")

    // Shown in the list and announced.
    expect(
      screen.getAllByText("No connection: news, events and chats were not searched.")
    ).toHaveLength(2)
    expect(nothing()).not.toBeInTheDocument()
  })

  it("keeps the loaded schedule, without an error, when refreshing it fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { input, client } = renderDialog()
    await search(input, "algebra")
    expect(rows(await group("My schedule"))).toContain("Algebra basics")

    let refused = 0
    apiGet.mockImplementation((url: string) => {
      if (url === "/search") return answerSearch()
      refused += 1
      return Promise.reject(new Error("500"))
    })
    await act(async () => {
      void client.invalidateQueries()
      await vi.advanceTimersByTimeAsync(5000)
    })

    expect(refused).toBeGreaterThan(0)
    expect(rows(await group("My schedule"))).toContain("Algebra basics")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    await searchSettled()
  })

  it("retries both server search and failed schedule from the error alert button", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let broken = true
    apiGet.mockImplementation((url: string) => {
      if (broken) return Promise.reject(new Error("500"))
      if (url === "/search") {
        return Promise.resolve({
          data: { query: "algebra", results: { chats: [chat("c1", "Algebra club")] } },
        })
      }
      return Promise.resolve({ data: LESSONS })
    })
    const { input } = renderDialog()
    type(input, "algebra")
    await act(() => vi.advanceTimersByTimeAsync(5000))

    expect(await screen.findByRole("alert")).toHaveTextContent("An error occurred")
    expect(screen.queryByRole("group", { name: "My schedule" })).not.toBeInTheDocument()
    expect(screen.queryByRole("group", { name: "Chats" })).not.toBeInTheDocument()

    broken = false
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))

    expect(rows(await group("My schedule"))).toContain("Algebra basics")
    expect(rows(await group("Chats"))).toEqual(["Algebra club"])
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
    await searchSettled()
  })
})

describe("search dialog: controls and platform shortcuts", () => {
  it("opens on subscribeOpenRequest notifications and unsubscribes on unmount", () => {
    let openRequest: (() => void) | undefined
    const unsubscribe = vi.fn()
    const subscribeOpenRequest = vi.fn((listener: () => void) => {
      openRequest = listener
      return unsubscribe
    })
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    })
    clients.push(client)
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <SearchDialog subscribeOpenRequest={subscribeOpenRequest} />
      </QueryClientProvider>
    )

    expect(subscribeOpenRequest).toHaveBeenCalledTimes(1)
    expect(openRequest).toBeDefined()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    act(() => openRequest?.())
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    act(() => openRequest?.())
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("handles KeyK, uppercase K, unmodified k, and Escape defaultPrevented", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    })
    clients.push(client)
    render(
      <QueryClientProvider client={client}>
        <SearchDialog />
      </QueryClientProvider>
    )

    fireEvent.keyDown(document, { key: "k" })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    const closedEscape = createEvent.keyDown(document, { key: "Escape", cancelable: true })
    fireEvent(document, closedEscape)
    expect(closedEscape.defaultPrevented).toBe(false)

    fireEvent.keyDown(document, { key: "л", code: "KeyK", ctrlKey: true })
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    const preventedEscape = createEvent.keyDown(document, { key: "Escape", cancelable: true })
    preventedEscape.preventDefault()
    fireEvent(document, preventedEscape)
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    const closeEscape = createEvent.keyDown(document, { key: "Escape", cancelable: true })
    fireEvent(document, closeEscape)
    expect(closeEscape.defaultPrevented).toBe(true)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    fireEvent.keyDown(document, { key: "K", code: "", metaKey: true })
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("shows the platform shortcut label for Mac and non-Mac platforms", () => {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "platform")
    try {
      Object.defineProperty(navigator, "platform", { value: "macintel", configurable: true })
      const mac = renderDialog()
      expect(screen.getByText("⌘+K")).toBeInTheDocument()
      expect(screen.queryByText("Ctrl+K")).not.toBeInTheDocument()
      mac.unmount()

      Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true })
      renderDialog()
      expect(screen.getByText("Ctrl+K")).toBeInTheDocument()
      expect(screen.queryByText("⌘+K")).not.toBeInTheDocument()
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, "platform", descriptor)
      } else {
        Reflect.deleteProperty(navigator, "platform")
      }
    }
  })

  it("clears query and selection and focuses the input when clear is clicked", async () => {
    const user = userEvent.setup()
    const { input } = renderDialog()
    await search(input, "password")
    await group("Pages and settings")
    press(input, "ArrowDown")
    expect(announced()).toBe("Selected result: Password, Settings · Security")

    await user.click(screen.getByRole("button", { name: "Clear search" }))

    expect(input).toHaveValue("")
    expect(input).toHaveFocus()

    await search(input, "password")
    await waitFor(() => expect(announced()).toBe("Results found: 1"))
  })

  it("closes on backdrop click, stays open on dialog click, and resets state on reopen", async () => {
    const { input } = renderDialog()
    await search(input, "password")
    await group("Pages and settings")
    press(input, "ArrowDown")
    expect(announced()).toBe("Selected result: Password, Settings · Security")

    fireEvent.click(screen.getByRole("dialog"))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    expect(input).toHaveValue("password")

    fireEvent.click(screen.getByRole("presentation"))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    fireEvent.keyDown(document, { key: "k", ctrlKey: true })
    const reopened = screen.getByRole("textbox")
    expect(reopened).toHaveValue("")
    await search(reopened, "password")
    await waitFor(() => expect(announced()).toBe("Results found: 1"))
  })

  it("hides results immediately when query differs from the debounced query", async () => {
    const { input } = renderDialog()
    await search(input, "password")
    await group("Pages and settings")
    await waitFor(() => expect(announced()).toBe("Results found: 1"))

    type(input, "passwor")
    expect(screen.queryByRole("group")).not.toBeInTheDocument()
    expect(announced()).toBe("")

    await searchSettled()
  })

  it("reloads recent searches when the confirmed account changes while open", () => {
    localStorage.setItem("ue:recent-searches:user-1", JSON.stringify(["alpha"]))
    localStorage.setItem("ue:recent-searches:user-2", JSON.stringify(["beta"]))

    renderDialog()
    expect(screen.getByRole("button", { name: "alpha" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "beta" })).not.toBeInTheDocument()

    act(() => signIn({ id: "user-2", group_id: undefined }))
    expect(screen.getByRole("button", { name: "beta" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "alpha" })).not.toBeInTheDocument()
  })

  it("ignores navigation keys before results are shown", () => {
    const { input } = renderDialog()
    type(input, "a")

    expect(press(input, "ArrowDown").defaultPrevented).toBe(false)
    expect(press(input, "ArrowUp").defaultPrevented).toBe(false)
    expect(press(input, "Enter").defaultPrevented).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe("search dialog: highlighted summaries and result rows", () => {
  it("renders multiple valid highlights and strips every marker from announcements", async () => {
    serverResults = {
      news: [
        {
          id: "n1",
          type: "news",
          title: "Olympiad",
          summary:
            "See \u0000MARK_OPEN\u0000Alg\u0000MARK_CLOSE\u0000ebra and \u0000MARK_OPEN\u0000rul\u0000MARK_CLOSE\u0000es.",
          score: 1,
          url: "/news/n1",
        },
      ],
    }
    const { input } = renderDialog()
    await search(input, "zzzz")
    const row = within(await group("News and events")).getByRole("button")
    const [, summaryEl] = row.querySelectorAll("p")

    expect(summaryEl?.textContent).toBe("See Algebra and rules.")
    const marks = [...(summaryEl?.querySelectorAll("mark") ?? [])]
    expect(marks.map((el) => el.textContent)).toEqual(["Alg", "rul"])

    press(input, "ArrowDown")
    expect(announced()).toBe("Selected result: Olympiad, See Algebra and rules.")
  })

  it.each([
    ["an unclosed open marker", "See \u0000MARK_OPEN\u0000Algebra"],
    [
      "a stray close marker before open",
      "bad\u0000MARK_CLOSE\u0000 \u0000MARK_OPEN\u0000Alg\u0000MARK_CLOSE\u0000ebra",
    ],
    [
      "a duplicate close marker in a segment",
      "\u0000MARK_OPEN\u0000Alg\u0000MARK_CLOSE\u0000ebra\u0000MARK_CLOSE\u0000",
    ],
  ])("falls back to raw text for %s", async (_label, summary) => {
    serverResults = {
      news: [{ id: "n1", type: "news", title: "Olympiad", summary, score: 1, url: "/news/n1" }],
    }
    const { input } = renderDialog()
    await search(input, "zzzz")
    const row = within(await group("News and events")).getByRole("button")
    const [, summaryEl] = row.querySelectorAll("p")

    expect(summaryEl?.querySelectorAll("mark")).toHaveLength(0)
    expect(summaryEl?.textContent).toBe(summary)
  })

  it("omits empty summary paragraphs and distinguishes event badges and active arrows", async () => {
    serverResults = {
      news: [
        { id: "n1", type: "news", title: "Plain news", summary: "", score: 2, url: "/news/n1" },
      ],
      events: [
        {
          id: "e1",
          type: "events",
          title: "Campus fest",
          summary: "Hall A",
          score: 1,
          url: "/events/e1",
        },
      ],
    }
    const { input } = renderDialog()
    await search(input, "zzzz")
    const [newsRow, eventRow] = within(await group("News and events")).getAllByRole("button")

    expect(newsRow?.querySelectorAll("p")).toHaveLength(1)
    expect(eventRow?.querySelectorAll("p")).toHaveLength(2)
    expect(newsRow?.firstElementChild).toHaveClass(
      "bg-brand/[calc(var(--opacity-subtle)*100%)]",
      "text-brand"
    )
    expect(newsRow?.firstElementChild).not.toHaveClass("bg-success-bg", "text-success-text")
    expect(eventRow?.firstElementChild).toHaveClass("bg-success-bg", "text-success-text")
    expect(eventRow?.firstElementChild).not.toHaveClass("text-brand")

    press(input, "ArrowDown")
    expect(newsRow?.lastElementChild).toHaveClass("opacity-100")
    expect(eventRow?.lastElementChild).toHaveClass("opacity-0")
  })

  it("falls back to root when a server result url is external", async () => {
    serverResults = {
      news: [
        {
          id: "n1",
          type: "news",
          title: "External",
          summary: "",
          score: 1,
          url: "https://evil.example/phish",
        },
      ],
    }
    const { input } = renderDialog()
    await search(input, "zzzz")
    fireEvent.click(
      within(await group("News and events")).getByRole("button", { name: "External" })
    )

    expect(openedUrl()).toBe("/")
  })
})

describe("search dialog: keyboard navigation and error edge cases", () => {
  it("clears selection on ArrowUp and ignores Enter without selection", async () => {
    const { input } = renderDialog()
    await search(input, "password")
    await group("Pages and settings")
    await waitFor(() => expect(announced()).toBe("Results found: 1"))

    expect(press(input, "Enter").defaultPrevented).toBe(false)
    expect(navigate).not.toHaveBeenCalled()

    expect(press(input, "ArrowDown").defaultPrevented).toBe(true)
    expect(announced()).toBe("Selected result: Password, Settings · Security")

    expect(press(input, "ArrowUp").defaultPrevented).toBe(true)
    expect(announced()).toBe("Results found: 1")

    expect(press(input, "Enter").defaultPrevented).toBe(false)
    expect(navigate).not.toHaveBeenCalled()
  })

  it("brings the selected row into view", async () => {
    const scrolled: Element[] = []
    const scrollIntoView = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(function (this: Element) {
        scrolled.push(this)
      })
    try {
      serverResults = { chats: [chat("c1", "Zzzz one"), chat("c2", "Zzzz two")] }
      const { input } = renderDialog()
      await search(input, "zzzz")
      const found = within(await group("Chats")).getAllByRole("button")

      press(input, "ArrowDown")
      press(input, "ArrowDown")

      expect(scrolled.at(-1)).toBe(found[1])
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" })
    } finally {
      scrollIntoView.mockRestore()
    }
  })

  it("keeps ArrowDown and ArrowUp working when server fails and local results exist", async () => {
    answerSearch = () => Promise.reject(new Error("503"))
    const { input } = renderDialog()
    await search(input, "password")
    await screen.findByRole("alert")
    const row = within(await group("Pages and settings")).getByRole("button", {
      name: /^Password/u,
    })

    expect(press(input, "ArrowDown").defaultPrevented).toBe(true)
    expect(announced()).toBe("Selected result: Password, Settings · Security")
    expect(row).toHaveClass("text-brand")

    expect(press(input, "ArrowUp").defaultPrevented).toBe(true)
    expect(announced()).toBe("")
    expect(row).not.toHaveClass("text-brand")
  })

  it("updates the remembered index when the selected row moves", async () => {
    const [one, two, three] = ["one", "two", "three"].map((n) => chat(n, `Zzzz ${n}`))
    serverResults = { chats: [one!, two!] }
    const { input, client } = renderDialog()
    await search(input, "zzzz")
    await group("Chats")

    press(input, "ArrowDown")
    press(input, "ArrowDown")
    expect(announced()).toBe("Selected result: Zzzz two")

    serverResults = { chats: [two!, one!] }
    await act(() => client.invalidateQueries({ queryKey: ["search"] }))
    await waitFor(() => expect(rows(screen.getByRole("group"))[0]).toBe("Zzzz two"))

    serverResults = { chats: [one!, three!] }
    await act(() => client.invalidateQueries({ queryKey: ["search"] }))
    await waitFor(() => expect(announced()).toBe("Selected result: Zzzz one"))
  })

  it("hides stale server results when a refetch fails", async () => {
    serverResults = { chats: [chat("c1", "Zzzz club")] }
    const { input, client } = renderDialog()
    await search(input, "zzzz")
    await group("Chats")

    answerSearch = () => Promise.reject(new Error("503"))
    await act(() => client.invalidateQueries({ queryKey: ["search"] }))

    await screen.findByRole("alert")
    expect(screen.queryByRole("group", { name: "Chats" })).not.toBeInTheDocument()
  })

  it("does not announce offline when cached server results exist even if schedule is paused", async () => {
    onlineManager.setOnline(false)
    const { input, client } = renderDialog()
    client.setQueryData(
      ["search", "zzzz", "user-1"],
      { query: "zzzz", results: { chats: [chat("c1", "Zzzz club")] } },
      { updatedAt: 1 }
    )
    await search(input, "zzzz")

    expect(rows(await group("Chats"))).toEqual(["Zzzz club"])
    await waitFor(() => expect(announced()).toBe("Results found: 1"))
    expect(
      screen.queryByText("No connection: news, events and chats were not searched.")
    ).not.toBeInTheDocument()
  })

  it("clears selection across account switch before clicking a recent search", async () => {
    saveRecentSearch("user-2", "password")
    const { input } = renderDialog()
    await search(input, "password")
    await waitFor(() => expect(announced()).toBe("Results found: 1"))

    press(input, "ArrowDown")
    expect(announced()).toBe("Selected result: Password, Settings · Security")

    act(() => {
      useAuthStore.setState({
        user: { id: "user-2", role: "student", group_id: "group-1" } as UserState,
        loading: false,
      })
    })
    expect(input).toHaveValue("")

    fireEvent.click(await screen.findByRole("button", { name: "password" }))
    await searchSettled()
    await waitFor(() => expect(announced()).toBe("Results found: 1"))
  })

  it("updates the remembered key when a replacement row lands at the same index", async () => {
    const [zero, one, two, three] = ["zero", "one", "two", "three"].map((n) => chat(n, `Zzzz ${n}`))
    serverResults = { chats: [one!, two!] }
    const { input, client } = renderDialog()
    await search(input, "zzzz")
    await group("Chats")

    press(input, "ArrowDown")
    expect(announced()).toBe("Selected result: Zzzz one")

    act(() => {
      client.setQueryData(["search", "zzzz", "user-1"], {
        query: "zzzz",
        results: { chats: [two!, three!] },
      })
    })
    await waitFor(() => expect(announced()).toBe("Selected result: Zzzz two"))

    act(() => {
      client.setQueryData(["search", "zzzz", "user-1"], {
        query: "zzzz",
        results: { chats: [zero!, two!, three!] },
      })
    })
    await waitFor(() => expect(rows(screen.getByRole("group"))[0]).toBe("Zzzz zero"))
    expect(announced()).toBe("Selected result: Zzzz two")
  })
})

describe("search dialog: unconfirmed auth states", () => {
  const GENERATION_KEY = "ecosystem.session.generation.v1"

  const resetBrowserSession = async () => {
    await act(async () => {
      localStorage.clear()
      rotateBrowserSession()
      localStorage.clear()
      acceptBrowserSessionGeneration()
      await Promise.resolve()
    })
  }

  beforeEach(async () => {
    await resetBrowserSession()
  })

  afterEach(async () => {
    vi.useRealTimers()
    cleanup()
    await resetBrowserSession()
  })

  it("sends no search request and caches nothing for the encrypted-cache placeholder user", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    signIn({ id: "-1", role: "student" })
    const { input, client } = renderDialog()
    type(input, "algebra")
    await act(() => vi.advanceTimersByTimeAsync(300))

    expect(screen.queryByText(i18n.t("common:search.hint"))).not.toBeInTheDocument()
    expect(screen.queryByRole("group")).not.toBeInTheDocument()
    expect(requestedUrls()).toEqual([])
    expect(client.getQueryData(["search", "algebra", null])).toBeUndefined()
    expect(client.getQueryState(["search", "algebra", null])?.dataUpdatedAt ?? 0).toBe(0)
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    expect(announced()).toBe("Searching…")
  })

  it("sends no search request and caches nothing while loading on mount with a non-null user", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    useAuthStore.setState({
      user: { id: "user-1", role: "student", group_id: "group-1" } as UserState,
      loading: true,
    })
    const { input, client } = renderDialog()
    type(input, "secret")
    await act(() => vi.advanceTimersByTimeAsync(300))

    expect(screen.queryByText(i18n.t("common:search.hint"))).not.toBeInTheDocument()
    expect(screen.queryByRole("group")).not.toBeInTheDocument()
    expect(requestedUrls()).toEqual([])
    expect(client.getQueryData(["search", "secret", null])).toBeUndefined()
    expect(client.getQueryState(["search", "secret", null])?.dataUpdatedAt ?? 0).toBe(0)
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    expect(announced()).toBe("Searching…")
  })

  it("disables search and caches nothing when another tab replaces the browser session while mounted", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const initial: { nonce: string | null } = { nonce: null }
    await act(async () => {
      initial.nonce = establishBrowserSession("hash-a", null)
      await Promise.resolve()
    })
    expect(initial.nonce).not.toBeNull()

    serverResults = { chats: [chat("c1", "Secret club")] }
    const { input, client } = renderDialog()
    type(input, "secret")
    await act(() => vi.advanceTimersByTimeAsync(300))
    await group("Chats")
    expect(screen.getByText("Secret club")).toBeInTheDocument()
    apiGet.mockClear()

    const nextGeneration = JSON.stringify({ nonce: "other-tab-nonce", hash: "hash-b" })
    localStorage.setItem(GENERATION_KEY, nextGeneration)
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: GENERATION_KEY, newValue: nextGeneration })
      )
      await Promise.resolve()
    })

    expect(screen.queryByText("Secret club")).not.toBeInTheDocument()
    expect(screen.queryByText("No matching results")).not.toBeInTheDocument()
    expect(announced()).toBe("Searching…")

    await act(() => client.invalidateQueries({ queryKey: ["search"] }))
    await act(() => vi.advanceTimersByTimeAsync(300))

    expect(requestedUrls()).toEqual([])
    expect(client.getQueryData(["search", "secret", null])).toBeUndefined()
    expect(client.getQueryState(["search", "secret", null])?.dataUpdatedAt ?? 0).toBe(0)

    type(input, "private")
    await act(() => vi.advanceTimersByTimeAsync(300))

    expect(screen.queryByText(i18n.t("common:search.hint"))).not.toBeInTheDocument()
    expect(requestedUrls()).toEqual([])
    expect(client.getQueryData(["search", "private", null])).toBeUndefined()
    expect(client.getQueryState(["search", "private", null])?.dataUpdatedAt ?? 0).toBe(0)
  })
})
