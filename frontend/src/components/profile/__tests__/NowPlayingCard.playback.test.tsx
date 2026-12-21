import { act, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createI18nInstance } from "@/i18n/config"
import type { NowPlaying } from "@/types/spotify"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

type NowPlayingCardComponent = typeof import("@/components/profile/NowPlayingCard").NowPlayingCard

let NowPlayingCard: NowPlayingCardComponent

function makeTrack(overrides: Partial<NowPlaying> = {}): NowPlaying {
  return {
    is_playing: true,
    progress_ms: 10_000,
    duration_ms: 180_000,
    track_id: "track-1",
    track_name: "Campus Radio",
    album_name: "Evening Session",
    album_image_url: null,
    artists: ["The Quad"],
    track_url: "https://open.spotify.com/track/track-1",
    ...overrides,
  }
}

function renderCard(data: NowPlaying) {
  const localI18n = createI18nInstance("en")
  const view = render(
    <I18nextProvider i18n={localI18n}>
      <NowPlayingCard data={data} />
    </I18nextProvider>
  )
  return {
    ...view,
    rerenderWith(nextData: NowPlaying) {
      view.rerender(
        <I18nextProvider i18n={localI18n}>
          <NowPlayingCard data={nextData} />
        </I18nextProvider>
      )
    },
  }
}

beforeAll(async () => {
  vi.stubEnv("MODE", "production")
  vi.resetModules()
  ;({ NowPlayingCard } = await import("@/components/profile/NowPlayingCard"))
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

afterAll(() => {
  vi.unstubAllEnvs()
})

describe("NowPlayingCard playback progress", () => {
  it("advances playback progress from both initial and updated server timestamps", () => {
    const { rerenderWith } = renderCard(
      makeTrack({ is_playing: true, progress_ms: 10_000, duration_ms: 180_000 })
    )

    act(() => {
      vi.advanceTimersByTime(1_000)
    })
    expect(screen.getByRole("progressbar", { name: "Track progress" })).toHaveAttribute(
      "aria-valuenow",
      "11000"
    )

    rerenderWith(makeTrack({ is_playing: true, progress_ms: 30_000, duration_ms: 180_000 }))
    act(() => {
      vi.advanceTimersByTime(1_000)
    })
    expect(screen.getByRole("progressbar", { name: "Track progress" })).toHaveAttribute(
      "aria-valuenow",
      "31000"
    )
  })

  it("preserves locally ticked progress when duration metadata updates after a progress change", () => {
    const { rerenderWith } = renderCard(
      makeTrack({
        is_playing: true,
        progress_ms: 10_000,
        duration_ms: 180_000,
        track_id: "track-1",
      })
    )

    rerenderWith(
      makeTrack({
        is_playing: true,
        progress_ms: 20_000,
        duration_ms: 180_000,
        track_id: "track-1",
      })
    )

    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(screen.getByRole("progressbar", { name: "Track progress" })).toHaveAttribute(
      "aria-valuenow",
      "25000"
    )

    rerenderWith(
      makeTrack({
        is_playing: true,
        progress_ms: 20_000,
        duration_ms: 200_000,
        track_id: "track-1",
      })
    )

    const progressbar = screen.getByRole("progressbar", { name: "Track progress" })
    expect(progressbar).toHaveAttribute("aria-valuenow", "25000")
    expect(progressbar).toHaveAttribute("aria-valuemax", "200000")
  })

  it("snaps ticked progress back to the server position when playback pauses", () => {
    const { rerenderWith } = renderCard(
      makeTrack({
        is_playing: true,
        progress_ms: 10_000,
        duration_ms: 180_000,
        track_id: "track-1",
      })
    )

    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(screen.getByRole("progressbar", { name: "Track progress" })).toHaveAttribute(
      "aria-valuenow",
      "15000"
    )

    rerenderWith(
      makeTrack({
        is_playing: false,
        progress_ms: 10_000,
        duration_ms: 180_000,
        track_id: "track-1",
      })
    )

    expect(screen.getByRole("progressbar", { name: "Track progress" })).toHaveAttribute(
      "aria-valuenow",
      "10000"
    )
    expect(screen.getByText("Paused")).toBeInTheDocument()
  })
})
