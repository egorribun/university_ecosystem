import { useEffect, type ReactNode } from "react"
import type { Meta, StoryObj, Decorator } from "@storybook/react-vite"
import BackToTop from "./BackToTop"

// BackToTop shows once `window.scrollY > 420`. The ScrollGate harness
// redefines `window.scrollY` and dispatches a synthetic `scroll` event
// (deferred via rAF so BackToTop's own mount-effect listener is attached
// first) to reveal or hide the control deterministically; Chromium (used by
// both Chromatic and the runtime smoke) permits redefining `scrollY`.
//
// As in MainLayout, the control's zero-height sticky shell follows a
// viewport-tall page and precedes the footer, so it pins to the viewport's
// bottom-right corner without real scrolling.
//
// Variants: Default (scrolled, light) / DarkMode / BelowThreshold (hidden).

const ScrollGate = ({ scrolled, children }: { scrolled: boolean; children: ReactNode }) => {
  useEffect(() => {
    Object.defineProperty(window, "scrollY", {
      value: scrolled ? 600 : 0,
      configurable: true,
      writable: true,
    })
    const id = requestAnimationFrame(() => window.dispatchEvent(new Event("scroll")))
    return () => {
      cancelAnimationFrame(id)
      Object.defineProperty(window, "scrollY", { value: 0, configurable: true, writable: true })
    }
  }, [scrolled])
  return <>{children}</>
}

const themed = (dark: boolean, scrolled: boolean): Decorator => {
  // eslint-disable-next-line react/display-name -- Storybook decorator, not a render component
  return (Story) => (
    <div className={dark ? "dark" : undefined}>
      <div style={{ background: "var(--bg-page)", display: "flex", flexDirection: "column" }}>
        <div style={{ minHeight: "100vh", padding: "2rem" }}>
          <p style={{ color: "var(--text-secondary)", maxWidth: "32rem" }}>
            The back-to-top control appears in the bottom-right corner once the page is scrolled
            past 420px.
          </p>
        </div>
        <ScrollGate scrolled={scrolled}>
          <Story />
        </ScrollGate>
        <footer role="contentinfo" style={{ height: 200 }} />
      </div>
    </div>
  )
}

const meta: Meta<typeof BackToTop> = {
  title: "Motion/BackToTop",
  component: BackToTop,
  parameters: { layout: "fullscreen", chromatic: { pauseAnimationAtEnd: true } },
  tags: ["autodocs"],
}

export default meta
type Story = StoryObj<typeof BackToTop>

export const Default: Story = { decorators: [themed(false, true)] }

export const DarkMode: Story = {
  decorators: [themed(true, true)],
  parameters: { backgrounds: { default: "dark" } },
}

export const BelowThreshold: Story = { decorators: [themed(false, false)] }
