import { cleanup, render, screen, within } from "@testing-library/react"
import { axe } from "jest-axe"
import { afterEach, beforeAll, describe, expect, it } from "vitest"

import i18n from "@/i18n/config"

import { PasswordRequirements } from "./PasswordRequirements"

/** Meets every rule of the server's policy. */
const ACCEPTED = "Long-enough-1"

/** Each item's text as a screen reader reads it, hidden state included. */
const spokenItems = () =>
  screen.getAllByRole("listitem").map((item) => item.textContent?.replace(/\s+/g, " ").trim())

const metStates = () =>
  screen
    .getAllByRole("listitem")
    .map((item) => [item.getAttribute("data-requirement"), item.getAttribute("data-met")])

describe("PasswordRequirements", () => {
  beforeAll(async () => {
    await i18n.loadNamespaces("auth")
    await i18n.changeLanguage("en")
  })

  afterEach(async () => {
    // Unmount first: a language change would update a mounted list outside act.
    cleanup()
    await i18n.changeLanguage("en")
  })

  it("lists every rule of the server's policy, none met for an empty password", () => {
    render(<PasswordRequirements password="" />)

    expect(spokenItems()).toEqual([
      "≥ 12 characters (not met)",
      "Uppercase letter (not met)",
      "Lowercase letter (not met)",
      "Digit (not met)",
      "Special character (not met)",
    ])
  })

  it("marks each rule the password meets", () => {
    const { rerender } = render(<PasswordRequirements password="abc1" />)
    expect(metStates()).toEqual([
      ["length", "false"],
      ["uppercase", "false"],
      ["lowercase", "true"],
      ["digit", "true"],
      ["special", "false"],
    ])

    rerender(<PasswordRequirements password={ACCEPTED} />)
    expect(spokenItems()).toEqual([
      "≥ 12 characters (met)",
      "Uppercase letter (met)",
      "Lowercase letter (met)",
      "Digit (met)",
      "Special character (met)",
    ])
  })

  it("shows the state by shape and hidden text, not by colour alone", () => {
    render(<PasswordRequirements password="A" />)

    const met = screen.getByText("Uppercase letter").closest("li")!
    const unmet = screen.getByText("Lowercase letter").closest("li")!
    expect(met).toHaveClass("text-brand")
    expect(met.querySelector("svg")).not.toBeNull()
    expect(within(met).getByText("(met)")).toHaveClass("sr-only")
    expect(unmet).toHaveClass("text-[color:var(--text-secondary)]")
    expect(unmet.querySelector("svg")).toBeNull()
    expect(unmet.querySelector(".rounded-full")).not.toBeNull()
    expect(within(unmet).getByText("(not met)")).toHaveClass("sr-only")
    // The icons are decoration; the text carries the state.
    for (const item of [met, unmet]) {
      expect(item.firstElementChild).toHaveAttribute("aria-hidden", "true")
    }
  })

  it("adds the form's own items after the policy's rules", () => {
    render(
      <PasswordRequirements
        password=""
        className="mt-1"
        extra={[{ id: "match", label: "auth:register.passwordChip.match", met: true }]}
      />
    )

    expect(screen.getByRole("list")).toHaveClass("flex", "flex-wrap", "mt-1")
    expect(spokenItems().at(-1)).toBe("Passwords match (met)")
    expect(metStates().at(-1)).toEqual(["match", "true"])
  })

  it("speaks the active language", async () => {
    await i18n.changeLanguage("ru")
    render(<PasswordRequirements password="Пароль" />)

    expect(spokenItems()).toEqual([
      "≥ 12 символов (не выполнено)",
      "Заглавная буква (выполнено)",
      "Строчная буква (выполнено)",
      "Цифра (не выполнено)",
      "Спецсимвол (не выполнено)",
    ])
  })

  it("passes automated accessibility checks", async () => {
    const { container } = render(<PasswordRequirements password="Aa1" />)

    expect(await axe(container)).toHaveNoViolations()
  })
})
