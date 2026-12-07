import { cleanup, render, screen } from "@testing-library/react"
import { axe } from "jest-axe"
import { afterEach, beforeAll, describe, expect, it } from "vitest"

import i18n from "@/i18n/config"

import { PasswordStrengthMeter } from "./PasswordStrengthMeter"

/** The bar: drawn for sight, hidden from assistive technology. */
const meter = () => screen.getByRole("progressbar", { hidden: true })
/** The row's text, which states the level. */
const levelText = () => screen.getByText("Password strength").nextElementSibling

describe("PasswordStrengthMeter", () => {
  beforeAll(async () => {
    await i18n.loadNamespaces("auth")
    await i18n.changeLanguage("en")
  })

  afterEach(async () => {
    // Unmount first: a language change would update a mounted meter outside act.
    cleanup()
    await i18n.changeLanguage("en")
  })

  it("renders nothing for an empty password", () => {
    const { container } = render(<PasswordStrengthMeter password="" score={4} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("reserves an invisible row while the password is not scored yet", () => {
    render(<PasswordStrengthMeter password="a" score={null} />)

    const row = meter().parentElement!
    expect(row).toHaveClass("invisible")
    expect(row).toHaveAttribute("data-password-strength", "pending")
    expect(meter()).not.toHaveAttribute("aria-valuenow")
    expect(meter().firstElementChild).toHaveStyle({ width: "0%" })
    // The level slot keeps one line's height with a no-break space.
    expect(levelText()?.textContent).toBe("\u00a0")
  })

  it.each([
    [0, "Very weak", 10, "bg-error-text"],
    [1, "Weak", 30, "bg-error-text"],
    [2, "Medium", 55, "bg-warning-text"],
    [3, "Good", 75, "bg-success-text"],
    [4, "Excellent", 100, "bg-success-text"],
  ] as const)("shows score %i as %s, %i%% of a %s bar", (score, label, percent, tone) => {
    render(<PasswordStrengthMeter password="a" score={score} />)

    const row = meter().parentElement!
    expect(row).not.toHaveClass("invisible")
    expect(row).toHaveAttribute("data-password-strength", String(score))
    expect(meter()).toHaveAttribute("aria-valuenow", String(percent))
    expect(meter().firstElementChild).toHaveStyle({ width: `${percent}%` })
    expect(meter().firstElementChild).toHaveClass(tone)
    expect(levelText()).toHaveTextContent(label)
  })

  it.each([-1, 5, 99, 2.5])("treats score %s outside the analyser's range as no score", (score) => {
    render(<PasswordStrengthMeter password="a" score={score} />)

    expect(meter().parentElement).toHaveClass("invisible")
    expect(meter()).not.toHaveAttribute("aria-valuenow")
  })

  it("labels the meter in Russian", async () => {
    await i18n.changeLanguage("ru")
    render(<PasswordStrengthMeter password="a" score={3} />)

    expect(screen.getByText("Надёжность пароля").nextElementSibling).toHaveTextContent("Хороший")
  })

  it("states the level in text and keeps the bar out of the accessibility tree", async () => {
    const { container } = render(<PasswordStrengthMeter password="a" score={2} />)

    // The bar is unnamed, so it must not be exposed: the row is what is read.
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
    expect(meter()).toHaveAttribute("aria-hidden", "true")
    expect(meter()).not.toHaveAccessibleName()
    // No label of the bar can be mistaken for the password field's label.
    expect(container.querySelector("[aria-label], [aria-labelledby]")).toBeNull()
    expect(container).toHaveTextContent("Password strengthMedium")
    expect(await axe(container)).toHaveNoViolations()
  })
})
