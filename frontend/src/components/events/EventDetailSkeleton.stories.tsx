import type { Meta, StoryObj } from "@storybook/react-vite"
import { EventDetailSkeleton } from "./EventDetailSkeleton"

// Self-contained: brings its own `.events-theme` wrapper + min-h-screen, so no
// decorator is needed (only `layout: fullscreen`).
const meta: Meta<typeof EventDetailSkeleton> = {
  title: "Events/EventDetailSkeleton",
  component: EventDetailSkeleton,
  tags: ["autodocs"],
  parameters: { layout: "fullscreen" },
}

export default meta
type Story = StoryObj<typeof EventDetailSkeleton>

export const Default: Story = {}

export const Narrow: Story = {
  parameters: { viewport: { defaultViewport: "mobile1" } },
}
