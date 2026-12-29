import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}))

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
]

function expectGroupHeadersPresentational(group: HTMLElement): void {
  const labelId = group.getAttribute("aria-labelledby")
  expect(labelId).toBeTruthy()
  const label = labelId ? group.ownerDocument.getElementById(labelId) : null
  expect(label).not.toBeNull()
  if (label) {
    expect(label).toHaveAttribute("role", "presentation")
  }

  const nonOptionChildren = Array.from(group.children).filter(
    (child) => child.getAttribute("role") !== "option"
  )
  expect(nonOptionChildren.length).toBeGreaterThan(0)
  for (const child of nonOptionChildren) {
    expect(child).toHaveAttribute("role", "presentation")
  }
}

describe("MapSearchBar edge ARIA and button semantics", () => {
  it("labels the listbox from the map translation key", () => {
    render(<MapSearchBar buildings={BUILDINGS} onSelectBuilding={vi.fn()} onSelectRoom={vi.fn()} />)

    const input = screen.getByRole("combobox", { name: "search.ariaLabel" })
    fireEvent.change(input, { target: { value: "Campus" } })

    expect(screen.getByRole("listbox", { name: "search.ariaLabel" })).toBeInTheDocument()
  })

  it("marks both group headers and their non-option wrappers as presentational", () => {
    render(<MapSearchBar buildings={BUILDINGS} onSelectBuilding={vi.fn()} onSelectRoom={vi.fn()} />)

    const input = screen.getByRole("combobox", { name: "search.ariaLabel" })
    fireEvent.change(input, { target: { value: "Campus" } })

    const listbox = screen.getByRole("listbox", { name: "search.ariaLabel" })
    const buildingsGroup = within(listbox).getByRole("group", { name: "search.groupBuildings" })
    const roomsGroup = within(listbox).getByRole("group", { name: "search.groupRooms" })

    expectGroupHeadersPresentational(buildingsGroup)
    expectGroupHeadersPresentational(roomsGroup)
  })

  it("marks building and room options as non-submit buttons inside a form", () => {
    const onSubmit = vi.fn()
    const onSelectBuilding = vi.fn()
    const onSelectRoom = vi.fn()

    render(
      <form
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit()
        }}
      >
        <MapSearchBar
          buildings={BUILDINGS}
          onSelectBuilding={onSelectBuilding}
          onSelectRoom={onSelectRoom}
        />
      </form>
    )

    const input = screen.getByRole("combobox", { name: "search.ariaLabel" })
    fireEvent.change(input, { target: { value: "Campus" } })

    const buildingOption = screen.getByRole("option", { name: /Campus Main Hall/ })
    const roomOption = screen.getByRole("option", { name: /CAMPUS-101/ })
    expect(buildingOption).toHaveAttribute("type", "button")
    expect(roomOption).toHaveAttribute("type", "button")

    fireEvent.click(buildingOption)
    expect(onSelectBuilding).toHaveBeenCalledWith("ГУК")
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: "Campus" } })
    fireEvent.click(screen.getByRole("option", { name: /CAMPUS-101/ }))
    expect(onSelectRoom).toHaveBeenCalledWith("ГУК", 1, "CAMPUS-101")
    expect(onSubmit).not.toHaveBeenCalled()
  })
})
