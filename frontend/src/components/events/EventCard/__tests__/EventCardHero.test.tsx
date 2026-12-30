import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { afterEach, describe, it, expect, vi } from "vitest"

const transitions = vi.hoisted(() => ({
  getEventsHeroId: vi.fn(() => null as string | null),
  clearEventsHeroId: vi.fn(),
}))

const {
  useTranslationMock,
  translationMock,
  translationState,
  formatDateMock,
  formatRelativeTimeMock,
} = vi.hoisted(() => {
  const translationMock = vi.fn((key: string) => key)
  const translationState = { language: "en" }
  return {
    useTranslationMock: vi.fn(() => ({
      t: translationMock,
      i18n: { language: translationState.language, changeLanguage: () => Promise.resolve() },
    })),
    translationMock,
    translationState,
    formatDateMock: vi.fn((value: string) => `date:${value}`),
    formatRelativeTimeMock: vi.fn((value: string, locale: string) => `${locale}:${value}`),
  }
})

vi.mock("@/utils/eventsTransition", () => transitions)

vi.mock("react-i18next", () => ({
  useTranslation: useTranslationMock,
}))
vi.mock("@/hooks/useOnlineStatus", () => ({ useOnlineStatus: () => true }))
vi.mock("@/utils/date", () => ({
  formatDate: formatDateMock,
  formatRelativeTime: formatRelativeTimeMock,
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "Europe/Istanbul",
}))

import EventCardHero from "@/components/events/EventCard/EventCardHero"

const baseProps = {
  id: "evt-1",
  imageUrl: "https://picsum.photos/seed/ue-hero/800/450",
  title: "Annual Conference",
  startsAt: "2026-01-15T10:00:00.000Z",
}

describe("EventCardHero", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    transitions.getEventsHeroId.mockReset()
    transitions.getEventsHeroId.mockReturnValue(null)
    transitions.clearEventsHeroId.mockReset()
    translationState.language = "en"
  })

  it("renders the hero image with alt text and a date <time> element", () => {
    const { container } = render(<EventCardHero {...baseProps} />)
    expect(screen.getByAltText("events:alt.image")).toBeInTheDocument()
    const time = container.querySelector("time")
    expect(time).not.toBeNull()
    // FIXED ISO start → deterministic dateTime attribute
    expect(time?.getAttribute("dateTime")).toBe("2026-01-15T10:00:00.000Z")
    expect(time).toHaveAttribute("title", "date:2026-01-15T10:00:00.000Z")
    expect(formatRelativeTimeMock).toHaveBeenCalledWith(baseProps.startsAt, "en-US")
    fireEvent.load(screen.getByAltText("events:alt.image"))
  })

  it("defaults an omitted time status to the neutral state", () => {
    render(<EventCardHero {...baseProps} timeStatus={undefined} />)

    expect(screen.queryByText("events:card.statuses.live")).not.toBeInTheDocument()
    expect(screen.queryByText("events:card.statuses.soon")).not.toBeInTheDocument()
  })

  it("shows the LIVE badge for timeStatus='live'", () => {
    render(<EventCardHero {...baseProps} timeStatus="live" />)
    expect(screen.getByText("events:card.statuses.live")).toBeInTheDocument()
    expect(screen.queryByText("events:card.statuses.soon")).not.toBeInTheDocument()
    expect(translationMock).toHaveBeenCalledWith("events:card.statuses.live")
  })

  it.each(["live", "soon"] as const)(
    "keeps the %s status in the bottom badge row, clear of the admin actions corner",
    (timeStatus) => {
      const { container } = render(<EventCardHero {...baseProps} timeStatus={timeStatus} />)
      const status = screen.getByText(`events:card.statuses.${timeStatus}`)
      const badgeRow = container.querySelector("time")!.parentElement!

      expect(badgeRow).toContainElement(status)
      expect(badgeRow).toHaveClass("bottom-3", "left-3", "right-3")
      expect(container.querySelector(".top-3")).toBeNull()
      // The full-width row must not swallow clicks meant for the card's
      // stretched title link; only the badge pills take the pointer.
      expect(badgeRow).toHaveClass("pointer-events-none", "*:pointer-events-auto")
    }
  )

  it("shows the SOON badge for timeStatus='soon'", () => {
    render(<EventCardHero {...baseProps} timeStatus="soon" />)
    expect(screen.getByText("events:card.statuses.soon")).toBeInTheDocument()
    expect(screen.queryByText("events:card.statuses.live")).not.toBeInTheDocument()
    expect(translationMock).toHaveBeenCalledWith("events:card.statuses.soon")
  })

  it("shows no status badge for the default timeStatus='none'", () => {
    render(<EventCardHero {...baseProps} timeStatus="none" />)
    expect(screen.queryByText("events:card.statuses.live")).not.toBeInTheDocument()
    expect(screen.queryByText("events:card.statuses.soon")).not.toBeInTheDocument()
    expect(useTranslationMock).toHaveBeenCalledWith(["events", "common"])
  })

  it("renders the priority eager/high-fetchpriority image", () => {
    render(<EventCardHero {...baseProps} priority />)
    const img = screen.getByAltText("events:alt.image")
    expect(img).toHaveAttribute("loading", "eager")
    expect(img).toHaveAttribute("fetchpriority", "high")
  })

  it("requests the priority image only after the commit, so no request is in flight when React assigns its src", () => {
    const srcWrites: Array<string | null> = []
    const setAttribute = Element.prototype.setAttribute
    const srcDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!
    vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (
      this: Element,
      name: string,
      value: string
    ) {
      if (this instanceof HTMLImageElement && name === "src") {
        srcWrites.push(this.getAttribute("loading"))
      }
      return setAttribute.call(this, name, value)
    })
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      ...srcDescriptor,
      set(this: HTMLImageElement, value: string) {
        srcWrites.push(this.getAttribute("loading"))
        srcDescriptor.set!.call(this, value)
      },
    })
    try {
      render(<EventCardHero {...baseProps} priority />)
    } finally {
      Object.defineProperty(HTMLImageElement.prototype, "src", srcDescriptor)
    }

    // An eager <img> is fetched the moment it has a src. React assigns the src
    // while rendering and again at the commit; a cancelled first request
    // (net::ERR_ABORTED) comes from an eager image caught between the two.
    expect(srcWrites.length).toBeGreaterThan(0)
    expect(srcWrites).not.toContain("eager")
    const img = screen.getByAltText("events:alt.image")
    expect(img).toHaveAttribute("loading", "eager")
    expect(img).toHaveAttribute("fetchpriority", "high")
  })

  it("keeps a card that is not the first lazy", () => {
    render(<EventCardHero {...baseProps} />)
    const img = screen.getByAltText("events:alt.image")
    expect(img).toHaveAttribute("loading", "lazy")
    expect(img).not.toHaveAttribute("fetchpriority")
  })

  it("follows the priority when the list order changes", () => {
    const { rerender } = render(<EventCardHero {...baseProps} priority />)
    const img = screen.getByAltText("events:alt.image")
    expect(img).toHaveAttribute("loading", "eager")

    rerender(<EventCardHero {...baseProps} priority={false} />)
    expect(img).toHaveAttribute("loading", "lazy")
    expect(img).not.toHaveAttribute("fetchpriority")

    rerender(<EventCardHero {...baseProps} priority />)
    expect(img).toHaveAttribute("loading", "eager")
    expect(img).toHaveAttribute("fetchpriority", "high")
  })

  it("renders the placeholder calendar icon when no imageUrl is provided", () => {
    const { container } = render(<EventCardHero {...baseProps} imageUrl={undefined} />)
    // No image → fallback branch (no <img>), but date badge still present
    expect(screen.queryByAltText("events:alt.image")).not.toBeInTheDocument()
    expect(container.querySelector("svg")).not.toBeNull()
    expect(container.querySelector("time")).not.toBeNull()
    expect(screen.getByTestId("card-hero-shimmer")).toHaveClass("opacity-0", "pointer-events-none")
    expect(screen.getByTestId("card-hero-shimmer")).not.toHaveClass("animate-pulse")
  })

  it("omits the date badge when startsAt is empty", () => {
    const { container } = render(<EventCardHero {...baseProps} startsAt="" />)
    expect(container.querySelector("time")).toBeNull()
  })

  it("omits the date badge when startsAt is invalid", () => {
    const { container } = render(<EventCardHero {...baseProps} startsAt="not-a-date" />)
    expect(container.querySelector("time")).toBeNull()
  })

  it("skips view-transition lookup when no event id is available", () => {
    render(<EventCardHero {...baseProps} id={undefined} />)

    expect(transitions.getEventsHeroId).not.toHaveBeenCalled()
  })

  it("renders the transitioning view-transition variant without crashing", () => {
    render(<EventCardHero {...baseProps} transitioning />)
    expect(screen.getByAltText("events:alt.image")).toBeInTheDocument()
  })

  it("shows the cached offline badge when offline", async () => {
    vi.resetModules()
    vi.doMock("@/hooks/useOnlineStatus", () => ({ useOnlineStatus: () => false }))
    vi.doMock("react-i18next", () => ({
      useTranslation: () => ({
        t: (key: string) => key,
        i18n: { language: "ru", changeLanguage: () => Promise.resolve() },
      }),
    }))
    const { default: OfflineHero } = await import("@/components/events/EventCard/EventCardHero")
    render(<OfflineHero {...baseProps} />)
    expect(screen.getByText("common:statuses.cached")).toBeInTheDocument()
    vi.doUnmock("@/hooks/useOnlineStatus")
    vi.doUnmock("react-i18next")
  })

  it("applies and cleans up the back-navigation view transition name", () => {
    vi.useFakeTimers()
    transitions.getEventsHeroId.mockReturnValue("evt-1")
    const { container, unmount } = render(<EventCardHero {...baseProps} />)
    const hero = container.firstElementChild as HTMLElement

    expect(hero.style.viewTransitionName).toBe("events-hero")
    expect(transitions.clearEventsHeroId).toHaveBeenCalledOnce()

    act(() => {
      vi.runAllTimers()
    })
    expect(hero.style.viewTransitionName).toBe("")
    unmount()
    expect(hero.style.viewTransitionName).toBe("")
  })

  it("cleans the view-transition name when unmounted before the deferred cleanup", () => {
    vi.useFakeTimers()
    transitions.getEventsHeroId.mockReturnValue("evt-1")
    const { container, unmount } = render(<EventCardHero {...baseProps} />)
    const hero = container.firstElementChild as HTMLElement

    expect(hero.style.viewTransitionName).toBe("events-hero")
    unmount()
    expect(hero.style.viewTransitionName).toBe("")
    // The deferred cleanup timer is cancelled with the component, not left pending.
    expect(vi.getTimerCount()).toBe(0)
    vi.runOnlyPendingTimers()
  })

  it("keeps the photo static: no scroll observer, transform or zoom", () => {
    const observer = vi.fn()
    vi.stubGlobal("IntersectionObserver", observer)

    const { rerender } = render(<EventCardHero {...baseProps} />)
    rerender(<EventCardHero {...baseProps} imageUrl="https://example.test/next.jpg" />)
    fireEvent.scroll(window)

    const img = screen.getByAltText("events:alt.image")
    expect(observer).not.toHaveBeenCalled()
    expect(img).not.toHaveAttribute("data-parallax-img")
    expect(img.style.transform).toBe("")
    expect(img).toHaveClass("absolute", "inset-0", "h-full", "w-full", "object-cover")
    expect(img.className).not.toMatch(/scale|transform|transition/u)
  })

  it("uses an empty image alt when the event has no title", () => {
    const { container } = render(<EventCardHero {...baseProps} title={undefined} />)
    expect(container.querySelector('img[alt=""]')).toBeInTheDocument()
  })

  it("stops the shimmer pulse after either a successful or failed image load", () => {
    const { container } = render(<EventCardHero {...baseProps} />)
    const image = screen.getByAltText("events:alt.image")
    const shimmer = within(container).getByTestId("card-hero-shimmer")

    expect(shimmer).toHaveClass("animate-pulse", "opacity-100")
    fireEvent.load(image)
    // Tailwind's pulse sets only the 50% keyframe, so a pulse kept after load
    // would animate the transparent shimmer back up to half opacity.
    expect(shimmer).toHaveClass("opacity-0", "pointer-events-none")
    expect(shimmer).not.toHaveClass("animate-pulse")

    const { container: secondContainer } = render(<EventCardHero {...baseProps} />)
    fireEvent.error(screen.getAllByAltText("events:alt.image")[1]!)
    const secondShimmer = within(secondContainer).getByTestId("card-hero-shimmer")
    expect(secondShimmer).toHaveClass("opacity-0")
    expect(secondShimmer).not.toHaveClass("animate-pulse")
  })

  it("rebinds the back-navigation transition when the event id changes", () => {
    vi.useFakeTimers()
    transitions.getEventsHeroId.mockReturnValue("evt-2")
    const { rerender, container } = render(<EventCardHero {...baseProps} id="evt-1" />)

    expect(transitions.getEventsHeroId).toHaveBeenCalled()
    expect((container.firstElementChild as HTMLElement).style.viewTransitionName).toBe("")

    rerender(<EventCardHero {...baseProps} id="evt-2" />)
    expect((container.firstElementChild as HTMLElement).style.viewTransitionName).toBe(
      "events-hero"
    )
    expect(transitions.clearEventsHeroId).toHaveBeenCalledOnce()
    vi.runOnlyPendingTimers()
  })

  it("passes the complete date formatting options to the formatter", () => {
    render(<EventCardHero {...baseProps} />)

    expect(formatDateMock).toHaveBeenCalledWith(
      baseProps.startsAt,
      expect.objectContaining({
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZone: "Europe/Istanbul",
      }),
      "en-US"
    )
    expect(formatDateMock).not.toHaveBeenCalledWith(
      baseProps.startsAt,
      expect.objectContaining({ hour12: expect.any(Boolean) }),
      "en-US"
    )
  })

  it("recomputes readiness when the image source changes", () => {
    const { container, rerender } = render(<EventCardHero {...baseProps} />)
    const image = screen.getByAltText("events:alt.image")
    fireEvent.load(image)
    const shimmer = within(container).getByTestId("card-hero-shimmer")
    expect(shimmer).toHaveClass("opacity-0")

    rerender(<EventCardHero {...baseProps} imageUrl="https://example.test/next.jpg" />)
    expect(shimmer).toHaveClass("animate-pulse", "opacity-100")
  })

  it("exposes the transition name on the transitioning hero container", () => {
    const { container } = render(<EventCardHero {...baseProps} transitioning />)

    expect((container.firstElementChild as HTMLElement).style.viewTransitionName).toBe(
      "events-hero"
    )
  })

  it("formats the relative date with the active Russian locale", () => {
    translationState.language = "ru"
    render(<EventCardHero {...baseProps} />)

    expect(formatRelativeTimeMock).toHaveBeenCalledWith(baseProps.startsAt, "ru-RU")
  })

  it("does not claim a back transition for a different stored hero id", () => {
    transitions.getEventsHeroId.mockReturnValue("other-event")
    const { container } = render(<EventCardHero {...baseProps} />)

    expect(transitions.clearEventsHeroId).not.toHaveBeenCalled()
    expect((container.firstElementChild as HTMLElement).style.viewTransitionName).toBe("")
  })

  it("renders the deterministic campus date label instead of relative time during SSR", () => {
    formatRelativeTimeMock.mockClear()
    const html = renderToString(<EventCardHero {...baseProps} />)

    expect(formatRelativeTimeMock).not.toHaveBeenCalled()
    expect(html).toContain(`date:${baseProps.startsAt}`)
  })
})
