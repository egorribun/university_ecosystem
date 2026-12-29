import { createElement } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, it, expect, vi } from "vitest"

const mocks = vi.hoisted(() => {
  const translationCalls: Array<{ key: string; options?: Record<string, unknown> }> = []
  const useTranslation = vi.fn(() => ({
    t: (key: string, options?: Record<string, unknown>) => {
      translationCalls.push({ key, options })
      return key
    },
    i18n: { language: mocks.language, changeLanguage: () => Promise.resolve() },
  }))

  return {
    language: "en",
    timeZone: "Europe/Istanbul" as string | null,
    popupOnClose: undefined as (() => void) | undefined,
    popupProps: [] as Array<Record<string, unknown>>,
    linkProps: undefined as { to?: unknown; params?: unknown } | undefined,
    translationCalls,
    useTranslation,
    logError: vi.fn(),
  }
})

vi.mock("react-map-gl/maplibre", async () => {
  const { createElement } = await import("react")
  const base = (await import("@/tests/helpers/mapGlMock")).mapGlMock()
  const chromeReact = await import("react")
  return {
    ...base,
    Marker: chromeReact.forwardRef<
      { getElement: () => HTMLElement | null },
      { children?: import("react").ReactNode }
    >(function ChromeMarker({ children }, ref) {
      // Reproduces maplibre-gl's wrapper chrome (generic role/label/tabindex).
      const wrapper = chromeReact.useRef<HTMLDivElement>(null)
      chromeReact.useImperativeHandle(ref, () => ({ getElement: () => wrapper.current }))
      return chromeReact.createElement(
        "div",
        {
          ref: wrapper,
          role: "button",
          "aria-label": "Map marker",
          tabIndex: 0,
          "data-testid": "maplibre-marker-wrapper",
        },
        children
      )
    }),
    Popup: ({
      children,
      onClose,
      ...props
    }: { children?: unknown; onClose?: () => void } & Record<string, unknown>) => {
      mocks.popupOnClose = onClose
      mocks.popupProps.push(props)
      return createElement("div", null, children as never)
    },
  }
})
vi.mock("react-i18next", () => ({
  useTranslation: mocks.useTranslation,
}))
vi.mock("@/app/logger", () => ({ logError: mocks.logError }))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => mocks.timeZone,
}))
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    params,
    ...rest
  }: { children?: unknown; to?: unknown; params?: unknown } & Record<string, unknown>) => {
    mocks.linkProps = { to, params }
    return createElement(
      "a",
      { href: typeof to === "string" ? to : "#", ...rest },
      children as never
    )
  },
}))

import { EventMarker } from "@/components/map/EventMarker"
import type { MapEvent } from "@/hooks/useMapEvents"

const EVENT = {
  id: "e1",
  title: "Hackathon 2026",
  startsAt: "2026-06-15T18:00:00Z",
  location: "ГУК-305",
  geoCoords: [55.71, 37.81],
  participantCount: 12,
} as unknown as MapEvent

const baseProps = { event: EVENT }

const formatExpectedDate = (isoString: string, locale: string) =>
  new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "Europe/Istanbul",
  }).format(new Date(isoString))

// File-level so every describe starts from the same mock state: the integration
// tests read the first recorded translation call, which an earlier test's
// renders would otherwise supply when the tests run in a different order.
beforeEach(() => {
  mocks.language = "en"
  mocks.timeZone = "Europe/Istanbul"
  mocks.popupOnClose = undefined
  mocks.popupProps.length = 0
  mocks.linkProps = undefined
  mocks.translationCalls.length = 0
  mocks.useTranslation.mockClear()
  mocks.logError.mockReset()
})

describe("EventMarker", () => {
  it("opens its popup clear of the hovered pin, following the marker offset", () => {
    const { rerender } = render(<EventMarker {...baseProps} isPopupOpen />)
    // A 45px pin scaled 1.15 reaches 52px, plus a 2px gap.
    expect(mocks.popupProps.at(-1)).toMatchObject({ anchor: "bottom", offset: [0, -54] })

    rerender(<EventMarker {...baseProps} isPopupOpen offset={[-68, 0]} />)
    expect(mocks.popupProps.at(-1)).toMatchObject({ anchor: "bottom", offset: [-68, -54] })
  })

  it("renders the event pin with an accessible label", () => {
    render(<EventMarker {...baseProps} />)
    const pin = screen.getByRole("button", { name: "events.markerLabel" })
    expect(pin).toHaveStyle({
      minWidth: "44px",
      minHeight: "44px",
    })
    expect(pin.querySelector("path")).toHaveAttribute("fill", "#f59e0b")
    expect(mocks.useTranslation).toHaveBeenCalledWith("map")
    expect(mocks.translationCalls.find(({ key }) => key === "events.markerLabel")?.options).toEqual(
      {
        title: EVENT.title,
        date: formatExpectedDate(EVENT.startsAt, "en"),
      }
    )
  })

  it("fires onPopupOpen when the pin is clicked", async () => {
    const user = userEvent.setup()
    const onPopupOpen = vi.fn()
    render(<EventMarker {...baseProps} onPopupOpen={onPopupOpen} />)
    await user.click(screen.getByRole("button", { name: "events.markerLabel" }))
    expect(onPopupOpen).toHaveBeenCalledOnce()
  })

  it("keeps popup callbacks optional", async () => {
    const user = userEvent.setup()
    const view = render(<EventMarker {...baseProps} />)

    await user.click(view.getByRole("button", { name: "events.markerLabel" }))

    view.rerender(<EventMarker {...baseProps} isPopupOpen />)
    expect(mocks.popupOnClose).toBeTypeOf("function")
    mocks.popupOnClose?.()
  })

  it.each(["Enter", " "])("opens the popup from the %j keyboard key", async (key) => {
    const user = userEvent.setup()
    const onPopupOpen = vi.fn()
    render(<EventMarker {...baseProps} onPopupOpen={onPopupOpen} />)

    const marker = screen.getByRole("button", { name: "events.markerLabel" })
    marker.focus()
    await user.keyboard(key === " " ? "[Space]" : `{${key}}`)

    expect(onPopupOpen).toHaveBeenCalledOnce()
  })

  it("ignores unrelated keyboard keys", async () => {
    const user = userEvent.setup()
    const onPopupOpen = vi.fn()
    render(<EventMarker {...baseProps} onPopupOpen={onPopupOpen} />)

    screen.getByRole("button", { name: "events.markerLabel" }).focus()
    await user.keyboard("a")
    expect(onPopupOpen).not.toHaveBeenCalled()
  })

  it("renders the popup with the event title and a details link when open", () => {
    render(<EventMarker {...baseProps} isPopupOpen />)
    expect(screen.getByText("Hackathon 2026")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: /events\.viewDetails/ })).toBeInTheDocument()
    for (const text of [EVENT.location, "events.participants"]) {
      const metadata = screen.getByText(text)
      expect(metadata).toHaveClass("text-text-secondary")
      expect(metadata).not.toHaveClass("opacity-50")
    }
    expect(
      mocks.translationCalls.find(({ key }) => key === "events.participants")?.options
    ).toEqual({ count: EVENT.participantCount })
    expect(mocks.linkProps).toEqual({ to: "/events/$id", params: { id: EVENT.id } })
    expect(mocks.popupProps[0]).toMatchObject({
      closeButton: true,
      closeOnClick: false,
      className: "map-popup-premium",
      maxWidth: "260px",
    })
    expect(document.querySelector(".map-popup-card--compact .rounded-full")).toHaveStyle({
      backgroundColor: "#f59e0b",
    })
  })

  it.each([
    ["zero", 0],
    ["missing", undefined],
    ["null", null],
    ["non-numeric", "12"],
  ])("does not render a participant label for %s counts", (_label, participantCount) => {
    const event = { ...EVENT, participantCount } as unknown as MapEvent
    render(<EventMarker event={event} isPopupOpen />)
    expect(screen.queryByText("events.participants")).not.toBeInTheDocument()
  })

  it("recomputes the formatted date when the event timestamp changes", () => {
    const nextStartsAt = "2026-06-20T09:15:00Z"
    const initialDate = formatExpectedDate(EVENT.startsAt, "en")
    const nextDate = formatExpectedDate(nextStartsAt, "en")
    const { rerender } = render(<EventMarker {...baseProps} isPopupOpen />)

    expect(screen.getByText(initialDate)).toBeInTheDocument()
    rerender(<EventMarker event={{ ...EVENT, startsAt: nextStartsAt }} isPopupOpen />)
    expect(screen.getByText(nextDate)).toBeInTheDocument()
    expect(screen.queryByText(initialDate)).not.toBeInTheDocument()
  })

  it("forwards popup closure to the owner", () => {
    const onPopupClose = vi.fn()
    render(<EventMarker {...baseProps} isPopupOpen onPopupClose={onPopupClose} />)

    mocks.popupOnClose?.()
    expect(onPopupClose).toHaveBeenCalledOnce()
  })

  it("falls back to the source timestamp when date formatting fails", () => {
    mocks.language = "not_a_locale"
    render(<EventMarker {...baseProps} />)

    expect(mocks.logError).toHaveBeenCalledOnce()
  })

  it("formats midnight events as 00:xx instead of 24:xx", () => {
    const midnightStartsAt = "2026-06-14T21:15:00Z"
    const expectedDate = formatExpectedDate(midnightStartsAt, "en")
    expect(expectedDate).toContain("00:15")

    render(<EventMarker event={{ ...EVENT, startsAt: midnightStartsAt }} isPopupOpen />)

    expect(screen.getByText(expectedDate)).toBeInTheDocument()
    expect(screen.queryByText(/24:15/)).not.toBeInTheDocument()
    expect(mocks.translationCalls.find(({ key }) => key === "events.markerLabel")?.options).toEqual(
      {
        title: EVENT.title,
        date: expectedDate,
      }
    )
  })
})

describe("EventMarker maplibre integration", () => {
  it("strips maplibre's generic button chrome so the pin is the only control", () => {
    render(<EventMarker {...baseProps} />)
    const wrapper = screen.getByTestId("maplibre-marker-wrapper")

    expect(wrapper).not.toHaveAttribute("role")
    expect(wrapper).not.toHaveAttribute("aria-label")
    expect(wrapper).not.toHaveAttribute("tabindex")
    expect(screen.getAllByRole("button")).toHaveLength(1)
  })

  it("keeps pin clicks from reaching the map canvas", () => {
    const mapClick = vi.fn()
    render(
      <div role="presentation" onClick={mapClick}>
        <EventMarker {...baseProps} />
      </div>
    )

    fireEvent.click(screen.getByTestId("maplibre-marker-wrapper").firstElementChild!)

    expect(mapClick).not.toHaveBeenCalled()
  })

  it("cancels native Enter and Space handling on the pin", () => {
    render(<EventMarker {...baseProps} />)
    const pin = screen.getByTestId("maplibre-marker-wrapper").firstElementChild!

    expect(fireEvent.keyDown(pin, { key: "Enter" })).toBe(false)
    expect(fireEvent.keyDown(pin, { key: " " })).toBe(false)
    expect(fireEvent.keyDown(pin, { key: "Tab" })).toBe(true)
  })

  it("keeps the marker label valid when campus timezone is unavailable", () => {
    mocks.timeZone = null

    render(<EventMarker {...baseProps} />)

    expect(mocks.translationCalls.find(({ key }) => key === "events.markerLabel")?.options).toEqual(
      {
        title: EVENT.title,
        date: "",
      }
    )
  })
})
