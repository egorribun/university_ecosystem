import { fireEvent, render, screen, within } from "@testing-library/react"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

const languageState = vi.hoisted(() => ({ current: "en" }))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { number?: number }) =>
      options?.number === undefined ? key : `${key}:${options.number}`,
    i18n: { language: languageState.current },
  }),
}))

import {
  AchievementsEditor,
  achievementDateValue,
  achievementMonthNames,
} from "../AchievementsEditor"
import { parseAchievements } from "../profileUtils"

// The demo profile from the stage-1 capture: three records in the stored
// `name|issuer|date` form, which the old textarea showed raw and clipped.
const SEEDED = [
  "Hackathon winner|Student council|2026-04",
  "Data analysis certificate|IT institute|2025-12",
  "Olympiad prize|GUU|2025-03",
].join("\n")

function Harness({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <AchievementsEditor value={value} onChange={setValue} controlClassName="profile-control" />
      <output data-testid="stored">{value}</output>
    </>
  )
}

const stored = () => screen.getByTestId("stored").textContent
// One fieldset per record; each also holds a labelled date group.
const records = () => screen.queryAllByRole("group").filter((group) => group.tagName === "FIELDSET")
const monthOf = (record: HTMLElement) =>
  within(record).getByRole("combobox", { name: "profile:form.achievementMonth" })
const yearOf = (record: HTMLElement) =>
  within(record).getByRole("textbox", { name: "profile:form.achievementYear" })

afterEach(() => {
  languageState.current = "en"
})

describe("AchievementsEditor", () => {
  it("shows every record as labelled fields instead of the raw stored text", () => {
    const { container } = render(<Harness initial={SEEDED} />)

    expect(records()).toHaveLength(3)
    const third = records()[2]!
    expect(third).toHaveAccessibleName("profile:form.achievementLegend:3")
    expect(
      within(third).getByRole("textbox", { name: "profile:form.achievementName" })
    ).toHaveValue("Olympiad prize")
    expect(
      within(third).getByRole("textbox", { name: "profile:form.achievementIssuer" })
    ).toHaveValue("GUU")
    expect(within(third).getByRole("group", { name: "profile:form.achievementDate" })).toBe(
      monthOf(third).closest('[role="group"]')
    )
    expect(monthOf(third)).toHaveValue("03")
    expect(yearOf(third)).toHaveValue("2025")
    expect(
      within(third).getByRole("textbox", { name: "profile:form.achievementLink" })
    ).toHaveValue("")
    // Nothing on screen shows the pipe-separated storage format, and no
    // native month input (it would follow the browser locale) is left.
    const editor = container.firstElementChild!
    expect(editor.textContent).not.toContain("|")
    expect(editor.querySelector('input[type="month"]')).toBeNull()
    for (const control of Array.from(editor.querySelectorAll("input, select"))) {
      expect((control as HTMLInputElement).value).not.toContain("|")
      expect(control).toHaveClass("profile-control")
    }
    expect(container.querySelector("textarea")).toBeNull()
  })

  it("names the months in the app language, not the browser's", () => {
    languageState.current = "ru"
    render(<Harness initial={SEEDED} />)

    const month = monthOf(records()[0]!)
    expect(within(month).getByRole("option", { selected: true })).toHaveTextContent("Апрель")
    expect(
      within(month)
        .getAllByRole("option")
        .map((option) => option.textContent)
    ).toEqual([
      "profile:form.achievementMonthEmpty",
      "Январь",
      "Февраль",
      "Март",
      "Апрель",
      "Май",
      "Июнь",
      "Июль",
      "Август",
      "Сентябрь",
      "Октябрь",
      "Ноябрь",
      "Декабрь",
    ])
    expect(achievementMonthNames("en")[3]).toBe("April")
  })

  it("writes edited fields and the chosen month back in the stored line format", () => {
    render(<Harness initial={SEEDED} />)

    const second = records()[1]!
    fireEvent.change(
      within(second).getByRole("textbox", { name: "profile:form.achievementIssuer" }),
      { target: { value: "Institute of IT" } }
    )
    fireEvent.change(monthOf(second), { target: { value: "01" } })
    fireEvent.change(yearOf(second), { target: { value: "2026" } })

    expect(stored()).toBe(
      [
        "Hackathon winner|Student council|2026-04",
        "Data analysis certificate|Institute of IT|2026-01",
        "Olympiad prize|GUU|2025-03",
      ].join("\n")
    )
  })

  it("refuses text that would take the stored records past the server's limit", () => {
    const filler = "x".repeat(2048 - "A|".length)
    render(<Harness initial={`A|${filler}`} />)
    expect(stored()).toHaveLength(2048)

    const record = records()[0]!
    fireEvent.change(
      within(record).getByRole("textbox", { name: "profile:form.achievementName" }),
      {
        target: { value: "AB" },
      }
    )

    expect(stored()).toHaveLength(2048)
    expect(stored()).toBe(`A|${filler}`)
    expect(
      within(record).getByRole("textbox", { name: "profile:form.achievementName" })
    ).toHaveValue("A")
  })

  it("stores a month only together with a full year and says so", () => {
    render(<Harness initial="Award" />)
    const record = records()[0]!
    expect(monthOf(record)).toHaveValue("")
    expect(yearOf(record)).toHaveValue("")

    fireEvent.change(monthOf(record), { target: { value: "05" } })
    expect(stored()).toBe("Award")
    expect(yearOf(record)).toHaveAccessibleDescription("profile:form.achievementYearMissing")

    // Only digits are kept while typing; the date is written at four digits.
    fireEvent.change(yearOf(record), { target: { value: "20a2" } })
    expect(yearOf(record)).toHaveValue("202")
    expect(stored()).toBe("Award")
    fireEvent.change(yearOf(record), { target: { value: "2026" } })
    expect(stored()).toBe("Award||2026-05")
    expect(yearOf(record)).not.toHaveAccessibleDescription()

    fireEvent.change(monthOf(record), { target: { value: "" } })
    expect(stored()).toBe("Award||2026")
    fireEvent.change(yearOf(record), { target: { value: "" } })
    expect(stored()).toBe("Award")
  })

  it("shows the month and year of a day or year record and keeps it until edited", () => {
    render(<Harness initial={"Grant|Fund|2024-11-15\nMedal|Board|2023\nTalk|Club|spring"} />)

    const [grant, medal, talk] = records()
    expect(monthOf(grant!)).toHaveValue("11")
    expect(yearOf(grant!)).toHaveValue("2024")
    expect(monthOf(medal!)).toHaveValue("")
    expect(yearOf(medal!)).toHaveValue("2023")
    expect(yearOf(talk!)).toHaveValue("")

    fireEvent.change(within(talk!).getByRole("textbox", { name: "profile:form.achievementName" }), {
      target: { value: "Keynote" },
    })
    expect(stored()).toBe("Grant|Fund|2024-11-15\nMedal|Board|2023\nKeynote|Club|spring")
  })

  it("adds a record that is stored once it has content, and removes records", () => {
    render(<Harness initial={SEEDED} />)

    fireEvent.click(screen.getByRole("button", { name: "profile:form.addAchievement" }))
    const added = records()[3]!
    // An empty new record stays on screen but is not written back.
    expect(stored()).toBe(SEEDED)
    fireEvent.change(within(added).getByRole("textbox", { name: "profile:form.achievementName" }), {
      target: { value: "Dean's list" },
    })
    expect(stored()).toBe(`${SEEDED}\nDean's list`)

    fireEvent.click(screen.getByRole("button", { name: "profile:form.removeAchievementLabel:1" }))
    expect(records()).toHaveLength(3)
    expect(stored()).toBe(
      [
        "Data analysis certificate|IT institute|2025-12",
        "Olympiad prize|GUU|2025-03",
        "Dean's list",
      ].join("\n")
    )
  })

  it("keeps commas inside a record and strips stored separators from fields", () => {
    render(<Harness initial="" />)
    expect(screen.getByText("profile:form.achievementsEmpty")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "profile:form.addAchievement" }))
    const record = records()[0]!
    fireEvent.change(
      within(record).getByRole("textbox", { name: "profile:form.achievementName" }),
      { target: { value: "Olympiad, first place" } }
    )
    fireEvent.change(
      within(record).getByRole("textbox", { name: "profile:form.achievementIssuer" }),
      { target: { value: "Faculty | board" } }
    )

    expect(stored()).toBe("Olympiad, first place|Faculty board\n")
    expect(parseAchievements(stored())).toMatchObject([
      { name: "Olympiad, first place", issuer: "Faculty board" },
    ])
  })

  it("rebuilds its records when the form reloads the stored value", () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <AchievementsEditor value="" onChange={onChange} controlClassName="profile-control" />
    )
    expect(records()).toHaveLength(0)

    // An edit deep link opens the editor before the signed-in user arrives.
    rerender(<AchievementsEditor value={SEEDED} onChange={onChange} controlClassName="c" />)
    expect(records()).toHaveLength(3)
    expect(onChange).not.toHaveBeenCalled()
  })

  it.each([
    ["2026", "04", "2026-04"],
    ["2026", "", "2026"],
    ["202", "04", ""],
    ["", "04", ""],
    ["", "", ""],
  ])("derives the stored date from year %s and month %s", (year, month, expected) => {
    expect(achievementDateValue(year, month)).toBe(expected)
  })
})
