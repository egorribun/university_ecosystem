import { act, render, screen } from "@testing-library/react"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const mediaState = vi.hoisted(() => ({ reduced: false }))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock("@/hooks/useMediaQuery", () => ({
  default: () => mediaState.reduced,
}))

type NowPlayingCardComponent = typeof import("@/components/profile/NowPlayingCard").NowPlayingCard

let NowPlayingCard: NowPlayingCardComponent

function makeData(
  overrides: Partial<import("@/types/spotify").NowPlaying> = {}
): import("@/types/spotify").NowPlaying {
  return {
    is_playing: true,
    progress_ms: 1_000,
    duration_ms: 180_000,
    track_id: "track-1",
    track_name: "Production track",
    album_name: "Production album",
    album_image_url: null,
    artists: ["Artist"],
    track_url: null,
    ...overrides,
  } as import("@/types/spotify").NowPlaying
}

beforeAll(async () => {
  vi.stubEnv("MODE", "production")
  vi.resetModules()
  ;({ NowPlayingCard } = await import("@/components/profile/NowPlayingCard"))
})

beforeEach(() => {
  mediaState.reduced = false
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

afterAll(() => {
  vi.unstubAllEnvs()
})

describe("NowPlayingCard — production animation and defensive paths", () => {
  it("advances progress on a 1s interval without 60fps RAF or live-region timestamp spam", () => {
    vi.useFakeTimers()
    const requestFrame = vi.fn(() => 1)
    vi.stubGlobal("requestAnimationFrame", requestFrame)

    try {
      const now = vi.spyOn(Date, "now")
      now.mockReturnValue(1_000)
      const { rerender, unmount } = render(<NowPlayingCard data={makeData()} />)

      expect(requestFrame).not.toHaveBeenCalled()
      const progressbar = screen.getByRole("progressbar")
      expect(progressbar.closest("[aria-live]")).toBeNull()

      now.mockReturnValue(2_000)
      act(() => {
        vi.advanceTimersByTime(1_000)
      })
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "2000")

      const clearIntervalSpy = vi.spyOn(window, "clearInterval")
      rerender(<NowPlayingCard data={makeData({ is_playing: false, progress_ms: 2_000 })} />)
      expect(clearIntervalSpy).toHaveBeenCalled()
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("covers production motion-disabled modes without starting an interval", () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval")

    mediaState.reduced = true
    const { rerender } = render(<NowPlayingCard data={makeData()} />)
    expect(setIntervalSpy).not.toHaveBeenCalled()

    mediaState.reduced = false
    rerender(<NowPlayingCard data={makeData({ duration_ms: 0 })} />)
    expect(setIntervalSpy).not.toHaveBeenCalled()

    rerender(<NowPlayingCard data={makeData({ is_playing: false })} />)
    expect(setIntervalSpy).not.toHaveBeenCalled()
  })

  it("clears an active interval when reduced motion disables playback animation", () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval")
    const clearIntervalSpy = vi.spyOn(window, "clearInterval")

    const { rerender } = render(<NowPlayingCard data={makeData()} />)
    expect(setIntervalSpy).toHaveBeenCalledOnce()

    mediaState.reduced = true
    rerender(<NowPlayingCard data={makeData()} />)

    expect(clearIntervalSpy).toHaveBeenCalled()
  })

  it("handles a playing track changing to a nullable track id while paused", () => {
    const { rerender } = render(
      <NowPlayingCard data={makeData({ is_playing: false, progress_ms: 1_000 })} />
    )

    rerender(
      <NowPlayingCard data={makeData({ is_playing: false, progress_ms: 1_000, track_id: null })} />
    )

    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1000")
  })

  it("keeps the track link without timing when the duration is omitted", () => {
    render(
      <NowPlayingCard
        data={makeData({ duration_ms: undefined, track_id: null, progress_ms: null })}
      />
    )

    expect(screen.getByRole("link")).toBeInTheDocument()
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
  })
})
