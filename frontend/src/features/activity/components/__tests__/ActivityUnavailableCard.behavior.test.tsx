import { render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it } from "vitest"

import { ActivityUnavailableCard } from "../ActivityUnavailableCard"
import enActivity from "@/i18n/locales/en/activity.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

describe("ActivityUnavailableCard translations", () => {
  it("loads the activity namespace to explain that the section could not be loaded", () => {
    const requested: string[] = []
    const i18n = createLazyI18n(
      { activity: enActivity },
      { language: "en", requestedNamespaces: requested }
    )

    render(
      <I18nextProvider i18n={i18n}>
        <ActivityUnavailableCard title="Attendance" />
      </I18nextProvider>
    )

    expect(requested).toContain("activity")
    expect(screen.getByRole("group", { name: "Attendance" })).toHaveTextContent(
      "AttendanceThis section couldn't be loaded."
    )
  })
})
