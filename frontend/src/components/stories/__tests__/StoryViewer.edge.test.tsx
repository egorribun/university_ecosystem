import { useEffect } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AppShellProvider, useAppShell } from "@/contexts/AppShellContext"
import type { DashboardStory } from "@/hooks/useDashboardStories"
import enDashboard from "@/i18n/locales/en/dashboard.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { StoryViewer } from "../StoryViewer"

const createStory = (overrides: Partial<DashboardStory> = {}): DashboardStory => ({
  id: "story-1",
  title: "Campus Opening",
  short_text: "Welcome to the new term.",
  created_at: "2026-09-01T08:00:00Z",
  expires_at: "2026-09-08T08:00:00Z",
  published_at: "2026-09-01T08:00:00Z",
  is_active: true,
  cover_url: null,
  cover_url_optimized: null,
  cta_url: null,
  ...overrides,
})

const createDefaultProps = () => ({
  stories: [createStory()],
  activeStoryIndex: 0 as number | null,
  progress: 0,
  run: { key: "story-1#1:0", offsetMs: 0, durationMs: 6500, paused: false },
  onClose: vi.fn(),
  onNext: vi.fn(),
  onPrev: vi.fn(),
  onPause: vi.fn(),
  onResume: vi.fn(),
  pausedByUser: false,
  onTogglePause: vi.fn(),
  onCoveredChange: vi.fn(),
})

describe("StoryViewer — edge cases", () => {
  beforeEach(() => {
    document.body.style.overflow = ""
  })

  afterEach(() => {
    document.body.style.overflow = ""
    vi.restoreAllMocks()
  })

  it("keeps another overlay's empty-key scroll lock intact when the viewer opens and closes", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const props = createDefaultProps()

    const OverlayHarness = ({ activeStoryIndex }: { activeStoryIndex: number | null }) => {
      const { setOverlayState } = useAppShell()
      useEffect(() => {
        setOverlayState("", { blurred: false, scrollLocked: true })
        return () => setOverlayState("", null)
      }, [setOverlayState])
      return <StoryViewer {...props} activeStoryIndex={activeStoryIndex} />
    }

    const view = render(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <OverlayHarness activeStoryIndex={null} />
        </AppShellProvider>
      </I18nextProvider>
    )
    expect(document.body.style.overflow).toBe("hidden")

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <OverlayHarness activeStoryIndex={0} />
        </AppShellProvider>
      </I18nextProvider>
    )
    expect(screen.getByRole("dialog", { name: "Campus Opening" })).toBeInTheDocument()
    expect(document.body.style.overflow).toBe("hidden")

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <OverlayHarness activeStoryIndex={null} />
        </AppShellProvider>
      </I18nextProvider>
    )
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(document.body.style.overflow).toBe("hidden")

    view.unmount()
    expect(document.body.style.overflow).toBe("")
  })

  it.each([
    "/events\u0000",
    "/events\u0001",
    "/events\u001f",
    "/events\u007f",
    "/events\tnews",
    "https://example.edu/\u001f",
    "https://example.edu/\u007f",
  ])("rejects CTA URL %j containing an ASCII control character", async (ctaUrl) => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const props = {
      ...createDefaultProps(),
      stories: [createStory({ cta_url: ctaUrl })],
    }

    const ViewerPage = () => (
      <I18nextProvider i18n={i18n}>
        <StoryViewer {...props} />
      </I18nextProvider>
    )

    await renderWithRouter({ ui: ViewerPage, authProvider: false })
    expect(screen.getByRole("dialog", { name: "Campus Opening" })).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Open link" })).not.toBeInTheDocument()
  })

  it("accepts internal CTA paths with printable space characters (0x20)", async () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const props = {
      ...createDefaultProps(),
      stories: [createStory({ cta_url: "/events/open day" })],
    }

    const ViewerPage = () => (
      <I18nextProvider i18n={i18n}>
        <StoryViewer {...props} />
      </I18nextProvider>
    )

    await renderWithRouter({ ui: ViewerPage, authProvider: false })
    const link = screen.getByRole("link", { name: "Open link" })
    expect(link).toHaveAttribute("href", "/events/open%20day")
  })

  it.each([
    "foo/https://example.edu/news",
    "bar/http://example.edu/news",
    "?next=https://example.edu/news",
  ])("rejects relative CTA %j that embeds an http(s) URL after a prefix", async (ctaUrl) => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const props = {
      ...createDefaultProps(),
      stories: [createStory({ cta_url: ctaUrl })],
    }

    const ViewerPage = () => (
      <I18nextProvider i18n={i18n}>
        <StoryViewer {...props} />
      </I18nextProvider>
    )

    await renderWithRouter({ ui: ViewerPage, authProvider: false })
    expect(screen.getByRole("dialog", { name: "Campus Opening" })).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Open link" })).not.toBeInTheDocument()
  })

  it("calls the latest onResume callback on pointerup after props update", () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const firstResume = vi.fn()
    const secondResume = vi.fn()
    const baseProps = createDefaultProps()

    const view = render(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <StoryViewer {...baseProps} onResume={firstResume} />
        </AppShellProvider>
      </I18nextProvider>
    )

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <AppShellProvider>
          <StoryViewer {...baseProps} onResume={secondResume} />
        </AppShellProvider>
      </I18nextProvider>
    )

    fireEvent.pointerUp(screen.getByRole("heading", { name: "Campus Opening" }))

    expect(firstResume).not.toHaveBeenCalled()
    expect(secondResume).toHaveBeenCalledTimes(1)
  })

  it("accepts uppercase HTTPS CTA links and preloads cover_url_optimized for the next story", async () => {
    const i18n = createLazyI18n({ dashboard: enDashboard })
    const props = {
      ...createDefaultProps(),
      stories: [
        createStory({ id: "s1", cta_url: "HTTPS://EXAMPLE.EDU/NEWS" }),
        createStory({
          id: "s2",
          title: "Next Story",
          cover_url: "https://cdn.example.edu/raw.jpg",
          cover_url_optimized: "https://cdn.example.edu/optimized.webp",
        }),
      ],
    }

    const ViewerPage = () => (
      <I18nextProvider i18n={i18n}>
        <StoryViewer {...props} />
      </I18nextProvider>
    )

    await renderWithRouter({ ui: ViewerPage, authProvider: false })
    const link = screen.getByRole("link", { name: "Open link" })
    expect(link).toHaveAttribute("href", "https://example.edu/NEWS")

    const preload = document.querySelector<HTMLLinkElement>('link[rel="preload"][as="image"]')
    expect(preload).not.toBeNull()
    expect(preload).toHaveAttribute("href", "https://cdn.example.edu/optimized.webp")
  })
})
