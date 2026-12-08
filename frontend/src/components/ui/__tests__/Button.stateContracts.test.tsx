import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"

import { Button } from "@/components/ui/Button"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

describe("Button presentation and interaction states", () => {
  it("defaults to the flat solid fill and medium sizing while honoring explicit variants", () => {
    const { rerender } = render(<Button>Save changes</Button>)
    const button = screen.getByRole("button", { name: "Save changes" })
    expect(button).toBeEnabled()
    expect(button).toHaveClass("bg-brand-solid", "font-medium", "min-h-12", "px-5", "py-2.5")
    expect(button).not.toHaveClass("shadow-surface")

    rerender(
      <Button variant="outline" size="sm">
        Save changes
      </Button>
    )
    expect(button).toHaveClass("border", "bg-transparent", "min-h-11", "px-3", "py-2")
    expect(button).not.toHaveClass("min-h-12", "px-5", "py-2.5")
  })

  it("expands to full width only while requested", () => {
    const { rerender } = render(<Button>Continue</Button>)
    const button = screen.getByRole("button", { name: "Continue" })
    expect(button).not.toHaveClass("w-full")

    rerender(<Button fullWidth>Continue</Button>)
    expect(button).toHaveClass("w-full")
    expect(button).toBeEnabled()

    rerender(<Button fullWidth={false}>Continue</Button>)
    expect(button).not.toHaveClass("w-full")
    expect(button).toHaveAccessibleName("Continue")
  })

  it("blocks pointer interaction while disabled and restores the enabled action", () => {
    const onClick = vi.fn()
    const { rerender } = render(
      <Button disabled onClick={onClick}>
        Save changes
      </Button>
    )
    const button = screen.getByRole("button", { name: "Save changes" })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute("aria-disabled", "true")
    expect(button).toHaveClass("pointer-events-none")
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()

    rerender(<Button onClick={onClick}>Save changes</Button>)
    expect(button).toBeEnabled()
    expect(button).not.toHaveAttribute("aria-disabled")
    expect(button).not.toHaveClass("pointer-events-none")
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it("preserves the label and accessible name while loading, then reveals it again", () => {
    const onClick = vi.fn()
    const { rerender } = render(
      <Button loading onClick={onClick}>
        Save changes
      </Button>
    )
    const button = screen.getByRole("button", { name: "Save changes" })
    const label = screen.getByText("Save changes")
    // aria-disabled, not disabled, so a focused button keeps its focus.
    expect(button).toBeEnabled()
    expect(button).toHaveAttribute("aria-disabled", "true")
    expect(button).toHaveAttribute("aria-busy", "true")
    expect(button).toHaveClass("pointer-events-none")
    expect(label).toHaveClass("relative", "opacity-0")
    expect(button).toHaveAccessibleName("Save changes")
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()

    rerender(<Button onClick={onClick}>Save changes</Button>)
    expect(screen.getByText("Save changes")).toBe(label)
    expect(label).toHaveClass("relative")
    expect(label).not.toHaveClass("opacity-0")
    expect(button).toBeEnabled()
    expect(button).not.toHaveAttribute("aria-disabled")
    expect(button).not.toHaveAttribute("aria-busy")
    expect(button).not.toHaveClass("pointer-events-none")
    expect(button).toHaveAccessibleName("Save changes")
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it("keeps a loading button in the tab order and keeps its focus when loading starts", async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <>
        <button type="button">Before</button>
        <Button loading>Save changes</Button>
      </>
    )
    await user.tab()
    await user.tab()
    const button = screen.getByRole("button", { name: "Save changes" })
    expect(button).toHaveFocus()

    rerender(
      <>
        <button type="button">Before</button>
        <Button>Save changes</Button>
      </>
    )
    expect(button).toHaveFocus()
    rerender(
      <>
        <button type="button">Before</button>
        <Button loading>Save changes</Button>
      </>
    )
    expect(button).toHaveFocus()
    expect(button).toHaveAttribute("aria-busy", "true")
  })

  it("does not submit its form while loading, from a click or the keyboard", async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault())
    const { rerender } = render(
      <form onSubmit={onSubmit}>
        <Button type="submit" loading>
          Save changes
        </Button>
      </form>
    )
    const button = screen.getByRole("button", { name: "Save changes" })
    fireEvent.click(button)
    button.focus()
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    expect(onSubmit).not.toHaveBeenCalled()

    rerender(
      <form onSubmit={onSubmit}>
        <Button type="submit">Save changes</Button>
      </form>
    )
    await user.keyboard("{Enter}")
    expect(onSubmit).toHaveBeenCalledOnce()
  })

  it("hides leading and trailing icons while loading so they do not overlap the spinner", () => {
    const { rerender } = render(
      <Button
        loading
        leadingIcon={<span data-testid="lead-icon" />}
        trailingIcon={<span data-testid="trail-icon" />}
      >
        Save changes
      </Button>
    )
    expect(screen.getByTestId("lead-icon").parentElement).toHaveClass("opacity-0")
    expect(screen.getByTestId("trail-icon").parentElement).toHaveClass("opacity-0")

    rerender(
      <Button
        leadingIcon={<span data-testid="lead-icon" />}
        trailingIcon={<span data-testid="trail-icon" />}
      >
        Save changes
      </Button>
    )
    expect(screen.getByTestId("lead-icon").parentElement).not.toHaveClass("opacity-0")
    expect(screen.getByTestId("trail-icon").parentElement).not.toHaveClass("opacity-0")
  })

  it("lays an icon passed as a child out in the label's row", () => {
    render(
      <Button>
        <svg data-testid="icon" aria-hidden="true" />
        Save changes
      </Button>
    )
    // Preflight makes <svg> a block, which stacked it above the text in a
    // plain inline wrapper.
    const label = screen.getByTestId("icon").parentElement!
    expect(label).toHaveClass("inline-flex", "items-center", "gap-2")
    expectBaseUtility(label, "display", "inline-flex")
    expectBaseUtility(label, "align-items", "center")
  })
})
