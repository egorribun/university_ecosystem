import { expectInlineStyle } from "@/tests/helpers/expectInlineStyle"
/**
 * Session 11 coverage: src/components/schedule/ScheduleDesktopTable.tsx
 *
 * The ARIA-grid component. All schedule data arrives as PROPS (the
 * `useScheduleData` import is type-only — never mock it). The only hooks the
 * component CALLS are useTranslation (real i18n), useSchedulePage (real
 * <SchedulePageProvider>), and the zustand scheduleUIStore (reset per-test).
 *
 * Gotchas baked in (verified from source):
 *  - LessonCard is rendered WITHOUT `onOpen` → it has NO role → query cards via
 *    getByLabelText, never getByRole("button"). Delete buttons ARE real <button>.
 *  - aria-labels use an en-dash `–` (U+2013) in the time range, NOT a hyphen.
 *  - compactMode MUST be false (reset in beforeEach) for the details row to render.
 *  - authProvider:false — the component reads `user` from props, not AuthContext.
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fireEvent, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import postcss, { type AnyNode, type Rule } from "postcss"
import type { ComponentProps } from "react"
import ts from "typescript"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ScheduleDesktopTable } from "@/components/schedule/ScheduleDesktopTable"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

const LESSON_MON_1: Lesson = {
  id: "l1",
  weekday: "monday",
  parity: "both",
  start_time: "09:00",
  end_time: "10:30",
  subject: "Linear Algebra",
  teacher: "Ada Lovelace",
  room: "101",
  lesson_type: "lecture",
  group_id: "g1",
}

const LESSON_MON_2: Lesson = {
  id: "l2",
  weekday: "monday",
  parity: "both",
  start_time: "10:40",
  end_time: "12:10",
  subject: "Programming",
  teacher: "Alan Turing",
  room: "202",
  lesson_type: "practice",
  group_id: "g1",
}

const LESSON_WED_1: Lesson = {
  id: "l3",
  weekday: "wednesday",
  parity: "both",
  start_time: "13:00",
  end_time: "14:30",
  subject: "Databases",
  teacher: "Edgar Codd",
  room: "303",
  lesson_type: "lab",
  group_id: "g1",
}

const ALL_LESSONS: Lesson[] = [LESSON_MON_1, LESSON_MON_2, LESSON_WED_1]

type Props = ComponentProps<typeof ScheduleDesktopTable>

function jsxClassTokens(opening: ts.JsxOpeningLikeElement): string[] {
  for (const attr of opening.attributes.properties) {
    if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name) || attr.name.text !== "className") {
      continue
    }
    const init = attr.initializer
    if (init && ts.isStringLiteral(init)) {
      return init.text.trim().split(/\s+/).filter(Boolean)
    }
    if (
      init &&
      ts.isJsxExpression(init) &&
      init.expression &&
      ts.isStringLiteralLike(init.expression)
    ) {
      return init.expression.text.trim().split(/\s+/).filter(Boolean)
    }
  }
  return []
}

function findJsxElement(
  root: ts.Node,
  tagName: string,
  requiredClasses: readonly string[]
): ts.JsxElement | undefined {
  let match: ts.JsxElement | undefined
  const visit = (node: ts.Node) => {
    if (match) return
    if (ts.isJsxElement(node)) {
      const opening = node.openingElement
      if (ts.isIdentifier(opening.tagName) && opening.tagName.text === tagName) {
        const classes = jsxClassTokens(opening)
        if (requiredClasses.every((token) => classes.includes(token))) {
          match = node
          return
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return match
}

const scheduleCss = postcss.parse(
  readFileSync(resolve(process.cwd(), "src/styles/tokens/schedule.css"), "utf8")
)

/** Declarations of one selector outside media/container/supports conditions. */
function declarationsFor(selector: string) {
  const values = new Map<string, string>()
  scheduleCss.walkRules((rule) => {
    if (!rule.selectors.includes(selector)) return
    for (let parent: AnyNode | undefined = rule.parent; parent; parent = parent.parent) {
      if (parent.type === "atrule" && parent.name !== "layer") return
    }
    rule.walkDecls((declaration) => {
      values.set(declaration.prop, declaration.value)
    })
  })
  return values
}

let resizeObserverCallback: ResizeObserverCallback | undefined
const resizeObserverDisconnect = vi.fn()

function ContextProbe() {
  const { addDay, activeDialog, selectedLesson } = useSchedulePage()
  return (
    <>
      <div data-testid="schedule-context-probe">{`${addDay ?? ""}:${activeDialog ?? ""}`}</div>
      <div data-testid="schedule-selected-lesson">{selectedLesson?.id ?? ""}</div>
    </>
  )
}

function baseProps(overrides: Partial<Props> = {}): Props {
  return {
    schedule: ALL_LESSONS,
    rawSchedule: ALL_LESSONS,
    weekdayBackend: [...WEEKDAYS],
    weekdayLabels: [...WEEKDAY_LABELS],
    hasToday: true,
    todayIdx: 0,
    conflictedIds: new Set<string>(),
    user: null,
    refresh: vi.fn(),
    currentLesson: null,
    currentProgress: 0,
    isOnline: true,
    onDeleteLesson: vi.fn(),
    getLessonTypeColor: () => "var(--badge-lec)",
    getLessonTypeLabel: (val) => val ?? "Lecture",
    ...overrides,
  }
}

function renderTable(props: Props) {
  return renderWithRouter({
    ui: () => (
      <SchedulePageProvider>
        <ScheduleDesktopTable {...props} />
        <ContextProbe />
      </SchedulePageProvider>
    ),
    authProvider: false,
  })
}

beforeEach(() => {
  resizeObserverCallback = undefined
  resizeObserverDisconnect.mockReset()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn()
      disconnect() {
        resizeObserverDisconnect()
      }

      constructor(callback: ResizeObserverCallback) {
        resizeObserverCallback = callback
      }
    }
  )
  // scheduleUIStore persists hiddenWeekdays + compactMode to localStorage; reset
  // to defaults so all 6 days are visible and cards render non-compact (required
  // for the details row).
  useScheduleUIStore.setState({ hiddenWeekdays: [], compactMode: false })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("ScheduleDesktopTable", () => {
  it("renders an ARIA grid with rows, columnheaders, rowheaders, and gridcells", async () => {
    await renderTable(baseProps())

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid).toBeInTheDocument()
    // colCount = visibleDays(6) + 1 = 7; rowCount = tableRows(2) + 1 = 3.
    expect(grid).toHaveAttribute("aria-colcount", "7")
    expect(grid).toHaveAttribute("aria-rowcount", "3")

    // 1 header row + 2 data rows (Monday has 2 lessons → buildTable yields 2 rows).
    expect(within(grid).getAllByRole("row")).toHaveLength(3)

    const columnHeaders = within(grid).getAllByRole("columnheader")
    expect(columnHeaders).toHaveLength(7)
    expect(within(grid).getByRole("columnheader", { name: /№/ })).toBeInTheDocument()
    expect(within(grid).getByRole("columnheader", { name: /Mon/ })).toBeInTheDocument()
    expect(within(grid).getByRole("columnheader", { name: /Wed/ })).toBeInTheDocument()

    const rowHeaders = within(grid).getAllByRole("rowheader")
    expect(rowHeaders).toHaveLength(2)
    expect(rowHeaders[0]).toHaveTextContent("1")
    expect(rowHeaders[1]).toHaveTextContent("2")

    // 2 rows × 6 day columns = 12 gridcells (lesson + empty mix).
    expect(within(grid).getAllByRole("gridcell")).toHaveLength(12)

    // canEdit=false (user:null) → no delete affordances anywhere.
    expect(within(grid).queryByRole("button", { name: "Delete lesson" })).toBeNull()
    expectInlineStyle(grid, {
      gridTemplateColumns:
        "var(--sched-grid-header-w) repeat(6, minmax(var(--sched-grid-col-min), 1fr))",
      minWidth: "calc(var(--sched-grid-header-w) + 6 * var(--sched-grid-col-min))",
    })
  })

  it("lays the grid out with CSS Grid and keeps every row transparent to it", async () => {
    await renderTable(baseProps())

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expectInlineStyle(grid, { display: "grid" })
    // Header row and data rows must not create their own boxes, or the grid
    // columns would collapse into a single cell per row.
    const rows = within(grid).getAllByRole("row")
    expect(rows).toHaveLength(3)
    for (const row of rows) {
      expectInlineStyle(row, { display: "contents" })
    }
  })

  it("keeps the empty-state row transparent to the grid layout", async () => {
    await renderTable(baseProps({ schedule: [], rawSchedule: [] }))

    const grid = screen.getByRole("grid", { name: "Schedule" })
    const rows = within(grid).getAllByRole("row")
    // Header row + the empty-state row that spans every column.
    expect(rows).toHaveLength(2)
    expect(rows[1]).toHaveAttribute("aria-rowindex", "2")
    expect(within(rows[1]!).getByRole("gridcell")).toBeInTheDocument()
    for (const row of rows) {
      expectInlineStyle(row, { display: "contents" })
    }
  })

  it("highlights only today's column label in the header", async () => {
    await renderTable(baseProps({ todayIdx: 2 }))

    const grid = screen.getByRole("grid", { name: "Schedule" })
    const headers = within(grid).getAllByRole("columnheader")
    // headers[0] is the row-number column; Wed is the third weekday.
    expect(within(headers[3]!).getByText("Wed")).toHaveClass("tracking-tight", "text-brand")
    expect(within(headers[1]!).getByText("Mon")).toHaveClass("tracking-tight")
    expect(within(headers[1]!).getByText("Mon")).not.toHaveClass("text-brand")
    expect(within(headers[2]!).getByText("Tue")).not.toHaveClass("text-brand")
  })

  it("marks the lesson cells of today's column but not the other columns", async () => {
    await renderTable(baseProps({ todayIdx: 0 }))

    const grid = screen.getByRole("grid", { name: "Schedule" })
    // Monday holds lessons in both rows; Wednesday holds one in row 0.
    expect(grid.querySelector("#sched-cell-0-0")).toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-1-0")).toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-0-2")).not.toHaveClass("sched-today-col")
  })

  it("does not mark any cell as today when there is no today column", async () => {
    await renderTable(
      baseProps({
        hasToday: false,
        todayIdx: 0,
        currentLesson: LESSON_MON_1,
        currentProgress: 42,
      })
    )

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid.querySelector("#sched-cell-0-0")).not.toHaveClass("sched-today-col")
    expect(grid.querySelector("#sched-cell-0-1")).not.toHaveClass("sched-today-col")
    expect(grid.querySelector(".sched-today-col")).toBeNull()
    expect(screen.getByRole("button", { name: /Linear Algebra/ })).not.toHaveAttribute(
      "aria-current",
      "time"
    )
  })

  it("snaps day columns to the edge of the sticky row-number column, not under it", async () => {
    await renderTable(baseProps())

    // JSDOM has no scroll-snap engine, so pin the CSS contract instead. With
    // scroll-snap-type on the wrapper and snap-align:start on each day, the
    // browser re-snaps an overflowing grid to the nearest day start. Without a
    // matching scroll-padding that start is scrollLeft = sticky column width,
    // which hid the beginning of Monday behind the "№" column at 1440px.
    const wrapper = declarationsFor(".sched-scroll-wrapper")
    expect(wrapper.get("overflow-x")).toBe("auto")
    expect(wrapper.get("scroll-snap-type")).toBe("x proximity")
    expect(wrapper.get("scroll-padding-inline-start")).toBe("var(--sched-grid-header-w)")
    expect(declarationsFor(".sched-day-snap").get("scroll-snap-align")).toBe("start")
    const sticky = declarationsFor(".sched-sticky-col")
    expect(sticky.get("position")).toBe("sticky")
    expect(sticky.get("left")).toBe("0")

    // The snap inset and the sticky column are the same token, so the first
    // day starts exactly where the sticky column ends.
    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid.parentElement).toHaveClass("sched-scroll-wrapper")
    expect(grid.style.gridTemplateColumns.startsWith("var(--sched-grid-header-w) ")).toBe(true)
    for (const rowHeader of within(grid).getAllByRole("rowheader")) {
      expect(rowHeader).toHaveClass("sched-sticky-col")
    }
    for (const cell of within(grid).getAllByRole("gridcell")) {
      expect(cell).toHaveClass("sched-day-snap")
    }
  })

  it("applies the narrow-container column minimum where the grid template reads it", async () => {
    await renderTable(baseProps())

    const grid = screen.getByRole("grid", { name: "Schedule" })
    const container = grid.closest(".schedule-grid-container")
    expect(container).not.toBeNull()
    expect(declarationsFor(".schedule-grid-container").get("container-name")).toBe("sched-grid")
    expect(grid.style.gridTemplateColumns).toContain("var(--sched-grid-col-min)")

    const targets: string[] = []
    scheduleCss.walkAtRules("container", (atRule) => {
      if (!atRule.params.startsWith("sched-grid ")) return
      atRule.walkDecls("--sched-grid-col-min", (declaration) => {
        targets.push(...(declaration.parent as Rule).selectors)
      })
    })
    expect(targets.length).toBeGreaterThan(0)
    for (const selector of targets) {
      // The custom property only reaches the inline template when it is set on
      // the grid or an ancestor; a container query cannot style its own
      // container, and a value on the cells was never read.
      const target = grid.closest(selector)
      expect(target, selector).not.toBeNull()
      expect(target).not.toBe(container)
      expect(container?.contains(target)).toBe(true)
    }
  })

  it("fits six day columns beside the mini-calendar at a 1440px viewport", async () => {
    // Layout budget of pages/Schedule.tsx at the lg breakpoint: page padding
    // lg:px-14 (3.5rem per side), lg:gap-6 (1.5rem) and the lg:w-[21rem] (21rem)
    // calendar aside, plus a 17px classic scrollbar.
    const schedulePage = readFileSync(resolve(process.cwd(), "src/pages/Schedule.tsx"), "utf8")
    const scheduleAst = ts.createSourceFile(
      "Schedule.tsx",
      schedulePage,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    )
    const themeRoot = findJsxElement(scheduleAst, "div", [
      "schedule-theme",
      "px-4",
      "sm:px-6",
      "md:px-10",
      "lg:px-14",
    ])
    expect(themeRoot).toBeDefined()
    if (!themeRoot) throw new Error("Schedule page is missing the schedule-theme root div")
    const layoutRow = findJsxElement(themeRoot, "div", ["flex", "gap-4", "lg:gap-6"])
    expect(layoutRow).toBeDefined()
    if (!layoutRow) throw new Error("Schedule page is missing the flex layout row")
    const calendarAside = findJsxElement(layoutRow, "aside", [
      "hidden",
      "w-48",
      "shrink-0",
      "md:block",
      "lg:w-[21rem]",
    ])
    expect(calendarAside).toBeDefined()
    const rem = 16
    const wrapperWidth = 1440 - 17 - 2 * 3.5 * rem - 1.5 * rem - 21 * rem

    const length = (value: string | undefined, unit: "px" | "rem") => {
      expect(value?.endsWith(unit), `${value} in ${unit}`).toBe(true)
      return Number.parseFloat(value!) * (unit === "rem" ? rem : 1)
    }
    const tokens = declarationsFor(".schedule-theme")
    const columnMin = length(tokens.get("--sched-grid-col-min"), "px")
    const header = length(tokens.get("--sched-grid-header-w"), "rem")
    // The grid is a flat surface framed by Tailwind's 1px `border`.
    await renderTable(baseProps())
    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid).toHaveClass("rounded-xl", "border", "border-border-subtle", "bg-surface")
    const border = 1
    const days = 6
    const gridWidth = (min: number) => header + days * min + 2 * border

    // The grid's border-box min-width fits, so there is no horizontal scroll
    // and no snap offset at 1440px, and this is the largest whole-pixel
    // minimum that does (keeping the columns as wide as the layout allows).
    expect(Number.isInteger(columnMin)).toBe(true)
    expect(gridWidth(columnMin)).toBeLessThanOrEqual(wrapperWidth)
    expect(gridWidth(columnMin + 1)).toBeGreaterThan(wrapperWidth)
  })

  it("places lessons in their correct day columns", async () => {
    await renderTable(baseProps())

    // Desktop cards pass onOpen → role="button" whose accessible name comes from
    // visible content (WCAG 2.5.3 label-content-name-mismatch).
    expect(
      screen.getByRole("button", { name: /09:00–10:30.*Linear Algebra.*101/ })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: /10:40–12:10.*Programming.*202/ })
    ).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /13:00–14:30.*Databases.*303/ })).toBeInTheDocument()

    expect(screen.getByText("Linear Algebra")).toBeInTheDocument()
    expect(screen.getByText("Programming")).toBeInTheDocument()
    expect(screen.getByText("Databases")).toBeInTheDocument()
    expect(screen.getAllByText(/Linear Algebra|Programming|Databases/)).toHaveLength(3)
  })

  it("marks the current weekday and preserves stable ARIA row/column indexes", async () => {
    await renderTable(baseProps({ todayIdx: 2 }))
    const grid = screen.getByRole("grid", { name: "Schedule" })
    const headers = within(grid).getAllByRole("columnheader")
    expect(headers[0]).toHaveAttribute("aria-colindex", "1")
    expect(headers[3]).toHaveAttribute("aria-colindex", "4")
    expect(headers[3]).toHaveAttribute("aria-current", "date")
    expect(headers[3]).toHaveClass("sched-today-header")
    expect(within(headers[3]!).getByText("Today")).toBeInTheDocument()

    const rows = within(grid).getAllByRole("row")
    expect(rows[0]).toHaveAttribute("aria-rowindex", "1")
    expect(rows[1]).toHaveAttribute("aria-rowindex", "2")
    expect(within(rows[1]!).getAllByRole("gridcell")[0]).toHaveAttribute("aria-colindex", "2")
  })

  it("marks a conflicted lesson with the conflict label, title, and indicator", async () => {
    await renderTable(baseProps({ conflictedIds: new Set(["l1"]) }))

    const conflictCard = screen.getByRole("button", {
      name: /Linear Algebra.*Schedule conflict/,
    })
    expect(conflictCard).toBeInTheDocument()
    expect(conflictCard).toHaveAttribute("title", "Linear Algebra · Schedule conflict")
    const conflictCardRoot = document.getElementById("lesson-card-l1")!
    expect(conflictCardRoot.className).toContain("sched-conflict")
    expect(within(conflictCardRoot).getByText("Schedule conflict")).toBeInTheDocument()

    // Non-conflicted lesson keeps the plain visible name without Schedule conflict.
    const cleanCard = screen.getByRole("button", { name: /Programming.*202/ })
    expect(cleanCard).toBeInTheDocument()
    const cleanCardRoot = document.getElementById("lesson-card-l2")!
    expect(within(cleanCardRoot).queryByText("Schedule conflict")).toBeNull()
  })

  it("fires onDeleteLesson with the lesson id when an admin clicks delete", async () => {
    const onDeleteLesson = vi.fn()
    await renderTable(baseProps({ user: { role: "admin" } as Props["user"], onDeleteLesson }))

    const targetCard = screen.getByRole("button", { name: /Linear Algebra.*101/ })
    const targetCardRoot = document.getElementById("lesson-card-l1")!
    const deleteBtn = within(targetCardRoot).getByRole("button", { name: "Delete lesson" })
    expect(targetCard.contains(deleteBtn)).toBe(false)
    expect(deleteBtn).toHaveAttribute("id", "delete-lesson-l1")

    fireEvent.click(deleteBtn)

    expect(onDeleteLesson).toHaveBeenCalledTimes(1)
    expect(onDeleteLesson).toHaveBeenCalledWith("l1")
    expect(screen.getByTestId("schedule-context-probe")).toHaveTextContent(":")
  })

  it("opens the lesson details dialog on click and keyboard activation in desktop view", async () => {
    const user = userEvent.setup()
    await renderTable(baseProps())

    const firstCard = screen.getByRole("button", { name: /Linear Algebra.*101/ })
    fireEvent.click(firstCard)
    expect(screen.getByTestId("schedule-context-probe")).toHaveTextContent(":details")
    expect(screen.getByTestId("schedule-selected-lesson")).toHaveTextContent("l1")

    const secondCard = screen.getByRole("button", { name: /Programming.*202/ })
    secondCard.focus()
    await user.keyboard("{Enter}")
    expect(screen.getByTestId("schedule-context-probe")).toHaveTextContent(":details")
    expect(screen.getByTestId("schedule-selected-lesson")).toHaveTextContent("l2")
  })

  it("opens the add dialog for the selected weekday", async () => {
    await renderTable(baseProps({ user: { role: "admin" } as Props["user"] }))

    // The real i18n instance is initialized to English in the shared test
    // setup, so assert the translated accessible contract rather than the
    // internal translation key.
    const addButtons = screen.getAllByRole("button", { name: /^Add lesson for / })
    expect(addButtons).toHaveLength(WEEKDAYS.length)
    expect(addButtons.map((button) => button.getAttribute("aria-label"))).toEqual(
      WEEKDAY_LABELS.map((day) => `Add lesson for ${day}`)
    )
    fireEvent.click(addButtons[0]!)

    expect(screen.getByTestId("schedule-context-probe")).toHaveTextContent("monday:add")
  })

  it("renders the EmptyState when there are no lessons (online)", async () => {
    await renderTable(baseProps({ schedule: [], rawSchedule: [], isOnline: true }))

    expect(screen.getByText("No lessons scheduled")).toBeInTheDocument()
    expect(screen.getByText("Select a group to view schedule")).toBeInTheDocument()
    // EmptyState title renders as a heading (titleAs default "h2").
    expect(screen.getByRole("heading", { name: "No lessons scheduled" })).toBeInTheDocument()
    expect(screen.queryByLabelText(/Linear Algebra/)).toBeNull()

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(within(grid).getAllByRole("columnheader")).toHaveLength(7)
    // No data rows → aria-rowcount = 0 + 1 = 1.
    expect(grid).toHaveAttribute("aria-rowcount", "1")
  })

  it.each([
    [[], "No schedule added yet"],
    [ALL_LESSONS, "All lessons are hidden by current filters"],
  ])("does not ask a chosen group to be chosen: %#", async (rawSchedule, description) => {
    await renderTable(baseProps({ schedule: [], rawSchedule, hasSelectedGroup: true }))

    expect(screen.getByText(description, { exact: false })).toBeInTheDocument()
    expect(screen.queryByText("Select a group to view schedule")).toBeNull()
  })

  it("renders OfflineFallback (not EmptyState) when offline with no cached schedule", async () => {
    const refresh = vi.fn()
    await renderTable(baseProps({ schedule: [], rawSchedule: [], isOnline: false, refresh }))

    // Offline branch → OfflineFallback, NOT EmptyState. Distinguish by the absence
    // of the EmptyState string + the retry button wiring (namespace-agnostic).
    expect(screen.queryByText("No lessons scheduled")).toBeNull()

    const buttons = screen.getAllByRole("button")
    expect(buttons.length).toBeGreaterThanOrEqual(2)

    // First button is OfflineFallback's solid "Retry" → onClick calls onRetry (refresh).
    fireEvent.click(buttons[0]!)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("hides weekday columns present in hiddenWeekdays (store-driven)", async () => {
    // Hide Tuesday (1) + Saturday (5) → 4 visible days.
    useScheduleUIStore.setState({ hiddenWeekdays: [1, 5], compactMode: false })
    await renderTable(baseProps())

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(grid).toHaveAttribute("aria-colcount", "5") // 4 days + 1
    expect(within(grid).getAllByRole("columnheader")).toHaveLength(5)
    expect(within(grid).queryByRole("columnheader", { name: /Tue/ })).toBeNull()
    expect(within(grid).queryByRole("columnheader", { name: /Sat/ })).toBeNull()
    expect(within(grid).getByRole("columnheader", { name: /Mon/ })).toBeInTheDocument()
  })

  it("falls back to backend weekday names when a display label is missing", async () => {
    await renderTable(baseProps({ weekdayLabels: [] }))

    const grid = screen.getByRole("grid", { name: "Schedule" })
    expect(within(grid).getByRole("columnheader", { name: /monday/ })).toBeInTheDocument()
  })

  it("labels empty grid cells with WCAG-aligned accessible names", async () => {
    // One Monday lesson → row 0 Monday filled, the other 5 day-columns are free days.
    await renderTable(baseProps({ schedule: [LESSON_MON_1], rawSchedule: [LESSON_MON_1] }))

    const grid = screen.getByRole("grid", { name: "Schedule" })
    // Row 0 free-day cells expose their visible "No lessons" text directly as
    // their accessible name (WCAG 2.5.3 label-content-name-mismatch).
    expect(within(grid).getAllByRole("gridcell", { name: "No lessons" })).toHaveLength(5)
    // The filled Monday cell carries the stable keyboard-nav id.
    expect(grid.querySelector("#sched-cell-0-0")).not.toBeNull()
  })

  it("leaves empty cells blank and marks a free day with one quiet label", async () => {
    // Monday has two lessons and Wednesday one, so Wednesday's second cell is
    // empty inside a day with lessons; Tuesday, Thursday-Saturday are free.
    await renderTable(baseProps())

    const grid = screen.getByRole("grid", { name: "Schedule" })
    const blankCells = within(grid).getAllByRole("gridcell", { name: "No lesson" })
    const freeDayCells = within(grid).getAllByRole("gridcell", { name: "No lessons" })
    expect(blankCells).toHaveLength(5)
    expect(freeDayCells).toHaveLength(4)
    // The stage-2 review read the old grey placeholder blocks as loading
    // skeletons: no empty cell renders a placeholder surface any more.
    expect(grid.querySelector(".sched-empty-cell")).toBeNull()
    expect(declarationsFor(".sched-empty-cell").size).toBe(0)
    for (const cell of [...blankCells, ...freeDayCells]) {
      expect(cell).not.toHaveAttribute("aria-busy")
      expect(cell.querySelector("[class*='skeleton']")).toBeNull()
    }

    // A free day shows "No lessons" once, in its first row, and uses that
    // visible text directly as its accessible name (no mismatched aria-label).
    const freeDayLabels = within(grid).getAllByText("No lessons")
    expect(freeDayLabels).toHaveLength(4)
    for (const [index, label] of freeDayLabels.entries()) {
      expect(label).not.toHaveAttribute("aria-hidden")
      expect(label).toHaveClass("text-xs", "text-text-tertiary")
      const cell = grid.querySelector(`#sched-cell-0-${[1, 3, 4, 5][index]}`)
      expect(label.parentElement).toBe(cell)
      expect(cell).not.toHaveAttribute("aria-label")
    }

    // Wednesday's second row is empty but the day has a lesson: it stays blank.
    const wednesdaySecondRow = grid.querySelector("#sched-cell-1-2")!
    expect(wednesdaySecondRow).toHaveAttribute("aria-label", "No lesson")
    expect(wednesdaySecondRow).toBeEmptyDOMElement()
  })

  it("renders break duration only for a positive gap between same-day lessons", async () => {
    const first = { ...LESSON_MON_1, end_time: "10:00" }
    const second = { ...LESSON_MON_2, start_time: "11:15" }
    await renderTable(baseProps({ schedule: [first, second], rawSchedule: [first, second] }))
    expect(screen.getByText("Break — 75 min")).toBeInTheDocument()
  })

  it("forwards compact preference and omits the expanded lesson details", async () => {
    useScheduleUIStore.setState({ hiddenWeekdays: [], compactMode: true })
    await renderTable(baseProps())
    const card = document.getElementById("lesson-card-l1")!
    expect(card).toHaveClass("gap-1", "p-2.5")
    expect(within(card).getByRole("heading", { name: "Linear Algebra" })).toHaveClass(
      "text-xs",
      "line-clamp-1"
    )
    expect(within(card).queryByText("Ada Lovelace")).toBeNull()
  })

  it("updates the overflow marker and renders current-lesson cell state", async () => {
    await renderTable(baseProps({ currentLesson: LESSON_MON_1, currentProgress: 42, todayIdx: 1 }))

    const container = document.querySelector(".schedule-grid-container") as HTMLElement
    const scrollWrapper = document.querySelector(".sched-scroll-wrapper") as HTMLElement
    Object.defineProperties(scrollWrapper, {
      scrollWidth: { configurable: true, value: 1200 },
      clientWidth: { configurable: true, value: 800 },
    })
    resizeObserverCallback?.([], {} as ResizeObserver)
    expect(container).toHaveAttribute("data-overflows", "")

    Object.defineProperty(scrollWrapper, "scrollWidth", { configurable: true, value: 700 })
    resizeObserverCallback?.([], {} as ResizeObserver)
    expect(container).not.toHaveAttribute("data-overflows")

    const currentCell = document.getElementById("sched-cell-0-0")
    expect(currentCell).toBeInTheDocument()
    expect(document.getElementById("sched-cell-0-1")).toHaveClass("sched-today-col")
    expect(screen.getByRole("button", { name: /Linear Algebra.*101/ })).toBeInTheDocument()
    expect(resizeObserverDisconnect).not.toHaveBeenCalled()
  })

  it("ignores a queued ResizeObserver callback after unmount", async () => {
    const { unmount } = await renderTable(baseProps())
    const queuedCallback = resizeObserverCallback

    expect(queuedCallback).toBeTypeOf("function")
    unmount()
    expect(resizeObserverDisconnect).toHaveBeenCalledOnce()

    expect(() => queuedCallback?.([], {} as ResizeObserver)).not.toThrow()
  })

  it("computes tableRows and empty state strictly from visibleDays and uses readable row-number contrast", async () => {
    // Hide Monday (index 0, which has 2 lessons); only Wednesday (1 lesson) remains visible.
    useScheduleUIStore.setState({ hiddenWeekdays: [0], compactMode: false })
    const { unmount } = await renderTable(baseProps())

    const grid = screen.getByRole("grid", { name: "Schedule" })
    // 1 header row + 1 data row (NOT 2 rows with a trailing blank row from hidden Monday).
    expect(grid).toHaveAttribute("aria-rowcount", "2")
    expect(within(grid).getAllByRole("row")).toHaveLength(2)
    expect(within(grid).getAllByRole("rowheader")).toHaveLength(1)
    expect(within(grid).getByRole("columnheader", { name: /№/ })).toHaveClass("text-text-secondary")
    expect(within(grid).getByRole("columnheader", { name: /№/ })).not.toHaveClass(
      "text-text-muted-subtle"
    )
    unmount()

    // Hide both Monday (0) and Wednesday (2) -> all visible days are empty -> EmptyState renders.
    useScheduleUIStore.setState({ hiddenWeekdays: [0, 2], compactMode: false })
    await renderTable(baseProps())
    expect(screen.getByText("No lessons scheduled")).toBeInTheDocument()
  })
})
