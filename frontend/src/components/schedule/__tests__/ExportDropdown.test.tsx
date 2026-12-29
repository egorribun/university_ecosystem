import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import postcss, { type AnyNode } from "postcss"
import { afterEach, describe, it, expect, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

import { ExportDropdown } from "@/components/schedule/ExportDropdown"

const calendarUrl =
  "https://calendar.google.com/calendar/r/eventedit?action=TEMPLATE" +
  "&text=Algebra&dates=20261027T091500%2F20261027T104500" +
  "&location=B-202&details=Lecture&ctz=Europe%2FIstanbul"

describe("ExportDropdown", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("renders the export trigger button", () => {
    render(<ExportDropdown />)
    expect(screen.getByRole("button", { name: /schedule:toolbar.export/ })).toHaveClass("min-h-11")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("opens the menu with PDF/PNG/Google Calendar items", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown />)
    await user.click(screen.getByRole("button", { name: /schedule:toolbar.export/ }))
    expect(screen.getByRole("menu")).toBeInTheDocument()
    expect(screen.getByRole("menuitem", { name: "schedule:export.pdf" })).toBeInTheDocument()
    expect(screen.getByRole("menuitem", { name: "schedule:export.png" })).toBeInTheDocument()
    expect(
      screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" })
    ).toBeInTheDocument()
    for (const item of screen.getAllByRole("menuitem")) {
      expect(item).toHaveClass("min-h-11")
    }
    const googleCalendarItem = screen.getByRole("menuitem", {
      name: "schedule:export.googleCalendar",
    })
    const unavailableReason = screen.getByText("schedule:export.googleCalendarUnavailable")
    expect(googleCalendarItem).toBeDisabled()
    expect(googleCalendarItem).toHaveAttribute("aria-describedby", unavailableReason.id)
    expect(unavailableReason).toHaveClass("sr-only")
  })

  it("opens the provided Google Calendar URL in a new tab", async () => {
    const user = userEvent.setup()
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
    render(<ExportDropdown googleCalendarUrl={calendarUrl} />)
    await user.click(screen.getByRole("button", { name: /schedule:toolbar.export/ }))
    await user.click(screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" }))
    expect(openSpy).toHaveBeenCalledWith(calendarUrl, "_blank", "noopener,noreferrer")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
  })

  it("focuses the first available format on keyboard opening", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown googleCalendarUrl={calendarUrl} />)
    const trigger = screen.getByRole("button", { name: /schedule:toolbar.export/ })
    const calendar = () => screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" })

    await user.tab()
    expect(trigger).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(calendar()).toHaveFocus()
  })

  it("restores focus to the export trigger when Escape closes the menu", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown googleCalendarUrl={calendarUrl} />)
    const trigger = screen.getByRole("button", { name: /schedule:toolbar.export/ })
    await user.click(trigger)
    const calendar = screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" })
    calendar.focus()
    expect(calendar).toHaveFocus()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("closes the menu on Escape and keeps focus on the trigger when all items are disabled", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown googleCalendarUrl={null} />)
    const trigger = screen.getByRole("button", { name: /schedule:toolbar.export/ })
    await user.click(trigger)
    expect(screen.getByRole("menu")).toBeInTheDocument()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("does not intercept arrow keys after focus moves outside the export dropdown", async () => {
    const user = userEvent.setup()
    render(
      <>
        <ExportDropdown googleCalendarUrl={calendarUrl} />
        <textarea aria-label="Notes" />
      </>
    )
    await user.click(screen.getByRole("button", { name: /schedule:toolbar.export/ }))
    expect(screen.getByRole("menu")).toBeInTheDocument()

    const notes = screen.getByRole("textbox", { name: "Notes" })
    await user.tab()
    expect(fireEvent.keyDown(notes, { key: "ArrowDown" })).toBe(true)
    expect(notes).toHaveFocus()
  })

  it("closes the menu when Tab moves focus to the next control", async () => {
    const user = userEvent.setup()
    render(
      <>
        <ExportDropdown googleCalendarUrl={calendarUrl} />
        <button type="button">Next control</button>
      </>
    )
    const trigger = screen.getByRole("button", { name: /schedule:toolbar.export/ })
    await user.tab()
    await user.keyboard("{Enter}")
    expect(screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" })).toHaveFocus()

    await user.tab()

    expect(screen.getByRole("button", { name: "Next control" })).toHaveFocus()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute("aria-expanded", "false")
  })

  it("closes the menu when Shift+Tab returns focus to its trigger", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown googleCalendarUrl={calendarUrl} />)
    const trigger = screen.getByRole("button", { name: /schedule:toolbar.export/ })
    await user.tab()
    await user.keyboard("{Enter}")
    expect(screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" })).toHaveFocus()

    await user.tab({ shift: true })

    expect(trigger).toHaveFocus()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute("aria-expanded", "false")
  })

  it("closes the open menu when its trigger is clicked again", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown googleCalendarUrl={calendarUrl} />)
    const trigger = screen.getByRole("button", { name: /schedule:toolbar.export/ })
    await user.click(trigger)
    expect(screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" })).toHaveFocus()

    await user.click(trigger)

    expect(trigger).toHaveFocus()
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger).toHaveAttribute("aria-expanded", "false")
  })

  it("keeps arrow navigation open and returns focus after activating calendar export", async () => {
    const user = userEvent.setup()
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
    const gridRef = { current: document.createElement("div") }
    render(<ExportDropdown gridRef={gridRef} googleCalendarUrl={calendarUrl} />)
    const trigger = screen.getByRole("button", { name: /schedule:toolbar.export/ })
    await user.click(trigger)
    expect(screen.getByRole("menuitem", { name: "schedule:export.pdf" })).toHaveFocus()

    await user.keyboard("{ArrowDown}{ArrowDown}")
    expect(screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" })).toHaveFocus()
    expect(trigger).toHaveAttribute("aria-expanded", "true")

    await user.keyboard("{Enter}")
    expect(openSpy).toHaveBeenCalledWith(calendarUrl, "_blank", "noopener,noreferrer")
    expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it("disables PDF/PNG export when there is no grid ref", async () => {
    const user = userEvent.setup()
    render(<ExportDropdown googleCalendarUrl={calendarUrl} />)
    await user.click(screen.getByRole("button", { name: /schedule:toolbar.export/ }))
    expect(screen.getByRole("menuitem", { name: "schedule:export.pdf" })).toBeDisabled()
    expect(screen.getByRole("menuitem", { name: "schedule:export.png" })).toBeDisabled()
    expect(screen.getByRole("menuitem", { name: "schedule:export.googleCalendar" })).toBeEnabled()
  })

  it("uses floating z-index without static positioning or mobile fixed overrides in schedule.css", () => {
    const scheduleCss = postcss.parse(
      readFileSync(resolve(process.cwd(), "src/styles/tokens/schedule.css"), "utf8")
    )

    const baseDeclarations = new Map<string, string>()
    scheduleCss.walkRules((rule) => {
      if (!rule.selectors.includes(".sched-export-dropdown")) return
      for (let parent: AnyNode | undefined = rule.parent; parent; parent = parent.parent) {
        if (parent.type === "atrule" && parent.name !== "layer") return
      }
      rule.walkDecls((declaration) => {
        baseDeclarations.set(declaration.prop, declaration.value)
      })
    })

    expect(baseDeclarations.get("z-index")).toBe("var(--z-floating, 1400)")
    expect(baseDeclarations.has("position")).toBe(false)
    expect(baseDeclarations.has("top")).toBe(false)
    expect(baseDeclarations.has("right")).toBe(false)

    const mediaOverrides: Array<{ params: string; prop: string; value: string }> = []
    scheduleCss.walkAtRules("media", (atRule) => {
      atRule.walkRules((rule) => {
        if (!rule.selectors.some((selector) => selector.includes(".sched-export-dropdown"))) return
        rule.walkDecls((declaration) => {
          if (
            (declaration.prop === "position" && declaration.value === "fixed") ||
            (declaration.prop === "top" && declaration.value === "auto")
          ) {
            mediaOverrides.push({
              params: atRule.params,
              prop: declaration.prop,
              value: declaration.value,
            })
          }
        })
      })
    })

    expect(mediaOverrides).toEqual([])
  })
})
