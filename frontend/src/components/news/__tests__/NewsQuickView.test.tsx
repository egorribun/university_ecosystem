import { expectInlineStyle } from "@/tests/helpers/expectInlineStyle"
import { render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
const translation = vi.hoisted(() => ({
  useTranslation: vi.fn(() => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  })),
}))

vi.mock("react-i18next", () => ({
  useTranslation: translation.useTranslation,
}))
const { reducedMotion } = vi.hoisted(() => ({ reducedMotion: vi.fn((_query: string) => false) }))
vi.mock("@/hooks/useMediaQuery", () => ({ default: (query: string) => reducedMotion(query) }))

import {
  getNewsQuickViewMotion,
  getNewsQuickViewPlacement,
  NewsQuickView,
} from "@/components/news/NewsQuickView"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { NewsCategoryBadge } from "@/components/news/NewsCategoryBadge"

const baseProps = {
  title: "Новая лаборатория открывается весной",
  preview: "Расширенный предпросмотр статьи с подробностями о событии.",
  created_at: "2026-01-15T10:00:00.000Z",
  likesCount: 42,
  commentsCount: 7,
}

describe("NewsQuickView", () => {
  beforeEach(() => {
    translation.useTranslation.mockClear()
  })

  it("keeps motion and placement contracts distinct for top, bottom, and reduced motion", () => {
    expect(getNewsQuickViewPlacement("top")).toBe("bottom-full mb-2")
    expect(getNewsQuickViewPlacement("bottom")).toBe("top-full mt-2")
    expect(getNewsQuickViewMotion("top", false)).toEqual({
      initial: { opacity: 0, y: 8, scale: 0.96 },
      animate: { opacity: 1, y: 0, scale: 1 },
      exit: { opacity: 0, y: 4, scale: 0.98 },
      transition: { duration: 0.18, ease: [0.16, 1, 0.3, 1] },
    })
    expect(getNewsQuickViewMotion("bottom", false).initial).toEqual({
      opacity: 0,
      y: -8,
      scale: 0.96,
    })
    expect(getNewsQuickViewMotion("bottom", false).exit).toEqual({
      opacity: 0,
      y: -4,
      scale: 0.98,
    })
    expect(getNewsQuickViewMotion("top", true)).toEqual({
      initial: false,
      animate: { opacity: 1, y: 0, scale: 1 },
      exit: { opacity: 0 },
      transition: { duration: 0 },
    })
  })

  afterEach(() => {
    reducedMotion.mockReturnValue(false)
  })

  it("renders the popover with title, preview, counts and read-more key when visible", () => {
    render(<NewsQuickView visible {...baseProps} category="science" />)
    expect(translation.useTranslation).toHaveBeenCalledWith(["news"])

    // The popover carries aria-hidden="true" (decorative), so query the hidden tree.
    expect(screen.getByRole("tooltip", { hidden: true })).toBeInTheDocument()
    expect(screen.getByText(baseProps.title)).toBeInTheDocument()
    expect(screen.getByText(baseProps.preview)).toBeInTheDocument()
    expect(screen.getByText("42")).toBeInTheDocument()
    expect(screen.getByText("7")).toBeInTheDocument()
    expect(screen.getByText("news:quickView.readMore")).toBeInTheDocument()
  })

  it("renders the category badge label when a category is provided", () => {
    render(<NewsQuickView visible {...baseProps} category="science" />)
    // NewsCategoryBadge renders the labelKey through the mocked t() passthrough.
    expect(screen.getByText("news:categories.science")).toBeInTheDocument()
  })

  it("omits the category badge when no category is given", () => {
    render(<NewsQuickView visible {...baseProps} />)
    expect(screen.queryByText("news:categories.science")).not.toBeInTheDocument()
    // Title + counts still render so the popover body is intact.
    expect(screen.getByText(baseProps.title)).toBeInTheDocument()
  })

  it("renders the formatted date when created_at is set", () => {
    render(<NewsQuickView visible {...baseProps} />)
    const tooltip = screen.getByRole("tooltip", { hidden: true })
    // Without a campus zone the browser zone still yields a non-empty date.
    expect(tooltip.textContent).not.toBe("")
    expect(tooltip.textContent ?? "").toContain(baseProps.preview)
    // The calendar icon is rendered only alongside a non-empty date label;
    // the two footer icons are always present.
    expect(tooltip.querySelectorAll("svg")).toHaveLength(3)
  })

  it.each([
    ["ru", "15 января 2026", "13:00"],
    ["en", "January 15, 2026", "01:00 PM"],
  ])(
    "formats the campus date (Moscow campus) in the %s interface language",
    (language, day, time) => {
      translation.useTranslation.mockReturnValueOnce({
        t: (key: string) => key,
        i18n: { language, changeLanguage: () => Promise.resolve() },
      })
      render(
        <CampusTimezoneProvider timeZone="Europe/Moscow">
          <NewsQuickView visible {...baseProps} />
        </CampusTimezoneProvider>
      )
      const text = screen.getByRole("tooltip", { hidden: true }).textContent ?? ""
      expect(text).toContain(day)
      expect(text).toContain(time)
    }
  )

  it("renders nothing when created_at is empty (no date label branch)", () => {
    render(<NewsQuickView visible {...baseProps} created_at="" />)
    const tooltip = screen.getByRole("tooltip", { hidden: true })
    expect(screen.getByText(baseProps.title)).toBeInTheDocument()
    expect(tooltip.querySelectorAll("svg")).toHaveLength(2)
  })

  it("applies the bottom position classes when position='bottom'", () => {
    render(<NewsQuickView visible {...baseProps} position="bottom" />)
    const tooltip = screen.getByRole("tooltip", { hidden: true })
    expect(tooltip.className).toContain("top-full")
    expect(tooltip.className).not.toContain("bottom-full")
  })

  it("applies the top position classes by default", () => {
    render(<NewsQuickView visible {...baseProps} />)
    const tooltip = screen.getByRole("tooltip", { hidden: true })
    expect(tooltip.className).toContain("bottom-full")
  })

  it("renders nothing when visible is false", () => {
    render(<NewsQuickView visible={false} {...baseProps} category="science" />)
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument()
    expect(screen.queryByText(baseProps.title)).not.toBeInTheDocument()
  })

  it("uses reduced-motion transitions", () => {
    reducedMotion.mockReturnValue(true)
    render(<NewsQuickView visible {...baseProps} position="bottom" />)
    expect(screen.getByRole("tooltip", { hidden: true })).toBeInTheDocument()
  })

  it("renders the medium category badge variant", () => {
    render(<NewsCategoryBadge category="science" size="md" />)

    expect(screen.getByText("news:categories.science")).toHaveClass("px-3")
  })

  it("uses the compact badge variant when size is omitted", () => {
    render(<NewsCategoryBadge category="science" />)

    const label = screen.getByText("news:categories.science")
    const badge = label.closest("span")
    expect(badge).toHaveClass("px-2.5", "text-[10px]")
    expectInlineStyle(badge, { "--_badge-accent": "var(--cat-purple-text)" })
    expectInlineStyle(badge?.querySelector('[aria-hidden="true"]'), {
      backgroundColor: "var(--cat-purple-text)",
    })
    expect(translation.useTranslation).toHaveBeenCalledWith(["news"])
  })

  it("reads the news namespace and the reduced-motion media query", () => {
    render(<NewsQuickView {...baseProps} visible />)

    expect(translation.useTranslation).toHaveBeenCalledWith(["news"])
    expect(reducedMotion).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)")
  })
})
