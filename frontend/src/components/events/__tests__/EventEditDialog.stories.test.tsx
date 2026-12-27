import { composeStories } from "@storybook/react-vite"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import * as stories from "@/components/events/EventEditDialog.stories"

const composed = composeStories(stories)

describe("EventEditDialog stories", () => {
  it.each([
    ["Default", composed.Default],
    ["Loading", composed.Loading],
    ["DateError", composed.DateError],
  ])("renders the %s story", (_name, Story) => {
    render(<Story />)

    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })
})
