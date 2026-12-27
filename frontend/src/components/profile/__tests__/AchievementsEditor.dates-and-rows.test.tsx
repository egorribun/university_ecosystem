import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { useState } from "react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { createI18nInstance } from "@/i18n/config"
import enProfile from "@/i18n/locales/en/profile.json"
import { AchievementsEditor, achievementDateValue } from "../AchievementsEditor"

function Harness({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <AchievementsEditor value={value} onChange={setValue} controlClassName="profile-control" />
      <output data-testid="stored">{value}</output>
    </>
  )
}

function renderHarness(initial: string) {
  const localI18n = createI18nInstance("en")
  return render(
    <I18nextProvider i18n={localI18n}>
      <Harness initial={initial} />
    </I18nextProvider>
  )
}

const stored = () => screen.getByTestId("stored").textContent ?? ""

const records = () => screen.queryAllByRole("group").filter((group) => group.tagName === "FIELDSET")

function getRecord(index: number): HTMLElement {
  const record = records()[index]
  if (!record) {
    throw new Error(`Expected achievement fieldset at index ${index}`)
  }
  return record
}

const monthOf = (record: HTMLElement) => within(record).getByRole("combobox", { name: "Month" })
const yearOf = (record: HTMLElement) => within(record).getByRole("textbox", { name: "Year" })

describe("AchievementsEditor dates and rows", () => {
  it("requests the profile translation namespace before rendering localized labels", () => {
    const lazyI18n = createLazyI18n({ profile: enProfile }, { defaultNS: "common" })

    render(
      <I18nextProvider i18n={lazyI18n}>
        <AchievementsEditor value="" onChange={vi.fn()} controlClassName="" />
      </I18nextProvider>
    )

    expect(screen.getByText("No achievements yet")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Add achievement" })).toBeInTheDocument()
  })

  it("updates localized month names when the application language changes", async () => {
    const localI18n = createI18nInstance("en")
    render(
      <I18nextProvider i18n={localI18n}>
        <Harness initial="Award|Org|2026-04" />
      </I18nextProvider>
    )

    const month = screen.getByRole("combobox", { name: "Month" })
    expect(within(month).getByRole("option", { selected: true })).toHaveTextContent("April")

    await act(async () => {
      await localI18n.changeLanguage("ru")
    })

    expect(within(month).getByRole("option", { selected: true })).toHaveTextContent("Апрель")
  })

  it.each([
    ["20265", "04"],
    ["2026a", "04"],
    ["x2026", "04"],
    ["12026", "04"],
  ])(
    "rejects malformed year strings with extra leading or trailing characters in achievementDateValue (%s)",
    (year, month) => {
      expect(achievementDateValue(year, month)).toBe("")
    }
  )

  it.each([
    "2026-104",
    "2026-045",
    "2026-13",
    "2026-04-115",
    "2026-04-150",
    "2026-04-999",
    "2026-04-15-extra",
    "spring",
  ])(
    "leaves date controls empty and without a missing-year hint for invalid stored date %s",
    (rawDate) => {
      renderHarness(`Award|Org|${rawDate}`)

      const record = getRecord(0)
      expect(monthOf(record)).toHaveValue("")
      expect(yearOf(record)).toHaveValue("")
      expect(yearOf(record)).not.toHaveAccessibleDescription()
      expect(
        screen.queryByText("Add a year — the month is not saved without it")
      ).not.toBeInTheDocument()
    }
  )

  it("keeps year-only records free of spurious month values when the year is edited or cleared", () => {
    renderHarness("Medal|Board|2023")

    const record = getRecord(0)
    expect(monthOf(record)).toHaveValue("")
    expect(yearOf(record)).toHaveValue("2023")

    fireEvent.change(yearOf(record), { target: { value: "2026" } })
    expect(stored()).toBe("Medal|Board|2026")

    fireEvent.change(yearOf(record), { target: { value: "" } })
    expect(stored()).toBe("Medal|Board")
    expect(yearOf(record)).not.toHaveAccessibleDescription()
    expect(
      screen.queryByText("Add a year — the month is not saved without it")
    ).not.toBeInTheDocument()
  })

  it("accepts edits up to the exact 2048-character storage limit and refuses character 2049", () => {
    const filler = "x".repeat(2045)
    renderHarness(`A|${filler}`)
    expect(stored()).toHaveLength(2047)

    const record = getRecord(0)
    const titleInput = within(record).getByRole("textbox", { name: "Title" })

    fireEvent.change(titleInput, { target: { value: "AB" } })
    expect(titleInput).toHaveValue("AB")
    expect(stored()).toHaveLength(2048)

    fireEvent.change(titleInput, { target: { value: "ABC" } })
    expect(titleInput).toHaveValue("AB")
    expect(stored()).toHaveLength(2048)
  })

  it("keeps multiple newly added rows independent with empty date controls and hides the empty state", () => {
    renderHarness("")
    expect(screen.getByText("No achievements yet")).toBeInTheDocument()

    const addButton = screen.getByRole("button", { name: "Add achievement" })
    fireEvent.click(addButton)
    fireEvent.click(addButton)

    expect(screen.queryByText("No achievements yet")).not.toBeInTheDocument()
    expect(records()).toHaveLength(2)

    const first = getRecord(0)
    const second = getRecord(1)
    for (const [index, record] of [first, second].entries()) {
      expect(monthOf(record)).toHaveValue("")
      expect(yearOf(record)).toHaveValue("")
      expect(yearOf(record)).toHaveAttribute("placeholder", "YYYY")
      expect(yearOf(record)).not.toHaveAccessibleDescription()
      const removeButton = within(record).getByRole("button", {
        name: `Remove achievement ${index + 1}`,
      })
      expect(removeButton).toHaveTextContent("Remove")
    }

    fireEvent.change(within(second).getByRole("textbox", { name: "Title" }), {
      target: { value: "Second award" },
    })
    fireEvent.change(yearOf(second), { target: { value: "2026" } })

    expect(within(first).getByRole("textbox", { name: "Title" })).toHaveValue("")
    expect(stored()).toBe("Second award||2026")

    fireEvent.click(screen.getByRole("button", { name: "Remove achievement 1" }))
    expect(records()).toHaveLength(1)
    expect(within(getRecord(0)).getByRole("textbox", { name: "Title" })).toHaveValue("Second award")
  })

  it("writes edited link URLs back into the stored achievement record", () => {
    renderHarness("Award|Org|2026-04")

    const record = getRecord(0)
    const linkInput = within(record).getByRole("textbox", { name: "Link" })

    fireEvent.change(linkInput, { target: { value: "https://example.test/cert" } })

    expect(linkInput).toHaveValue("https://example.test/cert")
    expect(stored()).toBe("Award|Org|2026-04|https://example.test/cert")
  })

  it("shows a year-only date with an empty month and keeps it as written", () => {
    renderHarness("Award | Faculty | 2024")

    const record = getRecord(0)
    expect(monthOf(record)).toHaveValue("")
    expect(yearOf(record)).toHaveValue("2024")
    expect(stored()).toBe("Award | Faculty | 2024")
  })

  it("gives every date control of every record its own id", () => {
    renderHarness("First | Faculty | 2024-01\nSecond | Faculty | 2025-02")

    const rowRecords = records()
    const ids = rowRecords.flatMap((record) => [monthOf(record).id, yearOf(record).id])
    expect(new Set(ids).size).toBe(4)

    for (const record of rowRecords) {
      const titleId = within(record).getByRole("textbox", { name: "Title" }).id
      expect(titleId.endsWith("-name")).toBe(true)
      const prefix = titleId.slice(0, -"name".length)
      expect(monthOf(record).id).toBe(`${prefix}month`)
      expect(yearOf(record).id).toBe(`${prefix}year`)
    }
  })
})
