import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MapSearchBar } from "@/components/map/MapSearchBar"
import type { CampusBuilding } from "@/data/campusBuildings"

const BUILDINGS: CampusBuilding[] = [
  {
    letter: "ГУК",
    structureId: "bldg. 8",
    name: "Campus Main Hall",
    description: "Main academic building.",
    address: "99 Ryazansky Prospekt, bldg. 8",
    hours: { weekday: "08:00–22:00", saturday: "09:00–18:00", sunday: "Closed" },
    amenities: ["Wi-Fi"],
    tags: ["study"],
    colorVar: "var(--color-blue-500)",
    colorHex: "#3b82f6",
    floorCount: 2,
    floors: [
      {
        floor: 1,
        rooms: [
          {
            id: "CAMPUS-101",
            number: "101",
            name: "Main Lecture Hall",
            type: "lecture",
          },
        ],
      },
    ],
    geoCoords: [55.71405, 37.81165],
  },
  {
    letter: "ЛК",
    structureId: "bldg. 4",
    name: "Campus Lab Wing",
    description: "Laboratory building.",
    address: "99 Ryazansky Prospekt, bldg. 4",
    hours: { weekday: "08:00–20:00", saturday: "09:00–16:00", sunday: "Closed" },
    amenities: ["Wi-Fi"],
    tags: ["study"],
    colorVar: "var(--color-emerald-500)",
    colorHex: "#10b981",
    floorCount: 2,
    floors: [
      {
        floor: 2,
        rooms: [{ id: "LAB-201", number: "201", name: "Physics Lab", type: "lab" }],
      },
    ],
    geoCoords: [55.7138, 37.8124],
  },
]

function createKeydown(key: string): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  })
}

describe("MapSearchBar accessibility and keyboard boundaries", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("assigns distinct non-empty listbox IDs matching aria-controls across two instances", () => {
    render(
      <>
        <MapSearchBar buildings={BUILDINGS} onSelectBuilding={vi.fn()} onSelectRoom={vi.fn()} />
        <MapSearchBar buildings={BUILDINGS} onSelectBuilding={vi.fn()} onSelectRoom={vi.fn()} />
      </>
    )

    const comboboxes = screen.getAllByRole("combobox", { name: "Search campus map" })
    expect(comboboxes).toHaveLength(2)

    fireEvent.change(comboboxes[0]!, { target: { value: "Campus" } })
    fireEvent.change(comboboxes[1]!, { target: { value: "Campus" } })

    const listboxes = screen.getAllByRole("listbox")
    expect(listboxes).toHaveLength(2)
    expect(listboxes[0]!.id.length).toBeGreaterThan(0)
    expect(listboxes[1]!.id.length).toBeGreaterThan(0)
    expect(listboxes[0]!.id).not.toBe(listboxes[1]!.id)
    expect(comboboxes[0]).toHaveAttribute("aria-controls", listboxes[0]!.id)
    expect(comboboxes[1]).toHaveAttribute("aria-controls", listboxes[1]!.id)
  })

  it("ignores Escape, ArrowDown, and Enter after blur closes the dropdown", () => {
    vi.useFakeTimers()
    const onSelectBuilding = vi.fn()
    const onSelectRoom = vi.fn()

    render(
      <MapSearchBar
        buildings={BUILDINGS}
        onSelectBuilding={onSelectBuilding}
        onSelectRoom={onSelectRoom}
      />
    )

    const input = screen.getByRole("combobox", { name: "Search campus map" })
    fireEvent.change(input, { target: { value: "Campus" } })
    expect(screen.getByRole("listbox")).toBeInTheDocument()

    fireEvent.blur(input)
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()

    const escapeEvent = createKeydown("Escape")
    fireEvent(input, escapeEvent)
    expect(escapeEvent.defaultPrevented).toBe(false)
    expect(input).toHaveValue("Campus")

    const arrowDownEvent = createKeydown("ArrowDown")
    fireEvent(input, arrowDownEvent)
    expect(arrowDownEvent.defaultPrevented).toBe(false)
    expect(input).not.toHaveAttribute("aria-activedescendant")

    const enterEvent = createKeydown("Enter")
    fireEvent(input, enterEvent)
    expect(enterEvent.defaultPrevented).toBe(false)
    expect(onSelectBuilding).not.toHaveBeenCalled()
    expect(onSelectRoom).not.toHaveBeenCalled()
  })

  it("keeps a non-matching query intact on ArrowDown and Enter without preventing default", () => {
    render(<MapSearchBar buildings={BUILDINGS} onSelectBuilding={vi.fn()} onSelectRoom={vi.fn()} />)

    const input = screen.getByRole("combobox", { name: "Search campus map" })
    fireEvent.change(input, { target: { value: "NoSuchLocation" } })
    expect(screen.getByRole("status")).toHaveTextContent("No results found")

    const arrowDownEvent = createKeydown("ArrowDown")
    fireEvent(input, arrowDownEvent)
    expect(arrowDownEvent.defaultPrevented).toBe(false)
    expect(input).toHaveValue("NoSuchLocation")

    const enterEvent = createKeydown("Enter")
    fireEvent(input, enterEvent)
    expect(enterEvent.defaultPrevented).toBe(false)
    expect(input).toHaveValue("NoSuchLocation")
    expect(screen.getByRole("status")).toHaveTextContent("No results found")
  })

  it("clears aria-activedescendant and aria-selected when refining the query", () => {
    render(<MapSearchBar buildings={BUILDINGS} onSelectBuilding={vi.fn()} onSelectRoom={vi.fn()} />)

    const input = screen.getByRole("combobox", { name: "Search campus map" })
    fireEvent.change(input, { target: { value: "Campus" } })

    fireEvent.keyDown(input, { key: "ArrowDown" })
    const initialOptions = screen.getAllByRole("option")
    expect(initialOptions[0]).toHaveAttribute("aria-selected", "true")
    expect(input).toHaveAttribute("aria-activedescendant", initialOptions[0]!.id)

    fireEvent.change(input, { target: { value: "Campus M" } })

    const refinedOptions = screen.getAllByRole("option")
    expect(refinedOptions).toHaveLength(1)
    expect(input).not.toHaveAttribute("aria-activedescendant")
    expect(refinedOptions[0]).toHaveAttribute("aria-selected", "false")
  })

  it("keeps a reopened listbox open past 200ms after clearing a query with a pending blur timer", () => {
    vi.useFakeTimers()

    render(<MapSearchBar buildings={BUILDINGS} onSelectBuilding={vi.fn()} onSelectRoom={vi.fn()} />)

    const input = screen.getByRole("combobox", { name: "Search campus map" })
    input.focus()
    fireEvent.change(input, { target: { value: "Campus" } })
    expect(screen.getByRole("listbox")).toBeInTheDocument()

    fireEvent.blur(input)
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
    expect(input).toHaveValue("")

    fireEvent.change(input, { target: { value: "Campus" } })
    expect(screen.getByRole("listbox")).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.getByRole("listbox")).toBeInTheDocument()
  })

  it("sets tabindex=-1 and prevents mousedown default on both building and room options", () => {
    render(<MapSearchBar buildings={BUILDINGS} onSelectBuilding={vi.fn()} onSelectRoom={vi.fn()} />)

    const input = screen.getByRole("combobox", { name: "Search campus map" })
    fireEvent.change(input, { target: { value: "Campus" } })

    const buildingOption = screen.getByRole("option", { name: /Campus Main Hall/ })
    const roomOption = screen.getByRole("option", { name: /CAMPUS-101/ })

    expect(buildingOption).toHaveAttribute("tabindex", "-1")
    expect(roomOption).toHaveAttribute("tabindex", "-1")

    const buildingMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    fireEvent(buildingOption, buildingMouseDown)
    expect(buildingMouseDown.defaultPrevented).toBe(true)

    const roomMouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    fireEvent(roomOption, roomMouseDown)
    expect(roomMouseDown.defaultPrevented).toBe(true)
  })
})
