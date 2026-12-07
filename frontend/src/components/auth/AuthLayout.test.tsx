import { createRef } from "react"
import { render, screen } from "@testing-library/react"
import { axe } from "jest-axe"
import { describe, expect, it } from "vitest"

import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import {
  AuthHeader,
  AuthLayout,
  authInputClassName,
  authLabelClassName,
  authLinkClassName,
  authPrimaryButtonClassName,
} from "./AuthLayout"

// Blur and gradients are not part of the flat auth page.
const DECORATIVE_CLASS = /blur|gradient|bg-linear|bg-radial|bg-conic/u
const HEAVY_WEIGHT_CLASS = /\bfont-(?:bold|extrabold|black)\b/u

function renderScreen() {
  return render(
    <AuthLayout screen="forgot-password" labelledBy="screen-heading">
      <AuthHeader id="screen-heading" title="Reset password" subtitle="Enter your email." />
      <form aria-label="request">
        <input aria-label="Email" />
      </form>
    </AuthLayout>
  )
}

describe("AuthLayout", () => {
  it("names one region by its heading and exposes the screen hook", () => {
    renderScreen()

    const region = screen.getByRole("region", { name: "Reset password" })
    expect(region).toHaveAttribute("data-auth-screen", "forgot-password")
    expect(region.querySelectorAll("form")).toHaveLength(1)
    expect(screen.getByRole("heading", { level: 1, name: "Reset password" })).toHaveAttribute(
      "id",
      "screen-heading"
    )
    expect(screen.getByText("Enter your email.")).toHaveClass("text-sm", "text-text-secondary")
  })

  it("renders the decorative university logo once, before the content", () => {
    const { container } = renderScreen()

    const images = container.querySelectorAll("img")
    expect(images).toHaveLength(1)
    const logo = images[0]!
    expect(logo).toHaveAttribute("alt", "")
    expect(logo.getAttribute("src")).toMatch(/guu_logo/u)
    expect(logo).toHaveAttribute("width", "48")
    expect(logo).toHaveAttribute("height", "48")
    expect(logo.nextElementSibling?.tagName).toBe("HEADER")
    // Same round light plate as the navbar and footer marks: the navy half
    // of the logo stays visible on the dark card. The brand colours are kept.
    expect(logo).toHaveClass("rounded-full", "bg-(--brand-mark-plate)", "border-border-subtle")
    // A 48px plate keeps the 34px mark of the earlier 56px plate.
    expect(logo).toHaveClass("size-12", "p-1.5", "mb-4")
    expect(logo.className).not.toMatch(/invert|filter|brightness|grayscale/u)
  })

  it("draws a flat page and dissolves the card into a full-width form on phones", () => {
    const { container } = renderScreen()
    const page = container.firstElementChild as HTMLElement
    const card = screen.getByRole("region", { name: "Reset password" })

    expect(page).toHaveClass("min-h-dvh", "bg-page", "sm:items-center")
    expect(card).toHaveClass("w-full", "max-w-[25rem]")
    // Card chrome exists only from the `sm` breakpoint up.
    for (const name of ["sm:border", "sm:border-border-subtle", "sm:bg-surface", "sm:shadow-xs"]) {
      expect(card).toHaveClass(name)
      expect(card).not.toHaveClass(name.slice("sm:".length))
    }
    expect(card).toHaveClass(
      "pr-[max(1.25rem,env(safe-area-inset-right))]",
      "pl-[max(1.25rem,env(safe-area-inset-left))]"
    )
    // Compact vertical padding lets the registration card fit 1440x900.
    expect(page).toHaveClass("sm:py-6")
    expect(card).toHaveClass("sm:px-8", "sm:py-6")
    expect(card.querySelector("header")).toHaveClass("mb-6")
    for (const element of [page, card]) {
      expect(element.className).not.toMatch(DECORATIVE_CLASS)
    }
  })

  it("widens only a wide card, and only on a large screen", () => {
    const { unmount } = renderScreen()
    const narrow = screen.getByRole("region", { name: "Reset password" })
    expect(narrow.className).not.toMatch(/\blg:max-w-/u)
    unmount()

    render(
      <AuthLayout screen="register" labelledBy="wide-heading" wide>
        <AuthHeader id="wide-heading" title="Create account" />
      </AuthLayout>
    )
    const wide = screen.getByRole("region", { name: "Create account" })
    // Phones and tablets keep the one-column card; two columns need lg.
    expect(wide).toHaveClass("w-full", "max-w-[25rem]", "lg:max-w-[46rem]")
    expect(wide).toHaveClass("sm:px-8", "sm:py-6")
  })

  it("has no axe violations", async () => {
    const { container } = renderScreen()
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe("AuthHeader", () => {
  it("omits the description when none is given", () => {
    const { container } = render(<AuthHeader id="only-title" title="Sign in" />)

    expect(container.querySelector("header")?.children).toHaveLength(1)
    expect(screen.getByRole("heading", { level: 1, name: "Sign in" })).not.toHaveAttribute(
      "tabindex"
    )
  })

  it("forwards a focus target for programmatic focus", () => {
    const headingRef = createRef<HTMLHeadingElement>()
    render(
      <AuthHeader
        id="focus-title"
        title="Password updated"
        headingRef={headingRef}
        headingTabIndex={-1}
      />
    )

    const heading = screen.getByRole("heading", { level: 1, name: "Password updated" })
    expect(headingRef.current).toBe(heading)
    expect(heading).toHaveAttribute("tabindex", "-1")
    expect(heading).toHaveClass("text-2xl", "font-semibold")
  })
})

describe("auth control classes", () => {
  it("use one flat accent, one control radius and 400/500 weights", () => {
    // The flat primitives carry the accent and weights; auth sets the radius
    // and gives text fields the button's 48px height.
    expect(authPrimaryButtonClassName).toBe("rounded-xs")
    expect(authInputClassName).toBe("h-12 rounded-xs py-0")
    render(
      <>
        <Button variant="solid" size="md" fullWidth className={authPrimaryButtonClassName}>
          Continue
        </Button>
        <Input aria-label="Email" className={authInputClassName} />
      </>
    )
    const button = screen.getByRole("button", { name: "Continue" })
    expect(button).toHaveClass(
      "rounded-xs",
      "bg-brand-solid",
      "hover:bg-brand-solid-hover",
      "font-medium"
    )
    expect(button).not.toHaveClass("rounded-lg")
    const input = screen.getByRole("textbox", { name: "Email" })
    expect(input).toHaveClass("rounded-xs", "font-normal", "border-(--input-border)", "bg-surface")
    expect(input).not.toHaveClass("rounded-lg")
    expect(input).toHaveClass("h-12", "min-h-12", "py-0", "text-base")
    expect(input).not.toHaveClass("py-3")
    expect(button).toHaveClass("min-h-12")
    for (const control of [button, input]) {
      expect(control.className).not.toMatch(HEAVY_WEIGHT_CLASS)
      expect(control.className).not.toMatch(DECORATIVE_CLASS)
    }
    expect(authLabelClassName).toContain("font-medium")
    expect(authLinkClassName).toContain("focus-visible:ring-2")
    for (const classes of [
      authPrimaryButtonClassName,
      authInputClassName,
      authLabelClassName,
      authLinkClassName,
    ]) {
      expect(classes).not.toMatch(HEAVY_WEIGHT_CLASS)
      expect(classes).not.toMatch(DECORATIVE_CLASS)
    }
  })
})
