import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { useState } from "react"
import { act, createEvent, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import ts from "typescript"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import enCommon from "@/i18n/locales/en/common.json"
import ruCommon from "@/i18n/locales/ru/common.json"
import { ScheduleMiniCalendar } from "@/components/schedule/ScheduleMiniCalendar"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

const I18N_RESOURCES = {
  en: { common: enCommon },
  ru: { common: ruCommon },
}

function getDayButton(day: number): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(`[data-calendar-day="${day}"]`)
  if (!button) throw new Error(`Missing day button ${day}`)
  return button
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("ScheduleMiniCalendar", () => {
  it("loads common navigation labels lazily", () => {
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 6, 1)} nowTick={new Date(2026, 5, 15, 12, 0)} />
      </I18nextProvider>
    )

    expect(screen.getByRole("button", { name: "Previous" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Today" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Next" })).toBeInTheDocument()
  })

  it("distinguishes both year and month when picking the initial tab stop and current-month badge", () => {
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    const todayTick = new Date(2026, 5, 15, 12, 0)

    const { unmount } = render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2025, 5, 1)} nowTick={todayTick} />
      </I18nextProvider>
    )

    expect(getDayButton(1)).toHaveAttribute("tabindex", "0")
    expect(getDayButton(15)).toHaveAttribute("tabindex", "-1")
    expect(getDayButton(15)).not.toHaveAttribute("aria-current")
    expect(screen.getByRole("button", { name: "Today" })).toBeInTheDocument()
    unmount()

    render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 6, 1)} nowTick={todayTick} />
      </I18nextProvider>
    )

    expect(getDayButton(1)).toHaveAttribute("tabindex", "0")
    expect(getDayButton(15)).toHaveAttribute("tabindex", "-1")
  })

  it("updates the roving tab stop on day click and falls back to day 1 when controlled month changes", () => {
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    const todayTick = new Date(2026, 5, 15, 12, 0)

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 5, 1)} nowTick={todayTick} />
      </I18nextProvider>
    )

    fireEvent.click(getDayButton(20))
    expect(getDayButton(20)).toHaveAttribute("tabindex", "0")
    expect(getDayButton(15)).toHaveAttribute("tabindex", "-1")

    rerender(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2025, 5, 1)} nowTick={todayTick} />
      </I18nextProvider>
    )
    expect(getDayButton(1)).toHaveAttribute("tabindex", "0")
    expect(getDayButton(20)).toHaveAttribute("tabindex", "-1")

    rerender(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 6, 1)} nowTick={todayTick} />
      </I18nextProvider>
    )
    expect(getDayButton(1)).toHaveAttribute("tabindex", "0")
    expect(getDayButton(20)).toHaveAttribute("tabindex", "-1")
  })

  it("reverts keyboard focus to origin when the controlled month matches only the month index in a different year", () => {
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })

    function RedirectingCalendar() {
      const [month, setMonth] = useState(() => new Date(2026, 0, 1))
      return (
        <ScheduleMiniCalendar
          month={month}
          nowTick={new Date(2026, 5, 15, 12, 0)}
          onMonthChange={() => {
            setMonth(new Date(2026, 11, 1))
          }}
        />
      )
    }

    render(
      <I18nextProvider i18n={i18n}>
        <RedirectingCalendar />
      </I18nextProvider>
    )

    const day1 = getDayButton(1)
    day1.focus()
    fireEvent.keyDown(day1, { key: "ArrowLeft" })

    expect(getDayButton(1)).toHaveFocus()
    expect(getDayButton(31)).not.toHaveFocus()
  })

  it("clears the pending today focus request once the current month is reached during loading", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0))
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    const todayTick = new Date(2026, 5, 15, 12, 0)

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 6, 1)} nowTick={todayTick} isLoading />
      </I18nextProvider>
    )

    const todayButton = screen.getByRole("button", { name: "Today" })
    todayButton.focus()
    fireEvent.click(todayButton)

    const nextButton = screen.getByRole("button", { name: "Next" })
    expect(nextButton).toHaveFocus()

    rerender(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 5, 1)} nowTick={todayTick} isLoading />
      </I18nextProvider>
    )
    expect(nextButton).toHaveFocus()

    rerender(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 6, 1)} nowTick={todayTick} isLoading={false} />
      </I18nextProvider>
    )
    expect(nextButton).toHaveFocus()

    rerender(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 5, 1)} nowTick={todayTick} isLoading={false} />
      </I18nextProvider>
    )
    expect(nextButton).toHaveFocus()
  })

  it("uses updated month and callbacks for day clicks and prevents default on arrow keys", () => {
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    const firstClick = vi.fn()
    const secondClick = vi.fn()
    const firstMonthChange = vi.fn()
    const secondMonthChange = vi.fn()

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar
          month={new Date(2026, 5, 1)}
          nowTick={new Date(2026, 5, 15, 12, 0)}
          onDayClick={firstClick}
          onMonthChange={firstMonthChange}
        />
      </I18nextProvider>
    )

    rerender(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar
          month={new Date(2026, 6, 1)}
          nowTick={new Date(2026, 5, 15, 12, 0)}
          onDayClick={secondClick}
          onMonthChange={secondMonthChange}
        />
      </I18nextProvider>
    )

    fireEvent.click(getDayButton(10))
    expect(firstClick).not.toHaveBeenCalled()
    expect(secondClick).toHaveBeenCalledWith(new Date(2026, 6, 10))

    const day31 = getDayButton(31)
    day31.focus()
    const arrowRight = createEvent.keyDown(day31, { key: "ArrowRight", cancelable: true })
    fireEvent(day31, arrowRight)

    expect(arrowRight.defaultPrevented).toBe(true)
    expect(firstMonthChange).not.toHaveBeenCalled()
    expect(secondMonthChange).toHaveBeenCalledWith(new Date(2026, 7, 1))
  })

  it("updates weekday headers and day aria-labels when the active language changes", async () => {
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 5, 1)} nowTick={new Date(2026, 5, 15, 12, 0)} />
      </I18nextProvider>
    )

    const grid = screen.getByRole("grid")
    const weekdayHeaderRow = grid.previousElementSibling as HTMLElement
    const expectedEnMon = new Intl.DateTimeFormat("en", { weekday: "narrow" }).format(
      new Date(2025, 0, 6)
    )
    const expectedEnDay1 = new Intl.DateTimeFormat("en", { dateStyle: "long" }).format(
      new Date(2026, 5, 1)
    )
    expect(weekdayHeaderRow.firstElementChild?.textContent).toBe(expectedEnMon)
    expect(getDayButton(1)).toHaveAttribute("aria-label", expectedEnDay1)

    await act(async () => {
      await i18n.changeLanguage("ru")
    })

    const expectedRuMon = new Intl.DateTimeFormat("ru", { weekday: "narrow" }).format(
      new Date(2025, 0, 6)
    )
    const expectedRuDay1 = new Intl.DateTimeFormat("ru", { dateStyle: "long" }).format(
      new Date(2026, 5, 1)
    )
    expect(weekdayHeaderRow.firstElementChild?.textContent).toBe(expectedRuMon)
    expect(getDayButton(1)).toHaveAttribute("aria-label", expectedRuDay1)
  })

  it("chunks exact 28-cell months into 4 rows and sets ARIA row/column indices", () => {
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2027, 1, 1)} nowTick={new Date(2027, 1, 10, 12, 0)} />
      </I18nextProvider>
    )

    expect(screen.getAllByRole("row")).toHaveLength(4)

    rerender(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar
          month={new Date(2026, 10, 1)}
          nowTick={new Date(2026, 10, 10, 12, 0)}
        />
      </I18nextProvider>
    )

    const rows = screen.getAllByRole("row")
    expect(rows[0]).toHaveAttribute("aria-rowindex", "1")
    const firstEmptyCell = rows[0]?.querySelector('[role="gridcell"]')
    expect(firstEmptyCell).toHaveAttribute("aria-colindex", "1")
  })

  it("navigates to the previous month on Previous click and jumps to campus timezone today on Today click", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // 2026-06-30T15:00:00Z is 2026-07-01 in Pacific/Kiritimati (UTC+14), still June 30 in UTC.
    vi.setSystemTime(new Date("2026-06-30T15:00:00.000Z"))
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    const onMonthChange = vi.fn()
    render(
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="Pacific/Kiritimati">
          <ScheduleMiniCalendar
            month={new Date(2026, 4, 1)}
            nowTick={new Date("2026-06-30T15:00:00.000Z")}
            onMonthChange={onMonthChange}
          />
        </CampusTimezoneProvider>
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Previous" }))
    expect(onMonthChange).toHaveBeenLastCalledWith(new Date(2026, 3, 1))

    fireEvent.click(screen.getByRole("button", { name: "Today" }))
    const todayArg = onMonthChange.mock.calls.at(-1)?.[0] as Date
    expect(todayArg.getFullYear()).toBe(2026)
    expect(todayArg.getMonth()).toBe(6)
    expect(todayArg.getDate()).toBe(1)
  })

  it("places the Today button in its own row below the month header when viewing another month", () => {
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 6, 1)} nowTick={new Date(2026, 5, 15, 12, 0)} />
      </I18nextProvider>
    )

    const prevButton = screen.getByRole("button", { name: "Previous" })
    const todayButton = screen.getByRole("button", { name: "Today" })
    const headerRow = prevButton.parentElement
    const weekdayHeaderRow = screen.getByRole("grid").previousElementSibling as HTMLElement
    const formatter = new Intl.DateTimeFormat("en", { weekday: "narrow" })
    const expectedLabels = Array.from({ length: 7 }, (_, i) =>
      formatter.format(new Date(2025, 0, 6 + i))
    )

    expect(headerRow?.contains(todayButton)).toBe(false)
    expect(todayButton).toHaveClass("min-h-[44px]", "min-w-[44px]")
    expect(todayButton).not.toHaveClass("-my-2")
    expect(weekdayHeaderRow.contains(todayButton)).toBe(false)
    expect(Array.from(weekdayHeaderRow.children).map((el) => el.textContent)).toEqual(
      expectedLabels
    )
  })

  it("gives day buttons 44px hit targets without negative margins or cramped grid gaps", () => {
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    render(
      <I18nextProvider i18n={i18n}>
        <ScheduleMiniCalendar month={new Date(2026, 5, 1)} nowTick={new Date(2026, 5, 15, 12, 0)} />
      </I18nextProvider>
    )

    const day1 = getDayButton(1)
    const grid = screen.getByRole("grid")
    const weekdayHeaderRow = grid.previousElementSibling as HTMLElement
    const outerCard = grid.parentElement as HTMLElement

    expect(day1).toHaveClass("min-w-[44px]", "min-h-[44px]")
    expect(day1).not.toHaveClass("-m-1.5")
    expect(grid).toHaveClass("gap-0")
    expect(grid).not.toHaveClass("gap-0.5")
    expect(weekdayHeaderRow).toHaveClass("gap-0")
    expect(weekdayHeaderRow).not.toHaveClass("gap-0.5")
    expect(outerCard).toHaveClass("p-3")
    expect(outerCard).not.toHaveClass("p-4")
  })

  it("sizes the desktop mini-calendar aside so seven 44px day buttons fit without horizontal overlap", () => {
    const schedulePage = readFileSync(resolve(process.cwd(), "src/pages/Schedule.tsx"), "utf8")
    const sourceFile = ts.createSourceFile(
      "Schedule.tsx",
      schedulePage,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    )

    let asideClassName = ""
    const visit = (node: ts.Node) => {
      if (asideClassName) return
      if (
        ts.isJsxOpeningElement(node) &&
        ts.isIdentifier(node.tagName) &&
        node.tagName.text === "aside"
      ) {
        for (const attr of node.attributes.properties) {
          if (
            ts.isJsxAttribute(attr) &&
            ts.isIdentifier(attr.name) &&
            attr.name.text === "className" &&
            attr.initializer &&
            ts.isStringLiteral(attr.initializer)
          ) {
            asideClassName = attr.initializer.text
            return
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)

    const tokens = asideClassName.split(/\s+/).filter(Boolean)
    expect(tokens).toContain("lg:w-[21rem]")

    const rem = 16
    const asideWidthPx = 21 * rem
    const cardPaddingPx = 0.75 * rem
    const borderPx = 1
    expect(asideWidthPx - 2 * cardPaddingPx - 2 * borderPx).toBeGreaterThanOrEqual(7 * 44)
  })

  it("uses nowTick instead of the wall clock when Today is clicked", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-03-10T12:00:00.000Z"))
    const i18n = createLazyI18n(I18N_RESOURCES, { language: "en" })
    const onMonthChange = vi.fn()
    render(
      <I18nextProvider i18n={i18n}>
        <CampusTimezoneProvider timeZone="Pacific/Kiritimati">
          <ScheduleMiniCalendar
            month={new Date(2026, 4, 1)}
            nowTick={new Date("2026-06-30T15:00:00.000Z")}
            onMonthChange={onMonthChange}
          />
        </CampusTimezoneProvider>
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Today" }))
    const todayArg = onMonthChange.mock.calls.at(-1)?.[0] as Date
    expect(todayArg.getFullYear()).toBe(2026)
    expect(todayArg.getMonth()).toBe(6)
    expect(todayArg.getDate()).toBe(1)
  })
})
