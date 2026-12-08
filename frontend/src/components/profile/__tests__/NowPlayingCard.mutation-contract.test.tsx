import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import type { NowPlaying } from "@/types/spotify"

/**
 * Mutation contracts for the Spotify profile card.  The ordinary component
 * tests exercise the visible happy paths; this suite keeps the values that
 * are otherwise consumed by Framer Motion and inline styles observable so a
 * surviving replacement cannot silently change accessibility or motion
 * behaviour.
 */
const state = vi.hoisted(() => ({
  mediaValues: [false, false] as boolean[],
  mediaCallIndex: 0,
  mediaCalls: [] as string[],
  translationNamespaces: [] as unknown[],
}))

vi.mock("framer-motion", async () => {
  const React = await import("react")
  type Props = Record<string, unknown> & { children?: ReactNode }
  const motionOnly = new Set(["initial", "animate", "exit", "transition", "whileHover", "whileTap"])
  const serialise = (value: unknown) => (value === undefined ? "undefined" : JSON.stringify(value))
  const Motion = React.forwardRef<HTMLElement, Props>(function Motion({ children, ...props }, ref) {
    const tag = (props["data-motion-tag"] as string | undefined) ?? "div"
    const cleaned: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(props)) {
      if (key === "data-motion-tag" || motionOnly.has(key)) continue
      cleaned[key] = value
    }
    return React.createElement(
      tag,
      {
        ...cleaned,
        ref,
        "data-motion-initial": serialise(props.initial),
        "data-motion-animate": serialise(props.animate),
        "data-motion-transition": serialise(props.transition),
        "data-motion-while-hover": serialise(props.whileHover),
        "data-motion-while-tap": serialise(props.whileTap),
      },
      children as ReactNode
    )
  })
  const motion = new Proxy(
    {},
    {
      get: (_target, key) =>
        typeof key === "string"
          ? React.forwardRef<HTMLElement, Props>(function MotionElement(props, ref) {
              return React.createElement(Motion, { ...props, ref, "data-motion-tag": key })
            })
          : undefined,
    }
  )
  return {
    m: motion,
    motion,
    AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
  }
})

vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) => {
    state.mediaCalls.push(query)
    const value =
      state.mediaValues[Math.min(state.mediaCallIndex, state.mediaValues.length - 1)] ?? false
    state.mediaCallIndex += 1
    return value
  },
}))

vi.mock("react-i18next", () => ({
  useTranslation: (namespaces?: string[]) => {
    state.translationNamespaces.push(namespaces)
    return {
      t: (key: string, options?: Record<string, unknown>) =>
        options ? `${key}|${JSON.stringify(options)}` : key,
      i18n: { language: "en", changeLanguage: () => Promise.resolve() },
      namespaces,
    }
  },
}))

import {
  clampNowPlayingProgress,
  getNowPlayingInitial,
  getNowPlayingProgressTransition,
  getNowPlayingTrackKey,
  getNowPlayingTrackTime,
  getNowPlayingTransition,
  isNowPlayingImageVisible,
  isNowPlayingResumed,
  NowPlayingCard,
  shouldAnimateNowPlaying,
  shouldSyncNowPlayingState,
  shouldUseNowPlayingImage,
  shouldUseNowPlayingImageHover,
} from "@/components/profile/NowPlayingCard"

const makeData = (overrides: Partial<NowPlaying> = {}): NowPlaying =>
  ({
    is_playing: false,
    progress_ms: 61_000,
    duration_ms: 125_000,
    track_id: "track-1",
    track_name: "Track name",
    album_name: "Album name",
    album_image_url: "https://example.test/cover.jpg",
    artists: ["Artist one", "Artist two"],
    track_url: "https://open.spotify.com/track/track-1",
    ...overrides,
  }) as NowPlaying

beforeEach(() => {
  state.mediaValues = [false, false]
  state.mediaCallIndex = 0
  state.mediaCalls.length = 0
  state.translationNamespaces.length = 0
})

describe("NowPlayingCard mutation contracts", () => {
  it("keeps the pure progress, playback and motion contracts explicit", () => {
    expect(clampNowPlayingProgress(null, 125_000)).toBe(0)
    expect(clampNowPlayingProgress(undefined, 125_000)).toBe(0)
    expect(clampNowPlayingProgress(Number.NaN, 125_000)).toBe(0)
    expect(clampNowPlayingProgress(5_000, 0)).toBe(5_000)
    expect(clampNowPlayingProgress(-5_000, -1)).toBe(0)
    expect(clampNowPlayingProgress(200_000, 125_000)).toBe(125_000)

    expect(getNowPlayingTrackKey(undefined)).toBeNull()
    expect(getNowPlayingTrackKey(null)).toBeNull()
    expect(getNowPlayingTrackKey("track-1")).toBe("track-1")
    expect(isNowPlayingResumed(true, false)).toBe(true)
    expect(isNowPlayingResumed(false, false)).toBe(false)
    expect(isNowPlayingResumed(true, true)).toBe(false)
    expect(shouldSyncNowPlayingState(false, false, false)).toBe(false)
    expect(shouldSyncNowPlayingState(true, false, false)).toBe(true)
    expect(shouldSyncNowPlayingState(false, true, false)).toBe(true)
    expect(shouldSyncNowPlayingState(false, false, true)).toBe(true)

    expect(shouldAnimateNowPlaying(true, true, false, false, 125_000)).toBe(false)
    expect(shouldAnimateNowPlaying(false, true, false, false, 125_000)).toBe(true)
    expect(shouldAnimateNowPlaying(false, false, false, false, 125_000)).toBe(false)
    expect(shouldAnimateNowPlaying(false, true, true, false, 125_000)).toBe(false)
    expect(shouldAnimateNowPlaying(false, true, false, true, 125_000)).toBe(false)
    expect(shouldAnimateNowPlaying(false, true, false, false, 0)).toBe(false)

    expect(getNowPlayingProgressTransition(true, false, false)).toContain("linear")
    expect(getNowPlayingProgressTransition(false, false, false)).toContain("ease-out")
    expect(getNowPlayingProgressTransition(true, true, false)).toContain("ease-out")
    expect(getNowPlayingProgressTransition(true, false, true)).toContain("ease-out")
    expect(getNowPlayingInitial(true, false, false)).toBe(false)
    expect(getNowPlayingInitial(false, true, false)).toBe(false)
    expect(getNowPlayingInitial(false, false, true)).toBe(false)
    expect(getNowPlayingInitial(false, false, false)).toEqual({
      y: expect.anything(),
      opacity: 0.8,
      scale: 1,
    })
    expect(getNowPlayingTransition(true)).toEqual({ duration: 0 })
    expect(getNowPlayingTransition(false)).toEqual({
      type: "spring",
      stiffness: 520,
      damping: 36,
      mass: 0.9,
    })

    expect(shouldUseNowPlayingImage(null, false)).toBe(false)
    expect(shouldUseNowPlayingImage("cover.jpg", false)).toBe(true)
    expect(shouldUseNowPlayingImage("cover.jpg", true)).toBe(false)
    expect(shouldUseNowPlayingImageHover(false, false)).toBe(true)
    expect(shouldUseNowPlayingImageHover(true, false)).toBe(false)
    expect(shouldUseNowPlayingImageHover(false, true)).toBe(false)
    expect(isNowPlayingImageVisible(false, null, false)).toBe(true)
    expect(isNowPlayingImageVisible(false, "cover.jpg", false)).toBe(false)
    expect(isNowPlayingImageVisible(true, "cover.jpg", false)).toBe(true)
    expect(isNowPlayingImageVisible(false, "cover.jpg", true)).toBe(true)
    expect(getNowPlayingTrackTime(-1_000)).toBe("0:00")
    expect(getNowPlayingTrackTime(61_000)).toBe("1:01")
  })

  it("passes the exact media queries and profile translation namespace", () => {
    render(<NowPlayingCard data={makeData({ album_image_url: null })} />)

    expect(state.mediaCalls.length).toBeGreaterThanOrEqual(2)
    expect(state.mediaCalls.every((query) => query === "(prefers-reduced-motion: reduce)")).toBe(
      true
    )
    expect(state.translationNamespaces).toContainEqual(["profile"])
    expect(screen.getByRole("link")).toHaveAttribute(
      "aria-label",
      'profile:nowPlaying.openSpotifyWithTrack|{"track":"Track name"}'
    )
  })

  it("keeps progress clamping, percentage geometry and time formatting exact", () => {
    const { container, rerender } = render(
      <NowPlayingCard data={makeData({ progress_ms: 61_000, duration_ms: 125_000 })} />
    )
    const bar = screen.getByRole("progressbar")
    expect(bar).toHaveAttribute("aria-valuenow", "61000")
    expect(bar).toHaveAttribute("aria-valuemin", "0")
    expect(bar).toHaveAttribute("aria-valuemax", "125000")
    expect(bar).toHaveStyle({
      transform: "scaleX(0.488)",
      transition: "transform 0.2s ease-out",
    })
    expect(screen.getByText("1:01 / 2:05")).toBeInTheDocument()
    expect(bar).toHaveClass(
      "h-full",
      "bg-brand",
      "rounded-full",
      "origin-left",
      "will-change-transform"
    )
    expect(bar).toHaveAttribute("aria-label", "profile:nowPlaying.progress")
    expect(container.querySelector(".np-time")?.getAttribute("style")).toContain("width: 6.6ch")

    rerender(<NowPlayingCard data={makeData({ progress_ms: Number.POSITIVE_INFINITY })} />)
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0")
    rerender(<NowPlayingCard data={makeData({ progress_ms: -5_000 })} />)
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0")
  })

  it("handles zero and negative durations without invalid progress percentages", () => {
    const { rerender } = render(
      <NowPlayingCard data={makeData({ duration_ms: 0, progress_ms: 5_000 })} />
    )
    let bar = screen.getByRole("progressbar")
    expect(bar).toHaveAttribute("aria-valuemax", "0")
    expect(bar).toHaveAttribute("aria-valuenow", "5000")
    expect(bar).toHaveStyle({ transform: "scaleX(0)" })
    expect(screen.getByText("0:05 / 0:00")).toBeInTheDocument()

    rerender(<NowPlayingCard data={makeData({ duration_ms: -1, progress_ms: -5 })} />)
    bar = screen.getByRole("progressbar")
    expect(bar).toHaveAttribute("aria-valuemax", "-1")
    expect(bar).toHaveAttribute("aria-valuenow", "0")
    expect(bar).toHaveStyle({ transform: "scaleX(0)" })
  })

  it("exposes the link, card, overlay and image contracts", () => {
    const { container } = render(<NowPlayingCard data={makeData()} />)
    const link = screen.getByRole("link")
    expect(link).toHaveAttribute("href", "https://open.spotify.com/track/track-1")
    expect(link).toHaveAttribute("target", "_blank")
    expect(link).toHaveAttribute("rel", "noopener noreferrer")

    const card = container.querySelector(".nowplaying--spotify")!
    expect(card).toHaveClass(
      "w-full",
      "grid",
      "items-center",
      "gap-x-4",
      "gap-y-2",
      "px-2",
      "py-2",
      "rounded-md",
      "relative",
      "hover:bg-surface-hover"
    )
    expect(card.className).not.toMatch(/glass|gradient|bg-linear|shadow/u)
    expect(card).toHaveStyle({ gridTemplateColumns: "auto 1fr" })
    expect(card.querySelector(".absolute.inset-0")).toBeNull()
    const image = screen.getByRole("img")
    expect(image).toHaveAttribute("alt", "Album name")
    expect(image).toHaveAttribute("loading", "eager")
    expect(image).toHaveAttribute("decoding", "async")
    expect(image).toHaveAttribute("referrerpolicy", "no-referrer")
    expect(image).toHaveClass("w-full", "h-full", "object-cover")
    expect(screen.getByText("Artist one, Artist two")).toHaveClass("np-art", "text-sm", "truncate")
  })

  it("renders paused and fallback metadata with accessible labels", () => {
    const { rerender, container } = render(
      <NowPlayingCard data={makeData({ is_playing: false, track_name: null, track_url: null })} />
    )
    expect(screen.getByRole("link")).toHaveAttribute("aria-label", "profile:nowPlaying.openSpotify")
    expect(screen.getByRole("link")).toHaveAttribute("href", "https://open.spotify.com")
    expect(screen.getByText("—")).toHaveClass("np-title", "font-medium", "leading-tight")
    const paused = screen.getByText("profile:nowPlaying.paused")
    expect(paused).toHaveClass(
      "inline-flex",
      "self-start",
      "px-2",
      "py-0.5",
      "text-label-xs",
      "rounded-full",
      "border",
      "border-border-subtle"
    )
    expect(paused).toHaveAttribute("aria-hidden", "true")

    rerender(
      <NowPlayingCard
        data={makeData({ album_image_url: null, track_name: null, album_name: null, artists: [] })}
      />
    )
    expect(screen.getByText("♪")).toHaveClass("text-text-tertiary", "text-xs")
    expect(container.querySelector(".relative.w-14.h-14")).toHaveClass(
      "rounded-md",
      "overflow-hidden",
      "border-border-subtle"
    )
    expect(screen.queryByRole("img")).toBeNull()
  })

  it("keeps the independent reduced-motion guards exact for card and image", () => {
    state.mediaValues = [true, false]
    const first = render(<NowPlayingCard data={makeData()} />)
    const firstCard = first.container.querySelector(".nowplaying--spotify")!
    const firstImage = screen.getByRole("img")
    expect(firstCard).toHaveAttribute("data-motion-while-hover", "{}")
    expect(firstCard).not.toHaveAttribute("tabindex")
    expect(firstImage).not.toHaveStyle({ transform: "scale(1.012)" })
    fireEvent.mouseEnter(firstImage)
    fireEvent.mouseLeave(firstImage)
    expect(firstImage).not.toHaveStyle({ transform: "scale(1.02)" })
    first.unmount()

    state.mediaValues = [false, true]
    state.mediaCallIndex = 0
    const second = render(<NowPlayingCard data={makeData()} />)
    const secondCard = second.container.querySelector(".nowplaying--spotify")!
    const secondImage = screen.getByRole("img")
    expect(secondCard).toHaveAttribute("data-motion-while-hover", "{}")
    expect(secondCard).not.toHaveAttribute("tabindex")
    expect(secondImage).not.toHaveStyle({ transform: "scale(1.012)" })
    second.unmount()

    state.mediaValues = [false, false]
    state.mediaCallIndex = 0
    render(<NowPlayingCard data={makeData()} />)
    const normalCard = document.querySelector(".nowplaying--spotify")!
    const normalImage = screen.getByRole("img")
    expect(normalCard).toHaveAttribute("data-motion-while-hover", '{"y":-1,"scale":1.002}')
    // No press gesture: framer would make the card a second tab stop inside the link.
    expect(normalCard).toHaveAttribute("data-motion-while-tap", "undefined")
    expect(normalImage).toHaveStyle({ transform: "scale(1.012)" })
  })

  it("updates image state and progress atomically when tracks or playback change", () => {
    const { rerender } = render(
      <NowPlayingCard data={makeData({ is_playing: false, progress_ms: 10_000 })} />
    )
    const image = screen.getByRole("img")
    fireEvent.load(image)
    expect(screen.getByRole("img")).toHaveClass("opacity-100")

    rerender(<NowPlayingCard data={makeData({ is_playing: false, progress_ms: 20_000 })} />)
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "20000")
    expect(screen.getByRole("img")).toHaveClass("opacity-100")

    rerender(
      <NowPlayingCard
        data={makeData({ track_id: "track-2", is_playing: true, progress_ms: 30_000 })}
      />
    )
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "30000")
    expect(screen.getByRole("img")).toHaveClass("opacity-0")

    rerender(
      <NowPlayingCard
        data={makeData({ track_id: "track-2", is_playing: false, progress_ms: 40_000 })}
      />
    )
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40000")
  })

  it("isolates aria-live track announcements from the progress and timestamp subtree", () => {
    const { container, rerender } = render(
      <NowPlayingCard data={makeData({ track_name: "Song A", artists: ["Band A"] })} />
    )

    const progressbar = screen.getByRole("progressbar")
    expect(progressbar.closest("[aria-live]")).toBeNull()
    const liveRegions = container.querySelectorAll('[aria-live="polite"]')
    expect(liveRegions).toHaveLength(1)
    expect(liveRegions[0]).toHaveClass("sr-only")
    expect(liveRegions[0]).toHaveTextContent("Song A — Band A")

    rerender(<NowPlayingCard data={makeData({ track_name: "Song B", artists: [] })} />)
    expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent("Song B")

    rerender(<NowPlayingCard data={makeData({ track_name: "", artists: [] })} />)
    expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent("")
  })

  it("handles image load/error and cleans the production-style RAF loop contract", () => {
    const callbacks: FrameRequestCallback[] = []
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      callbacks.push(callback)
      return callbacks.length
    })
    const cancelFrame = vi.fn()
    vi.stubGlobal("requestAnimationFrame", requestFrame)
    vi.stubGlobal("cancelAnimationFrame", cancelFrame)

    const { rerender, unmount } = render(<NowPlayingCard data={makeData({ is_playing: false })} />)
    const image = screen.getByRole("img")
    fireEvent.error(image)
    expect(screen.getByText("♪")).toBeInTheDocument()
    expect(screen.queryByRole("img")).toBeNull()
    fireEvent.load(screen.queryByRole("img") ?? image)

    rerender(<NowPlayingCard data={makeData({ is_playing: false, album_image_url: null })} />)
    expect(requestFrame).not.toHaveBeenCalled()
    expect(cancelFrame).not.toHaveBeenCalled()
    unmount()
    vi.unstubAllGlobals()
  })

  it("observes the complete-image preload and bounded progress transition", () => {
    vi.stubGlobal(
      "Image",
      class {
        complete = true
        src = ""
      }
    )
    render(<NowPlayingCard data={makeData({ is_playing: false })} />)
    expect(screen.getByRole("img")).toHaveClass("opacity-100")
    expect(screen.getByRole("progressbar")).toHaveStyle({ transition: "transform 0.2s ease-out" })
    vi.unstubAllGlobals()
  })

  it("does not throw when image events arrive after the component is unmounted", () => {
    const { unmount } = render(<NowPlayingCard data={makeData()} />)
    const image = screen.getByRole("img")
    unmount()
    expect(() => {
      act(() => {
        fireEvent.load(image)
        fireEvent.error(image)
      })
    }).not.toThrow()
  })
})
