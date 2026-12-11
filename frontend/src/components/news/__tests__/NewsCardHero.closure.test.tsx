import type { ImgHTMLAttributes } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { act } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { mockClearNewsHeroId, mockFormatRelativeTime, mockGetNewsHeroId, mockLanguage } = vi.hoisted(
  () => ({
    mockClearNewsHeroId: vi.fn(),
    mockFormatRelativeTime: vi.fn(() => "relative"),
    mockGetNewsHeroId: vi.fn(() => null as string | null),
    mockLanguage: { value: "en" },
  })
)

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: mockLanguage.value, changeLanguage: () => Promise.resolve() },
  }),
}))
vi.mock("@/utils/date", () => ({
  formatRelativeTime: mockFormatRelativeTime,
}))
vi.mock("@/utils/campusTimezone", () => ({
  formatCampusDateTime: () => "date",
}))
vi.mock("@/utils/newsTransition", () => ({
  clearNewsHeroId: mockClearNewsHeroId,
  getNewsHeroId: mockGetNewsHeroId,
}))
vi.mock("@/components/media/SmartImage", () => ({
  default: ({
    srcRaw,
    alt,
    ...rest
  }: { srcRaw?: string } & ImgHTMLAttributes<HTMLImageElement>) => (
    <img src={srcRaw ?? ""} alt={alt ?? ""} {...rest} />
  ),
}))
vi.mock("@/hooks/useOnlineStatus", () => ({ useOnlineStatus: () => true }))

import NewsCardHero from "@/components/news/NewsCardHero"

const props = {
  id: "hero-1",
  image_url: "https://example.test/hero.png",
  title: "Hero",
  created_at: "2026-01-15T10:00:00.000Z",
}

beforeEach(() => {
  mockClearNewsHeroId.mockReset()
  mockGetNewsHeroId.mockReset()
  mockGetNewsHeroId.mockReturnValue(null)
  mockFormatRelativeTime.mockReset()
  mockFormatRelativeTime.mockReturnValue("relative")
  mockLanguage.value = "en"
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("NewsCardHero closure", () => {
  it("keeps the photo static: no scroll observer and no transform", () => {
    const observer = vi.fn()
    vi.stubGlobal("IntersectionObserver", observer)
    render(<NewsCardHero {...props} />)

    expect(observer).not.toHaveBeenCalled()
    fireEvent.scroll(window)
    expect(screen.getByRole("img").style.transform).toBe("")
  })

  it("pulses the shimmer only until the image loads or fails", () => {
    mockLanguage.value = "ru"
    render(<NewsCardHero {...props} />)
    const image = screen.getByRole("img")
    const shimmer = screen.getByTestId("card-hero-shimmer")
    expect(shimmer).toHaveClass("animate-pulse", "opacity-100")
    expect(mockFormatRelativeTime).toHaveBeenCalledWith(props.created_at, "ru-RU")

    // Tailwind's pulse sets only the 50% keyframe, so a pulse kept after load
    // would animate the transparent shimmer back up to half opacity.
    fireEvent.load(image)
    expect(shimmer).toHaveClass("opacity-0", "pointer-events-none")
    expect(shimmer).not.toHaveClass("animate-pulse")
    fireEvent.error(image)
    expect(shimmer).toHaveClass("opacity-0")
    expect(shimmer).not.toHaveClass("animate-pulse")
  })

  it("applies and then cleans a matching back-navigation transition name", () => {
    vi.useFakeTimers()
    mockGetNewsHeroId.mockReturnValue(props.id)
    const { container } = render(<NewsCardHero {...props} />)
    const root = container.firstElementChild as HTMLElement

    expect(root.style.viewTransitionName).toBe("news-hero")
    expect(mockClearNewsHeroId).toHaveBeenCalledOnce()
    act(() => {
      vi.runAllTimers()
    })
    expect(root.style.viewTransitionName).toBe("")
    vi.useRealTimers()
  })
})
