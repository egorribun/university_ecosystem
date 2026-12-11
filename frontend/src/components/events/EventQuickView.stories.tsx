import type { Meta, StoryObj, Decorator } from "@storybook/react-vite"
import { CARD_HOVER_PREVIEW_PANEL_CLASS } from "@/components/ui/CardHoverPreview"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { EventQuickView } from "./EventQuickView"

// EventQuickView — content of the event card hover preview. In the app it is
// rendered inside CardHoverPreview (a Floating UI tooltip portalled to <body>);
// here the decorator draws the same panel surface around it and fixes the
// campus zone. It shows the full date and time range, plus the speaker,
// location and description only where the card truncates them (`clipped`).
//
// Variants: Default (everything clipped) / ScheduleOnly (nothing clipped) / DarkMode.

const baseArgs = {
  startsAt: "2026-06-15T14:00:00Z",
  endsAt: "2026-06-15T16:00:00Z",
  speaker: "Dr. Ivanova, Department of Applied Mathematics",
  location: "ГУК-305, Main academic building, 3rd floor",
  description:
    "A hands-on deep dive into React 19 concurrent features and the new compiler: bring a laptop, we will migrate a small app together and profile the result.",
  clipped: ["speaker", "location", "description"] as const,
}

const themed = (dark: boolean): Decorator =>
  function EventQuickViewFrame(Story) {
    return (
      <CampusTimezoneProvider timeZone="Europe/Moscow">
        <div className={dark ? "dark" : undefined}>
          <div className="events-theme" style={{ background: "var(--bg-page)", padding: "2rem" }}>
            <div className={CARD_HOVER_PREVIEW_PANEL_CLASS}>
              <Story />
            </div>
          </div>
        </div>
      </CampusTimezoneProvider>
    )
  }

const meta: Meta<typeof EventQuickView> = {
  title: "Events/EventQuickView",
  component: EventQuickView,
  parameters: { layout: "centered" },
  tags: ["autodocs"],
}

export default meta
type Story = StoryObj<typeof EventQuickView>

export const Default: Story = {
  args: { ...baseArgs },
  decorators: [themed(false)],
}

export const ScheduleOnly: Story = {
  args: { ...baseArgs, clipped: [] },
  decorators: [themed(false)],
}

export const DarkMode: Story = {
  args: { ...baseArgs },
  decorators: [themed(true)],
  parameters: { backgrounds: { default: "dark" } },
}
