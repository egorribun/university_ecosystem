import { fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NowPlayingCard } from "@/components/profile/NowPlayingCard"
import { createI18nInstance } from "@/i18n/config"
import type { NowPlaying } from "@/types/spotify"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

function makeTrack(overrides: Partial<NowPlaying> = {}): NowPlaying {
  return {
    is_playing: false,
    progress_ms: 50_000,
    duration_ms: 100_000,
    track_id: "track-1",
    track_name: "Song A",
    album_name: "Campus Acoustics",
    album_image_url: "https://example.test/cover.jpg",
    artists: ["Band A"],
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

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("NowPlayingCard metadata and artwork", () => {
  it("updates progress clamping when track duration changes", () => {
    const { rerenderWith } = renderCard(
      makeTrack({ is_playing: false, duration_ms: 100_000, progress_ms: 50_000 })
    )

    expect(screen.getByRole("progressbar", { name: "Track progress" })).toHaveAttribute(
      "aria-valuenow",
      "50000"
    )

    rerenderWith(makeTrack({ is_playing: false, duration_ms: 600_000, progress_ms: 200_000 }))

    expect(screen.getByRole("progressbar", { name: "Track progress" })).toHaveAttribute(
      "aria-valuenow",
      "200000"
    )
  })

  it("recovers album artwork when a failed image URL changes to a cached URL on the same track", () => {
    class CachedArtworkImage {
      complete = false
      private currentSrc = ""

      get src(): string {
        return this.currentSrc
      }

      set src(value: string) {
        this.currentSrc = value
        this.complete = value === "https://example.test/cached.jpg"
      }
    }

    vi.stubGlobal("Image", CachedArtworkImage)

    const { rerenderWith } = renderCard(
      makeTrack({
        track_id: "track-1",
        album_image_url: "https://example.test/broken.jpg",
      })
    )

    fireEvent.error(screen.getByRole("img", { name: "Campus Acoustics" }))
    expect(screen.queryByRole("img")).not.toBeInTheDocument()

    rerenderWith(
      makeTrack({
        track_id: "track-1",
        album_image_url: "https://example.test/cached.jpg",
      })
    )

    expect(screen.getByRole("img", { name: "Campus Acoustics" })).toHaveAttribute(
      "src",
      "https://example.test/cached.jpg"
    )
  })

  it("formats polite live-region track announcements accurately with multiple artists and with no artists", () => {
    const { container, rerenderWith } = renderCard(
      makeTrack({ track_name: "Song A", artists: ["Band A", "Band B"] })
    )

    const liveRegion = container.querySelector('[aria-live="polite"]')
    expect(liveRegion?.textContent).toBe("Song A — Band A, Band B")

    rerenderWith(makeTrack({ track_name: "Song B", artists: [] }))

    expect(liveRegion?.textContent).toBe("Song B")
  })
})
