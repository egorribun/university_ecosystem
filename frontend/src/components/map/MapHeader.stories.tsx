import type { Meta, StoryObj, Decorator } from "@storybook/react-vite"
import { MapHeader } from "./MapHeader"

// Wave 196 SW1 — MapHeader Storybook fixture (LEAF tier batch 2).
//
// The shared PageHeader (icon tile + i18n title + neutral badge pill, ADR-057
// "Page header") used by every page header. Zero props — the content is
// i18n-driven via the global I18nextProvider; the semantic tokens come from
// the global theme.
//
// Variants: Default / DarkMode.

const themed = (dark: boolean): Decorator => {
  // eslint-disable-next-line react/display-name -- Storybook decorator, not a render component
  return (Story) => (
    <div className={dark ? "dark" : undefined}>
      <div className="map-theme" style={{ background: "var(--bg-page)", padding: "2rem" }}>
        <Story />
      </div>
    </div>
  )
}

const meta: Meta<typeof MapHeader> = {
  title: "Map/MapHeader",
  component: MapHeader,
  parameters: {
    layout: "fullscreen",
    chromatic: { pauseAnimationAtEnd: true },
  },
  tags: ["autodocs"],
}

export default meta
type Story = StoryObj<typeof MapHeader>

export const Default: Story = {
  decorators: [themed(false)],
}

export const DarkMode: Story = {
  decorators: [themed(true)],
  parameters: { backgrounds: { default: "dark" } },
}
