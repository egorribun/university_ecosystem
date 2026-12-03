import type { Meta, StoryObj, Decorator } from "@storybook/react-vite"
import { LazyMotion, domAnimation } from "framer-motion"
import { DocumentTheme } from "../../../.storybook/DocumentTheme"
import { MapShortcutsOverlay } from "./MapShortcutsOverlay"

// Wave 196 SW1 — MapShortcutsOverlay Storybook fixture (LEAF tier batch 2).
//
// Keyboard-shortcuts help dialog for the campus map. Controlled via `open` +
// `onClose` props (unlike the Events/News shortcut overlays, which self-toggle
// on a "?"-keypress and render null statically — those are SKIP). Story passes
// `open: true` to render the full dialog. Uses framer-motion `m.*` +
// AnimatePresence + useFocusTrap → LazyMotion decorator. `.map-theme` supplies
// the `--map-*` tokens; the dialog itself is a flat surface. layout
// fullscreen (the overlay is `fixed inset-0 z-modal`); `pauseAnimationAtEnd`
// freezes the spring entrance for Chromatic. The overlay is portalled to
// <body>, so dark mode goes on the document root (DocumentTheme).
//
// Variants: Default (open dialog) / DarkMode.

const themed = (dark: boolean): Decorator => {
  // eslint-disable-next-line react/display-name -- Storybook decorator, not a render component
  return (Story) => (
    <LazyMotion features={domAnimation}>
      <DocumentTheme dark={dark}>
        <div className="map-theme" style={{ background: "var(--bg-page)", minHeight: "100vh" }}>
          <Story />
        </div>
      </DocumentTheme>
    </LazyMotion>
  )
}

const meta: Meta<typeof MapShortcutsOverlay> = {
  title: "Map/MapShortcutsOverlay",
  component: MapShortcutsOverlay,
  parameters: {
    layout: "fullscreen",
    chromatic: { pauseAnimationAtEnd: true },
  },
  tags: ["autodocs"],
}

export default meta
type Story = StoryObj<typeof MapShortcutsOverlay>

export const Default: Story = {
  args: { open: true, onClose: () => {} },
  decorators: [themed(false)],
}

export const DarkMode: Story = {
  args: { open: true, onClose: () => {} },
  decorators: [themed(true)],
  parameters: { backgrounds: { default: "dark" } },
}
