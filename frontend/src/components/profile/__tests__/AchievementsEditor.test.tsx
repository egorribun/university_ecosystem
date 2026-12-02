import { fireEvent, render, screen, within } from "@testing-library/react"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { number?: number }) =>
      options?.number === undefined ? key : `${key}:${options.number}`,
  }),
}))

import { AchievementsEditor } from "../AchievementsEditor"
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

describe("AchievementsEditor", () => {
  it("shows every record as labelled fields instead of the raw stored text", () => {
    const { container } = render(<Harness initial={SEEDED} />)

    const records = screen.getAllByRole("group")
    expect(records).toHaveLength(3)
    const third = records[2]!
    expect(third).toHaveAccessibleName("profile:form.achievementLegend:3")
    expect(
      within(third).getByRole("textbox", { name: "profile:form.achievementName" })
    ).toHaveValue("Olympiad prize")
    expect(
      within(third).getByRole("textbox", { name: "profile:form.achievementIssuer" })
    ).toHaveValue("GUU")
    expect(within(third).getByLabelText("profile:form.achievementDate")).toHaveValue("2025-03")
    expect(within(third).getByLabelText("profile:form.achievementDate")).toHaveAttribute(
      "type",
      "month"
    )
    expect(
      within(third).getByRole("textbox", { name: "profile:form.achievementLink" })
    ).toHaveValue("")
    // Nothing on screen shows the pipe-separated storage format.
    const editor = container.firstElementChild!
    expect(editor.textContent).not.toContain("|")
    for (const input of Array.from(editor.querySelectorAll("input"))) {
      expect(input.value).not.toContain("|")
      expect(input).toHaveClass("profile-control")
    }
    expect(container.querySelector("textarea")).toBeNull()
  })

  it("writes an edited field back in the stored line format", () => {
    render(<Harness initial={SEEDED} />)

    const second = screen.getAllByRole("group")[1]!
    fireEvent.change(
      within(second).getByRole("textbox", { name: "profile:form.achievementIssuer" }),
      {
        target: { value: "Institute of IT" },
      }
    )
    fireEvent.change(within(second).getByLabelText("profile:form.achievementDate"), {
      target: { value: "2026-01" },
    })

    expect(stored()).toBe(
      [
        "Hackathon winner|Student council|2026-04",
        "Data analysis certificate|Institute of IT|2026-01",
        "Olympiad prize|GUU|2025-03",
      ].join("\n")
    )
  })

  it("adds a record that is stored once it has content, and removes records", () => {
    render(<Harness initial={SEEDED} />)

    fireEvent.click(screen.getByRole("button", { name: "profile:form.addAchievement" }))
    const added = screen.getAllByRole("group")[3]!
    // An empty new record stays on screen but is not written back.
    expect(stored()).toBe(SEEDED)
    fireEvent.change(within(added).getByRole("textbox", { name: "profile:form.achievementName" }), {
      target: { value: "Dean's list" },
    })
    expect(stored()).toBe(`${SEEDED}\nDean's list`)

    fireEvent.click(screen.getByRole("button", { name: "profile:form.removeAchievementLabel:1" }))
    expect(screen.getAllByRole("group")).toHaveLength(3)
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
    const record = screen.getAllByRole("group")[0]!
    fireEvent.change(
      within(record).getByRole("textbox", { name: "profile:form.achievementName" }),
      {
        target: { value: "Olympiad, first place" },
      }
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
    expect(screen.queryAllByRole("group")).toHaveLength(0)

    // An edit deep link opens the editor before the signed-in user arrives.
    rerender(<AchievementsEditor value={SEEDED} onChange={onChange} controlClassName="c" />)
    expect(screen.getAllByRole("group")).toHaveLength(3)
    expect(onChange).not.toHaveBeenCalled()
  })
})
