import type { ImgHTMLAttributes } from "react"
import { render, screen, within } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  formatRelativeTime: vi.fn((_value: string, _locale?: string) => "5 months ago"),
  formatCampusDateTime: vi.fn((_value: string) => "15 January 2026"),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { title?: string }) =>
      options?.title ? `Hero image for ${options.title}` : key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

vi.mock("@/utils/date", () => ({
  formatRelativeTime: (...args: [string, string?]) => mocks.formatRelativeTime(...args),
}))

vi.mock("@/utils/campusTimezone", () => ({
  formatCampusDateTime: (...args: [string]) => mocks.formatCampusDateTime(...args),
}))

vi.mock("@/utils/newsTransition", () => ({
  getNewsHeroId: () => null,
  clearNewsHeroId: vi.fn(),
}))

vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => true,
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

import NewsCardHero from "@/components/news/NewsCardHero"

const CREATED = "2026-01-15T10:00:00.000Z"

describe("NewsCardHero relative time guards", () => {
  beforeEach(() => {
    mocks.formatRelativeTime.mockClear()
    mocks.formatCampusDateTime.mockClear()
  })

  it("skips relative-time formatting during SSR and when created_at is empty", () => {
    const html = renderToString(
      <NewsCardHero image_url="https://example.test/a.png" title="Story" created_at={CREATED} />
    )
    expect(html).toContain(">15 January 2026</time>")
    expect(html).not.toContain(">5 months ago</time>")
    expect(mocks.formatRelativeTime).not.toHaveBeenCalled()

    render(<NewsCardHero image_url="https://example.test/a.png" title="Story" created_at="" />)
    expect(screen.queryByText("15 January 2026")).not.toBeInTheDocument()
    expect(screen.queryByText("5 months ago")).not.toBeInTheDocument()
    expect(mocks.formatRelativeTime).not.toHaveBeenCalled()
  })
})

describe("NewsCardHero server markup", () => {
  const serverShimmer = (imageUrl: string) => {
    const host = document.createElement("div")
    host.innerHTML = renderToString(<NewsCardHero image_url={imageUrl} created_at={CREATED} />)
    return within(host).getByTestId("card-hero-shimmer")
  }

  it("pulses before hydration only when there is an image to wait for", () => {
    expect(serverShimmer("https://example.test/a.png")).toHaveClass("animate-pulse")

    const withoutImage = serverShimmer("")
    expect(withoutImage).not.toHaveClass("animate-pulse")
    expect(withoutImage).toHaveClass("opacity-0")
  })
})
