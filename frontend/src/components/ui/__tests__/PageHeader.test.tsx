import { render, screen } from "@testing-library/react"
import { Newspaper } from "lucide-react"
import { describe, expect, it } from "vitest"

import { PageHeader } from "@/components/ui/PageHeader"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

describe("PageHeader", () => {
  it("renders the canonical title row: hidden-on-phone icon tile and a fluid semibold h1", () => {
    const { container } = render(<PageHeader icon={Newspaper} title="University news" />)

    const header = container.querySelector("header")!
    const heading = screen.getByRole("heading", { level: 1, name: "University news" })
    expect(header).toHaveClass("space-y-4")
    expect(header).toContainElement(heading)
    // The large Events-sized title (owner decision 2026-12-06).
    expect(heading).toHaveClass(
      "text-fluid-h1",
      "font-semibold",
      "tracking-tight",
      "text-text-primary"
    )
    expectBaseUtility(heading, "font-size", "var(--fs-fluid-h1)")
    // A long title wraps, breaking inside a word if it must, on a 320px phone.
    expect(heading).toHaveClass("min-w-0", "max-w-full", "break-words")
    expect(heading).not.toHaveClass("whitespace-nowrap")
    // The title is the heading's own text node, so readers of direct text
    // nodes (the authenticated visual audit) see exactly the title.
    expect(heading.childNodes).toHaveLength(1)
    expect(heading.firstChild?.nodeType).toBe(Node.TEXT_NODE)

    // The title group wraps inside a 320px phone instead of overflowing.
    expect(heading.parentElement).toHaveClass("flex-wrap", "min-w-0")

    const tile = heading.previousElementSibling as HTMLElement
    expect(tile).toHaveAttribute("aria-hidden", "true")
    expect(tile).toHaveClass(
      "hidden",
      "sm:flex",
      "h-11",
      "w-11",
      "rounded-xl",
      "border-border-subtle"
    )
    expect(tile.querySelector("svg")).not.toBeNull()

    // No optional slot renders an empty wrapper.
    expect(heading.nextElementSibling).toBeNull()
    expect(heading.parentElement!.nextElementSibling).toBeNull()
  })

  it("renders a static label badge beside the heading without a live region", () => {
    render(<PageHeader icon={Newspaper} title="Campus map" badge="Interactive" />)

    const badge = screen.getByText("Interactive")
    expect(screen.getByRole("heading", { level: 1, name: "Campus map" })).not.toContainElement(
      badge
    )
    expect(badge).not.toHaveAttribute("role")
    expect(badge).not.toHaveAttribute("aria-label")
    expect(badge).toHaveClass(
      "rounded-full",
      "border-border-subtle",
      "bg-surface",
      "text-fluid-h3",
      "font-medium",
      "text-text-secondary",
      "max-w-full"
    )
    // The pill scales with the fluid title instead of staying a fixed 14px.
    expectBaseUtility(badge, "font-size", "var(--fs-fluid-h3)")
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("announces a count badge as a status and keeps a zero count visible", () => {
    render(<PageHeader icon={Newspaper} title="Events" badge={0} badgeLabel="Events: 0" />)

    expect(screen.getByRole("heading", { level: 1, name: "Events" })).toBeInTheDocument()
    expect(screen.getByRole("status", { name: "Events: 0" })).toHaveTextContent("0")
  })

  it("places search before trailing actions and only pushes actions right without search", () => {
    const { rerender } = render(
      <PageHeader
        icon={Newspaper}
        title="News"
        search={<input aria-label="Search" />}
        actions={<button type="button">Add</button>}
      >
        <div data-testid="extra-row" />
      </PageHeader>
    )

    const searchSlot = screen.getByRole("textbox", { name: "Search" }).parentElement!
    const actionsSlot = screen.getByRole("button", { name: "Add" }).parentElement!
    expect(searchSlot).toHaveClass("relative", "w-full", "sm:ml-auto", "sm:w-64", "lg:w-72")
    expect(searchSlot.nextElementSibling).toBe(actionsSlot)
    expect(actionsSlot).not.toHaveClass("ml-auto")
    expect(screen.getByTestId("extra-row").parentElement).toBe(
      screen.getByRole("heading").closest("header")
    )

    rerender(
      <PageHeader icon={Newspaper} title="Schedule" actions={<button type="button">Open</button>} />
    )
    const trailing = screen.getByRole("button", { name: "Open" }).parentElement!
    expect(trailing).toHaveClass("ml-auto", "shrink-0")
    expectBaseUtility(trailing, "margin-left", "auto")
  })

  it("lets the page choose the outer spacing", () => {
    const { container } = render(<PageHeader icon={Newspaper} title="Map" className="mb-4" />)
    expect(container.querySelector("header")).toHaveClass("space-y-4", "mb-4")
  })
})
