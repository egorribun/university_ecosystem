import type { Meta, StoryObj } from "@storybook/react-vite"
import { NewsDetailSkeleton } from "./NewsDetailSkeleton"

// Self-contained: brings its own `.news-theme` wrapper and min-h-screen, so no
// decorator is needed (only `layout: fullscreen`).
const meta: Meta<typeof NewsDetailSkeleton> = {
  title: "News/NewsDetailSkeleton",
  component: NewsDetailSkeleton,
  tags: ["autodocs"],
  parameters: { layout: "fullscreen" },
}

export default meta
type Story = StoryObj<typeof NewsDetailSkeleton>

export const Default: Story = {}
