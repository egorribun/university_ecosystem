import { cleanup, render } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { SkeletonMorph } from "@/components/ui/SkeletonMorph"

afterEach(cleanup)

const skeletonOf = (container: HTMLElement) =>
  container.querySelector(".skeleton-morph-skeleton") as HTMLElement

describe("SkeletonMorph skeleton once the content is shown", () => {
  it("is inert and hidden from assistive technology, so it cannot cover the content", () => {
    const { container } = render(
      <SkeletonMorph loaded skeleton={<button type="button">Placeholder control</button>}>
        <span>Loaded content</span>
      </SkeletonMorph>
    )

    const skeleton = skeletonOf(container)
    expect(skeleton).toHaveAttribute("inert")
    expect(skeleton).toHaveAttribute("aria-hidden", "true")
  })

  it("is not inert while it is still the visible placeholder", () => {
    const { container } = render(
      <SkeletonMorph loaded={false} skeleton={<span>Placeholder</span>}>
        <span>Loaded content</span>
      </SkeletonMorph>
    )

    expect(skeletonOf(container)).not.toHaveAttribute("inert")
  })

  it("becomes inert when the content arrives and drops it again if it is replaced", () => {
    const { container, rerender } = render(
      <SkeletonMorph loaded={false} skeleton={<span>Placeholder</span>}>
        <span>Loaded content</span>
      </SkeletonMorph>
    )
    rerender(
      <SkeletonMorph loaded skeleton={<span>Placeholder</span>}>
        <span>Loaded content</span>
      </SkeletonMorph>
    )
    expect(skeletonOf(container)).toHaveAttribute("inert")

    rerender(
      <SkeletonMorph loaded={false} skeleton={<span>Placeholder</span>}>
        <span>Loaded content</span>
      </SkeletonMorph>
    )
    expect(skeletonOf(container)).not.toHaveAttribute("inert")
  })
})
