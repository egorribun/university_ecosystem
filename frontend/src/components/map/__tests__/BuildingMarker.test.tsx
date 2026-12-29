import { expectInlineBackground } from "@/tests/helpers/expectInlineBackground"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, it, expect, vi } from "vitest"
import type { ReactNode } from "react"

const markerMocks = vi.hoisted(() => {
  const translationCalls: Array<{ key: string; options?: Record<string, unknown> }> = []
  const useTranslation = vi.fn(() => ({
    t: (key: string, options?: Record<string, unknown>) => {
      translationCalls.push({ key, options })
      return key
    },
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }))

  return {
    timeZone: "Europe/Moscow" as string | null,
    isOpenNow: vi.fn((hours: { weekday: string }, _now: Date, zone: string | null) =>
      zone === null ? null : hours.weekday === "open"
    ),
    popupProps: [] as Array<Record<string, unknown>>,
    translationCalls,
    useTranslation,
  }
})

vi.mock("react-map-gl/maplibre", async () => {
  const base = (await import("@/tests/helpers/mapGlMock")).mapGlMock()
  const chromeReact = await import("react")
  return {
    ...base,
    Marker: chromeReact.forwardRef<
      { getElement: () => HTMLElement | null },
      { children?: import("react").ReactNode; className?: string }
    >(function ChromeMarker({ children, className }, ref) {
      // Reproduces maplibre-gl's wrapper chrome (generic role/label/tabindex)
      // and the className maplibre-gl puts on that wrapper.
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
          className,
        },
        children
      )
    }),
    Popup: function MockPopup({
      children,
      onClose,
      ...props
    }: {
      children?: ReactNode
      onClose?: () => void
      focusAfterOpen?: boolean
    }) {
      const closeButtonRef = chromeReact.useRef<HTMLButtonElement>(null)
      const { focusAfterOpen } = props
      markerMocks.popupProps.push(props)
      chromeReact.useEffect(() => {
        if (focusAfterOpen !== false) {
          closeButtonRef.current?.focus()
        }
      }, [focusAfterOpen])
      return (
        <div>
          {children}
          <button ref={closeButtonRef} type="button" onClick={() => onClose?.()}>
            close-popup
          </button>
        </div>
      )
    },
  }
})
vi.mock("react-i18next", () => ({
  useTranslation: markerMocks.useTranslation,
}))
vi.mock("@/utils/buildingHours", () => ({
  isOpenNow: markerMocks.isOpenNow,
}))

vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => markerMocks.timeZone,
}))

import { BuildingMarker } from "@/components/map/BuildingMarker"
import { BUILDING_COLORS, type CampusBuilding } from "@/data/campusBuildings"

const BUILDING: CampusBuilding = {
  letter: "ГУК",
  structureId: "стр. 8",
  name: "Главный учебный корпус",
  description: "Главное здание университета.",
  address: "Рязанский проспект, 99",
  hours: { weekday: "08:00–22:00", saturday: "09:00–20:00", sunday: "Закрыто" },
  amenities: ["Wi-Fi", "Буфет"],
  tags: ["study"],
  colorVar: "var(--color-blue-500)",
  colorHex: "#3b82f6",
  floorCount: 8,
  floors: [{ floor: 1, rooms: [{ id: "ГУК-101", number: "101", type: "lecture" }] }],
  geoCoords: [55.71, 37.81],
}

const baseProps = {
  building: BUILDING,
  isSelected: false,
  isHighlighted: false,
  onClick: vi.fn(),
}

describe("BuildingMarker", () => {
  beforeEach(() => {
    markerMocks.timeZone = "Europe/Moscow"
    markerMocks.isOpenNow.mockClear()
    markerMocks.popupProps.length = 0
    markerMocks.translationCalls.length = 0
    markerMocks.useTranslation.mockClear()
  })

  it("passes campus timezone and hides an unconfirmed open/closed status", () => {
    const { rerender } = render(<BuildingMarker {...baseProps} isPopupOpen />)
    expect(markerMocks.isOpenNow).toHaveBeenLastCalledWith(
      BUILDING.hours,
      expect.any(Date),
      "Europe/Moscow"
    )
    expect(screen.getByText("hours.closedNow")).toBeInTheDocument()

    markerMocks.timeZone = null
    rerender(<BuildingMarker {...baseProps} isPopupOpen />)
    expect(markerMocks.isOpenNow).toHaveBeenLastCalledWith(BUILDING.hours, expect.any(Date), null)
    expect(screen.queryByText("hours.openNow")).not.toBeInTheDocument()
    expect(screen.queryByText("hours.closedNow")).not.toBeInTheDocument()
  })

  it("omits the trailing separator dot when open status is unavailable", () => {
    markerMocks.timeZone = null
    const { container } = render(<BuildingMarker {...baseProps} isPopupOpen />)
    expect(container.querySelectorAll(".map-popup-stats-dot")).toHaveLength(1)
  })

  it("opens its popup clear of the pin as drawn, following the marker offset", () => {
    const { rerender } = render(<BuildingMarker {...baseProps} isPopupOpen />)
    // A hovered 50px pin reaches 55px, plus a 2px gap.
    expect(markerMocks.popupProps.at(-1)).toMatchObject({ anchor: "bottom", offset: [0, -57] })

    rerender(<BuildingMarker {...baseProps} isPopupOpen isSelected offset={[68, 74]} />)
    // A selected 60px pin scaled 1.15 reaches 69px, plus a 2px gap.
    expect(markerMocks.popupProps.at(-1)).toMatchObject({ anchor: "bottom", offset: [68, 3] })
  })

  it("names the pin as selected only while its building is selected", () => {
    const { rerender } = render(<BuildingMarker {...baseProps} />)
    expect(screen.getByRole("button", { name: "a11y.building" })).toBeInTheDocument()

    rerender(<BuildingMarker {...baseProps} isSelected />)
    expect(screen.getByRole("button", { name: "a11y.buildingSelected" })).toBeInTheDocument()

    rerender(<BuildingMarker {...baseProps} isHighlighted />)
    expect(screen.getByRole("button", { name: "a11y.building" })).toBeInTheDocument()
  })

  it("lifts only the selected building's marker above its neighbours", () => {
    const { rerender } = render(<BuildingMarker {...baseProps} />)
    const wrapper = screen.getByTestId("maplibre-marker-wrapper")
    expect(wrapper).not.toHaveClass("map-marker--selected")

    rerender(<BuildingMarker {...baseProps} isSelected />)
    expect(wrapper).toHaveClass("map-marker--selected")

    rerender(<BuildingMarker {...baseProps} />)
    expect(wrapper).not.toHaveClass("map-marker--selected")
  })

  it("fires onClick with the building letter when the pin is clicked", async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(<BuildingMarker {...baseProps} onClick={onClick} />)
    await user.click(screen.getByRole("button", { name: "a11y.building" }))
    expect(onClick).toHaveBeenCalledWith("ГУК")
  })

  it("renders the detail popup when the popup is open", () => {
    render(<BuildingMarker {...baseProps} isPopupOpen />)
    expect(screen.getByText("Главный учебный корпус")).toBeInTheDocument()
    expect(screen.getByText("стр. 8")).toBeInTheDocument()
  })

  it("renders an event badge when eventCount is positive", () => {
    render(<BuildingMarker {...baseProps} eventCount={3} />)
    expect(screen.getByText("3")).toBeInTheDocument()
  })

  it("covers active/highlighted states and keyboard activation", async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    const onPopupOpen = vi.fn()
    const { unmount } = render(
      <BuildingMarker {...baseProps} isHighlighted onClick={onClick} onPopupOpen={onPopupOpen} />
    )
    const highlighted = screen.getByRole("button", { name: "a11y.building" })
    expect(highlighted).toHaveClass("map-building-pin--pulse")
    await user.click(highlighted)
    highlighted.focus()
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    expect(onClick).toHaveBeenCalledTimes(3)
    expect(onPopupOpen).toHaveBeenCalledTimes(3)
    fireEvent.keyDown(highlighted, { key: "Tab" })
    expect(onClick).toHaveBeenCalledTimes(3)
    unmount()

    render(<BuildingMarker {...baseProps} isSelected isHighlighted />)
    const active = screen.getByRole("button", { name: "a11y.buildingSelected" })
    expect(active).toHaveClass("map-building-pin--active")
    expect(active).not.toHaveClass("map-building-pin--pulse")
    expect(active).toHaveStyle({ minWidth: "44px", minHeight: "44px" })
  })

  it("renders a photo popup and open-hours styling", () => {
    const onPopupClose = vi.fn()
    render(
      <BuildingMarker
        {...baseProps}
        isSelected
        isPopupOpen
        onPopupClose={onPopupClose}
        eventCount={0}
        building={{
          ...BUILDING,
          photo: "/campus.jpg",
          hours: { ...BUILDING.hours, weekday: "open" },
        }}
      />
    )
    expect(screen.getByRole("img", { name: BUILDING.name })).toHaveAttribute("src", "/campus.jpg")
    expect(screen.getByText("hours.openNow")).toBeInTheDocument()
    expect(screen.queryByText("0")).not.toBeInTheDocument()
    screen.getByRole("button", { name: "close-popup" }).click()
    expect(onPopupClose).toHaveBeenCalledOnce()
  })

  it("keeps pin geometry, base classes, and translated counts observable", () => {
    const building = {
      ...BUILDING,
      floors: [
        BUILDING.floors[0]!,
        { floor: 2, rooms: [{ id: "ГУК-201", number: "201", type: "seminar" as const }] },
      ],
    }

    render(<BuildingMarker {...baseProps} building={building} index={3} eventCount={2} />)

    const pin = screen.getByRole("button", { name: "a11y.building events.badgeLabel" })
    expect(pin).toHaveClass("map-building-pin--entering")
    expect(pin).toHaveStyle({
      minWidth: "44px",
      minHeight: "44px",
      "--stagger-index": "3",
    })
    expect(markerMocks.useTranslation).toHaveBeenCalledWith("map")

    expect(document.querySelector(".map-pin-icon")).toHaveStyle({ top: "10px" })

    expect(
      markerMocks.translationCalls.find(({ key }) => key === "tooltip.floors")?.options
    ).toEqual({ count: BUILDING.floorCount })
    expect(
      markerMocks.translationCalls.find(({ key }) => key === "sidebar.roomCount")?.options
    ).toEqual({ count: 2 })
    expect(
      markerMocks.translationCalls.find(({ key }) => key === "a11y.building")?.options
    ).toEqual({ name: BUILDING.name, floors: "tooltip.floors", rooms: "sidebar.roomCount" })

    const badge = screen.getByText("2")
    expect(badge).toHaveClass("map-event-badge")
    expect(badge).toHaveAttribute("aria-hidden", "true")
    expect(badge).not.toHaveAttribute("aria-label")
    expect(
      markerMocks.translationCalls.find(({ key }) => key === "events.badgeLabel")?.options
    ).toEqual({ count: 2 })
  })

  it("includes the event count in the pin name and marks the badge aria-hidden", () => {
    const { rerender } = render(<BuildingMarker {...baseProps} eventCount={2} />)
    expect(
      screen.getByRole("button", { name: "a11y.building events.badgeLabel" })
    ).toBeInTheDocument()
    const unselectedBadge = screen.getByText("2")
    expect(unselectedBadge).toHaveAttribute("aria-hidden", "true")
    expect(unselectedBadge).not.toHaveAttribute("aria-label")

    rerender(<BuildingMarker {...baseProps} isSelected eventCount={2} />)
    expect(
      screen.getByRole("button", { name: "a11y.buildingSelected events.badgeLabel" })
    ).toBeInTheDocument()
    const selectedBadge = screen.getByText("2")
    expect(selectedBadge).toHaveAttribute("aria-hidden", "true")
    expect(selectedBadge).not.toHaveAttribute("aria-label")

    markerMocks.translationCalls.length = 0
    rerender(<BuildingMarker {...baseProps} eventCount={0} />)
    expect(screen.getByRole("button", { name: "a11y.building" })).toBeInTheDocument()
    expect(markerMocks.translationCalls.some(({ key }) => key === "events.badgeLabel")).toBe(false)
  })

  it("moves the icon and translates popup floor and room counts for an active marker", () => {
    const building = {
      ...BUILDING,
      floors: [
        BUILDING.floors[0]!,
        { floor: 2, rooms: [{ id: "ГУК-201", number: "201", type: "seminar" as const }] },
      ],
    }

    const { unmount } = render(
      <BuildingMarker {...baseProps} building={building} isSelected isPopupOpen />
    )
    expect(document.querySelector(".map-pin-icon")).toHaveStyle({ top: "12px" })
    expect(
      markerMocks.translationCalls.find(({ key }) => key === "tooltip.floors")?.options
    ).toEqual({ count: building.floorCount })
    expect(
      markerMocks.translationCalls.find(({ key }) => key === "sidebar.roomCount")?.options
    ).toEqual({ count: 2 })
    unmount()
  })

  it("renders popup metadata, status styles, and at most four amenity chips", () => {
    const amenities = ["Wi-Fi", "Cafe", "Library", "Labs", "Overflow"]
    render(
      <BuildingMarker
        {...baseProps}
        isSelected
        isPopupOpen
        building={{
          ...BUILDING,
          amenities,
          description: "Open building",
          hours: { ...BUILDING.hours, weekday: "open" },
        }}
      />
    )

    const placeholder = document.querySelector(".map-photo-placeholder")
    // A flat building-colour fill, not a gradient.
    expectInlineBackground(placeholder, BUILDING.colorHex, "background-color")
    expect((placeholder as HTMLElement).style.backgroundImage).toBe("")
    expect(screen.getByText("Open building")).toHaveClass("map-popup-desc")
    expectInlineBackground(
      document.querySelector(".map-popup-badge"),
      BUILDING_COLORS.ГУК.badgeVar,
      "background-color"
    )
    expect(screen.getByText("tooltip.floors")).toBeInTheDocument()
    expect(screen.getByText("sidebar.roomCount")).toBeInTheDocument()

    const status = screen.getByText("hours.openNow")
    expect(status).toHaveClass("bg-success-bg", "text-success-text", "font-medium")
    expect(status).not.toHaveAttribute("style")
    expect(document.querySelectorAll(".map-popup-chip")).toHaveLength(4)
    expect(screen.queryByText("Overflow")).not.toBeInTheDocument()

    expect(markerMocks.popupProps[0]).toMatchObject({
      closeButton: true,
      closeOnClick: false,
      className: "map-popup-premium",
      maxWidth: "280px",
    })
  })

  it("hides optional popup sections for sparse closed buildings", () => {
    render(
      <BuildingMarker
        {...baseProps}
        isPopupOpen
        building={{
          ...BUILDING,
          description: "",
          amenities: [],
          hours: { ...BUILDING.hours, weekday: "closed" },
        }}
      />
    )

    expect(document.querySelector(".map-popup-desc")).toBeNull()
    expect(document.querySelector(".map-popup-amenities")).toBeNull()
    const status = screen.getByText("hours.closedNow")
    expect(status).toHaveClass("bg-error-bg", "text-error-text", "font-medium")
    expect(status).not.toHaveAttribute("style")
    screen.getByRole("button", { name: "close-popup" }).click()
  })

  // The identity colour still draws the pin, the accent bar and the photo
  // placeholder. The letter sits on the building's badge shade, whose white
  // text (map.css) tokenContrast.test.ts holds at 4.5:1 in both themes, so the
  // identity colour can neither lower nor break the letter's contrast.
  it.each([
    // White on amber is 2.15:1: the lightest identity colour.
    ["a light", "ПА", "#f59e0b"],
    // Stone is the darkest identity colour.
    ["a dark", "А", "#78716c"],
    ["a missing", "ГУК", ""],
    ["an invalid", "ГУК", "not-a-colour"],
  ] as const)(
    "letters the popup badge on the badge shade for %s identity colour",
    (_case, letter, colorHex) => {
      render(
        <BuildingMarker {...baseProps} isPopupOpen building={{ ...BUILDING, letter, colorHex }} />
      )

      const badge = document.querySelector<HTMLElement>(".map-popup-badge")
      expect(badge).toHaveTextContent(letter)
      expectInlineBackground(badge, BUILDING_COLORS[letter].badgeVar, "background-color")
      expect(badge!.style.color).toBe("")
    }
  )

  it("does not move focus onto the popup close button when opened", () => {
    const { rerender } = render(
      <div>
        <button type="button">sheet-focus-target</button>
        <BuildingMarker {...baseProps} />
      </div>
    )

    const target = screen.getByRole("button", { name: "sheet-focus-target" })
    target.focus()
    expect(target).toHaveFocus()

    rerender(
      <div>
        <button type="button">sheet-focus-target</button>
        <BuildingMarker {...baseProps} isPopupOpen />
      </div>
    )

    expect(markerMocks.popupProps.at(-1)).toMatchObject({ focusAfterOpen: false })
    expect(target).toHaveFocus()
    expect(screen.getByRole("button", { name: "close-popup" })).not.toHaveFocus()
  })
})

describe("BuildingMarker maplibre integration", () => {
  it("strips maplibre's generic button chrome so the pin is the only control", () => {
    render(<BuildingMarker {...baseProps} />)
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
        <BuildingMarker {...baseProps} />
      </div>
    )

    fireEvent.click(screen.getByTestId("maplibre-marker-wrapper").firstElementChild!)

    expect(mapClick).not.toHaveBeenCalled()
  })

  it("cancels native Enter and Space handling on the pin", () => {
    render(<BuildingMarker {...baseProps} />)
    const pin = screen.getByTestId("maplibre-marker-wrapper").firstElementChild!

    expect(fireEvent.keyDown(pin, { key: "Enter" })).toBe(false)
    expect(fireEvent.keyDown(pin, { key: " " })).toBe(false)
    expect(fireEvent.keyDown(pin, { key: "Tab" })).toBe(true)
  })
})
