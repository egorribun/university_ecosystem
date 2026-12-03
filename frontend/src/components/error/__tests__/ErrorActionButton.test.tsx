import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { ErrorActionButton } from "@/components/error/ErrorActionButton"
import { Button } from "@/components/ui/Button"

/** Tag, sorted attributes and inner markup: what the browser renders, independent of prop order. */
function renderedMarkup(element: HTMLElement) {
  return {
    tag: element.tagName,
    attributes: Array.from(element.attributes)
      .map(({ name, value }) => `${name}=${value}`)
      .sort(),
    inner: element.innerHTML,
  }
}

describe("ErrorActionButton", () => {
  it.each(["solid", "outline"] as const)(
    "renders the same %s markup as the shared Button",
    (variant) => {
      render(
        <>
          <Button type="button" variant={variant} onClick={() => undefined}>
            Shared
          </Button>
          <ErrorActionButton variant={variant} onClick={() => undefined}>
            Shared
          </ErrorActionButton>
        </>
      )
      const [shared, fallback] = screen.getAllByRole("button", { name: "Shared" })

      expect(renderedMarkup(fallback!)).toEqual(renderedMarkup(shared!))
    }
  )

  it("runs its action on every click", () => {
    const onClick = vi.fn()
    render(
      <ErrorActionButton variant="outline" onClick={onClick}>
        Go home
      </ErrorActionButton>
    )

    fireEvent.click(screen.getByRole("button", { name: "Go home" }))
    fireEvent.click(screen.getByRole("button", { name: "Go home" }))

    expect(onClick).toHaveBeenCalledTimes(2)
  })
})
