import { render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import type { MapEvent } from "@/hooks/useMapEvents"

const mockedLogger = vi.hoisted(() => ({
  logError: vi.fn(),
}))

vi.mock("react-map-gl/maplibre", async () =>
  (await import("@/tests/helpers/mapGlMock")).mapGlMock()
)

vi.mock("@/app/logger", () => ({
  logError: mockedLogger.logError,
}))

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    children,
    params: _params,
    ...rest
  }: {
    to: string
    children?: ReactNode
    params?: unknown
  } & Record<string, unknown>) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

import { EventMarker } from "@/components/map/EventMarker"

const INVALID_DATE_EVENT: MapEvent = {
  id: "event-invalid-date",
  title: "Open Lecture",
  startsAt: "not-a-date",
  endsAt: "2026-06-15T20:00:00Z",
  buildingId: "ГУК",
  location: "GUK-305",
  geoCoords: [55.71405, 37.81165],
}

describe("EventMarker invalid date fallback", () => {
  afterEach(() => {
    mockedLogger.logError.mockReset()
  })

  it("logs the formatting error and omits invalid date text while keeping title and location visible", () => {
    render(
      <CampusTimezoneProvider timeZone="Europe/Moscow">
        <EventMarker event={INVALID_DATE_EVENT} isPopupOpen />
      </CampusTimezoneProvider>
    )

    expect(mockedLogger.logError).toHaveBeenCalledOnce()
    expect(mockedLogger.logError).toHaveBeenCalledWith(expect.any(RangeError))

    expect(screen.getByRole("button", { name: "Event: Open Lecture" })).toBeInTheDocument()
    expect(screen.getByText("Open Lecture")).toBeInTheDocument()
    expect(screen.getByText("GUK-305")).toBeInTheDocument()
    expect(screen.queryByText(/not-a-date/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Invalid Date/i)).not.toBeInTheDocument()
    // The popup keeps its date line, with nothing in it.
    expect(screen.getByText("GUK-305").previousElementSibling).toBeEmptyDOMElement()
  })
})
