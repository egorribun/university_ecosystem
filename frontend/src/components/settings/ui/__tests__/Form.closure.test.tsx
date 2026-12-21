import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import {
  Button,
  fadeDelayStyle,
  FormControlLabel,
  securityStatusChipClassName,
  SwitchControl,
} from "@/components/settings/ui/Form"

describe("settings Form compatibility wrappers", () => {
  it("builds the typed fade-delay custom property", () => {
    expect(fadeDelayStyle("120ms")).toEqual({ "--fade-delay": "120ms" })
  })

  it("keeps the security status chip classes complete", () => {
    expect(securityStatusChipClassName).toContain("font-medium")
    expect(securityStatusChipClassName).toContain("px-3")
    expect(securityStatusChipClassName).toContain("py-1")
    expect(securityStatusChipClassName).toContain("rounded-full")
    expect(securityStatusChipClassName).toContain("text-xs")
    expect(securityStatusChipClassName).toContain("text-text-primary")
    expect(securityStatusChipClassName).toContain("border-border-subtle")
    expect(securityStatusChipClassName).toContain("bg-surface-hover")
    expect(securityStatusChipClassName).not.toMatch(/glass|blur|shadow|font-bold/u)
  })

  it("maps all legacy variants and sizes", () => {
    render(
      <div>
        <Button variant="contained" size="small">
          contained
        </Button>
        <Button variant="outlined" size="medium">
          outlined
        </Button>
        <Button variant="text" size="large">
          text
        </Button>
      </div>
    )

    expect(screen.getByRole("button", { name: "contained" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "outlined" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "text" })).toBeInTheDocument()
  })

  it("preserves legacy variant classes and gives explicit icons precedence", () => {
    render(
      <div>
        <Button variant="contained" size="small" startIcon={<span data-testid="start" />}>
          contained
        </Button>
        <Button variant="outlined" size="medium" endIcon={<span data-testid="end" />}>
          outlined
        </Button>
        <Button
          variant="text"
          size="large"
          leadingIcon={<span data-testid="leading" />}
          startIcon={<span data-testid="ignored-start" />}
          trailingIcon={<span data-testid="trailing" />}
          endIcon={<span data-testid="ignored-end" />}
        >
          text
        </Button>
      </div>
    )

    const [contained, outlined, text] = screen.getAllByRole("button")
    expect(contained).toHaveClass("bg-brand-solid", "min-h-11")
    expect(outlined).toHaveClass("border", "min-h-12")
    expect(text).toHaveClass("bg-transparent", "min-h-14")
    expect(screen.getByTestId("start")).toBeInTheDocument()
    expect(screen.getByTestId("end")).toBeInTheDocument()
    expect(screen.getByTestId("leading")).toBeInTheDocument()
    expect(screen.getByTestId("trailing")).toBeInTheDocument()
    expect(screen.queryByTestId("ignored-start")).not.toBeInTheDocument()
    expect(screen.queryByTestId("ignored-end")).not.toBeInTheDocument()
  })

  it("applies destructive error styles without leaking a DOM color attribute", () => {
    render(
      <div>
        <Button variant="outline" color="error">
          Revoke all
        </Button>
        <Button variant="ghost" color="error">
          Revoke one
        </Button>
        <Button variant="solid" color="error">
          Delete account
        </Button>
        <Button>Default</Button>
      </div>
    )

    const outlineError = screen.getByRole("button", { name: "Revoke all" })
    const ghostError = screen.getByRole("button", { name: "Revoke one" })
    const solidError = screen.getByRole("button", { name: "Delete account" })

    expect(outlineError).not.toHaveAttribute("color")
    expect(outlineError).toHaveClass("text-error-text", "hover:bg-error-bg", "border-error-text/30")
    expect(ghostError).not.toHaveAttribute("color")
    expect(ghostError).toHaveClass("text-error-text", "hover:bg-error-bg")
    expect(ghostError).not.toHaveClass("border-error-text/30")
    expect(solidError).not.toHaveAttribute("color")
    expect(solidError).toHaveClass("bg-error-text", "text-on-brand")
    expect(solidError).not.toHaveClass("border-error-text/30")
  })

  it("forwards SwitchControl toggles to onChange with checked state", () => {
    let latestChecked = false
    render(
      <SwitchControl
        checked={false}
        inputId="notif-switch"
        aria-label="Enable alerts"
        onChange={(_event, checked) => {
          latestChecked = checked
        }}
      />
    )
    const toggle = screen.getByRole("switch", { name: "Enable alerts" })
    toggle.click()
    expect(latestChecked).toBe(true)
  })

  it("clones element controls and preserves non-element controls", () => {
    render(
      <div>
        <FormControlLabel value="choice-a" control={<input type="radio" />} label="Choice A" />
        <FormControlLabel value="choice-b" control="raw control" label="Choice B" />
      </div>
    )

    expect(screen.getByRole("radio")).toHaveAttribute("value", "choice-a")
    expect(screen.getByText("raw control")).toBeInTheDocument()

    const firstLabel = screen.getByText("Choice A").closest("label")
    expect(firstLabel).toBeInTheDocument()
    expect(firstLabel).toHaveClass(
      "group",
      "inline-flex",
      "items-center",
      "gap-3",
      "rounded-sm",
      "px-2",
      "py-1.5",
      "cursor-pointer",
      "transition-all",
      "duration-base",
      "hover:bg-surface-hover",
      "border",
      "border-transparent"
    )
    expect(firstLabel?.className).not.toContain("Stryker")
  })
})
