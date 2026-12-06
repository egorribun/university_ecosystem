import type { Meta, StoryObj, Decorator } from "@storybook/react-vite"
import { CARD_HOVER_PREVIEW_PANEL_CLASS } from "@/components/ui/CardHoverPreview"
import { NewsQuickView } from "./NewsQuickView"

// NewsQuickView — content of the news card hover preview. In the app it is
// rendered inside CardHoverPreview (a Floating UI tooltip portalled to <body>);
// here the decorator draws the same panel surface around it. It shows only
// what the card does not: the exact publication date and, when the card clamps
// its excerpt, a longer lead.
//
// Variants: Default (date + lead) / DateOnly (excerpt fits the card) / DarkMode.

const baseArgs = {
  createdAt: "2026-05-20T09:00:00Z",
  lead: "The new facility will host teams working across data science, robotics, and computational biology. Students can join the first projects next semester, and the lab will run open seminars every second Thursday.",
  showLead: true,
}

const themed = (dark: boolean): Decorator =>
  function NewsQuickViewFrame(Story) {
    return (
      <div className={dark ? "dark" : undefined}>
        <div className="news-theme" style={{ background: "var(--bg-page)", padding: "2rem" }}>
          <div className={CARD_HOVER_PREVIEW_PANEL_CLASS}>
            <Story />
          </div>
        </div>
      </div>
    )
  }

const meta: Meta<typeof NewsQuickView> = {
  title: "News/NewsQuickView",
  component: NewsQuickView,
  parameters: { layout: "centered" },
  tags: ["autodocs"],
}

export default meta
type Story = StoryObj<typeof NewsQuickView>

export const Default: Story = {
  args: { ...baseArgs },
  decorators: [themed(false)],
}

export const DateOnly: Story = {
  args: { ...baseArgs, showLead: false },
  decorators: [themed(false)],
}

export const DarkMode: Story = {
  args: { ...baseArgs },
  decorators: [themed(true)],
  parameters: { backgrounds: { default: "dark" } },
}
