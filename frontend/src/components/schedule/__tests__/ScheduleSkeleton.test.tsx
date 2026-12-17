import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ScheduleSkeleton } from "@/components/schedule/ScheduleSkeleton"

const PLACEHOLDER_SELECTOR = '[aria-busy="true"][aria-hidden="true"]'

describe("ScheduleSkeleton", () => {
  it("renders a busy root containing all desktop and mobile schedule placeholders", () => {
    const { container } = render(<ScheduleSkeleton />)

    const root = container.firstElementChild
    expect(root).toHaveAttribute("aria-busy", "true")
    // 8 chrome + 7 desktop header + 42 desktop grid + 6 mobile chips + 9 mobile day cards
    expect(root?.querySelectorAll(PLACEHOLDER_SELECTOR)).toHaveLength(72)
  })
})
