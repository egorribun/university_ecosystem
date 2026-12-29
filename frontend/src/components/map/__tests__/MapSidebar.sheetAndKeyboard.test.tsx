import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useLayoutEffect } from "react"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"

type FocusTrapModule = typeof import("focus-trap")

// Keep the real focus-trap lifecycle and keyboard handling; jsdom has no layout.
vi.mock("focus-trap", async (importOriginal) => {
  const actual = await importOriginal<FocusTrapModule>()
  return {
    ...actual,
    createFocusTrap: (
      container: Parameters<typeof actual.createFocusTrap>[0],
      options: Parameters<typeof actual.createFocusTrap>[1]
    ) =>
      actual.createFocusTrap(container, {
        ...options,
        tabbableOptions: { ...options?.tabbableOptions, displayCheck: "none" },
      }),
  }
})

import { AppShellProvider } from "@/contexts/AppShellContext"
import { CampusTimezoneProvider } from "@/contexts/CampusTimezoneContext"
import { MapSidebar } from "@/components/map/MapSidebar"
import type { BuildingFloor, CampusBuilding } from "@/data/campusBuildings"

const FLOOR_1: BuildingFloor = {
  floor: 1,
  rooms: [{ id: "GUK-101", number: "101", name: "Main Lecture Hall", type: "lecture" }],
}
const FLOOR_2: BuildingFloor = {
  floor: 2,
  rooms: [{ id: "GUK-201", number: "201", name: "Seminar Room 201", type: "seminar" }],
}
const FLOOR_3: BuildingFloor = {
  floor: 3,
  rooms: [{ id: "GUK-301", number: "301", name: "Computer Lab 301", type: "lab" }],
}

const THREE_FLOOR_BUILDING: CampusBuilding = {
  letter: "ГУК",
  structureId: "bldg. 8",
  name: "Main Building",
  description: "Primary academic building on campus.",
  address: "99 Ryazansky Prospekt, bldg. 8",
  hours: { weekday: "08:00–22:00", saturday: "09:00–18:00", sunday: "Closed" },
  amenities: ["Wi-Fi"],
  tags: ["study"],
  colorVar: "var(--color-blue-500)",
  colorHex: "#3b82f6",
  floorCount: 3,
  floors: [FLOOR_1, FLOOR_2, FLOOR_3],
  geoCoords: [55.71405, 37.81165],
}

const SECOND_FLOOR_1: BuildingFloor = {
  floor: 1,
  rooms: [{ id: "PA-101", number: "101", name: "Auditorium 101", type: "lecture" }],
}

const SECOND_BUILDING: CampusBuilding = {
  letter: "ПА",
  structureId: "bldg. 5",
  name: "Lecture Hall Building",
  description: "Large auditoriums for lectures and exams.",
  address: "99 Ryazansky Prospekt, bldg. 5",
  hours: { weekday: "08:00–21:00", saturday: "09:00–17:00", sunday: "Closed" },
  amenities: ["Wi-Fi"],
  tags: ["study"],
  colorVar: "var(--color-amber-500)",
  colorHex: "#f59e0b",
  floorCount: 1,
  floors: [SECOND_FLOOR_1],
  geoCoords: [55.71385, 37.81245],
}

const ORIGINAL_INNER_HEIGHT = window.innerHeight

function setViewportHeight(height: number): void {
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: height,
  })
}

function renderSidebar(overrides: {
  isMobile?: boolean
  selectedFloor?: number
  floor?: BuildingFloor
  onFloorChange?: (floor: number) => void
}) {
  return render(
    <AppShellProvider>
      <CampusTimezoneProvider timeZone="Europe/Moscow">
        <MapSidebar
          building={THREE_FLOOR_BUILDING}
          floor={overrides.floor ?? FLOOR_1}
          selectedFloor={overrides.selectedFloor ?? 1}
          selectedRoom={null}
          onFloorChange={overrides.onFloorChange ?? vi.fn()}
          onRoomClick={vi.fn()}
          onClose={vi.fn()}
          isMobile={overrides.isMobile ?? true}
        />
      </CampusTimezoneProvider>
    </AppShellProvider>
  )
}

describe("MapSidebar bottom sheet snapping and floor keyboard navigation", () => {
  afterEach(() => {
    setViewportHeight(ORIGINAL_INNER_HEIGHT)
  })

  it("snaps a clamped short-screen sheet to the half snap point when the viewport grows", () => {
    setViewportHeight(150)
    renderSidebar({ isMobile: true })

    const handle = screen.getByRole("slider", { name: "Drag to resize panel" })
    expect(handle).toHaveAttribute("aria-valuenow", "100")

    setViewportHeight(1000)
    fireEvent(window, new Event("resize"))

    expect(handle).toHaveAttribute("aria-valuenow", "500")
  })

  it("breaks an equal-distance snap tie toward the lower peek snap on resize", () => {
    setViewportHeight(320)
    renderSidebar({ isMobile: true })

    const handle = screen.getByRole("slider", { name: "Drag to resize panel" })
    expect(handle).toHaveAttribute("aria-valuenow", "160")

    setViewportHeight(1000)
    fireEvent(window, new Event("resize"))

    expect(handle).toHaveAttribute("aria-valuenow", "160")
  })

  it("keeps a height within 1px of peek snapped on resize, while scaling a 2px offset", () => {
    setViewportHeight(1000)
    const firstView = renderSidebar({ isMobile: true })
    const firstHandle = screen.getByRole("slider", { name: "Drag to resize panel" })

    fireEvent.keyDown(firstHandle, { key: "Home" })
    expect(firstHandle).toHaveAttribute("aria-valuenow", "160")

    fireEvent.pointerDown(firstHandle, { pointerId: 1, clientY: 500 })
    fireEvent.pointerMove(firstHandle, { pointerId: 1, clientY: 499 })
    expect(firstHandle).toHaveAttribute("aria-valuenow", "161")

    setViewportHeight(600)
    fireEvent(window, new Event("resize"))
    expect(firstHandle).toHaveAttribute("aria-valuenow", "160")
    firstView.unmount()

    setViewportHeight(1000)
    renderSidebar({ isMobile: true })
    const secondHandle = screen.getByRole("slider", { name: "Drag to resize panel" })

    fireEvent.keyDown(secondHandle, { key: "Home" })
    fireEvent.pointerDown(secondHandle, { pointerId: 2, clientY: 500 })
    fireEvent.pointerMove(secondHandle, { pointerId: 2, clientY: 498 })
    expect(secondHandle).toHaveAttribute("aria-valuenow", "162")

    setViewportHeight(600)
    fireEvent(window, new Event("resize"))
    expect(secondHandle).toHaveAttribute("aria-valuenow", "100")
  })

  it("drags and snaps cleanly when setPointerCapture is unavailable on the handle", () => {
    setViewportHeight(1000)
    renderSidebar({ isMobile: true })

    const handle = screen.getByRole("slider", { name: "Drag to resize panel" })
    Object.defineProperty(handle, "setPointerCapture", {
      configurable: true,
      value: undefined,
    })

    expect(() => {
      fireEvent.pointerDown(handle, { pointerId: 5, clientY: 500 })
      fireEvent.pointerMove(handle, { pointerId: 5, clientY: 100 })
      fireEvent.pointerUp(handle, { pointerId: 5, clientY: 100 })
    }).not.toThrow()

    expect(handle).toHaveAttribute("aria-valuenow", "850")
  })

  it("navigates backward and wraps through three floors while leaving Enter unprevented", () => {
    const onFloorChange = vi.fn()
    renderSidebar({
      isMobile: false,
      selectedFloor: 2,
      floor: FLOOR_2,
      onFloorChange,
    })

    const floor1 = screen.getByRole("radio", { name: "1" })
    const floor2 = screen.getByRole("radio", { name: "2" })
    const floor3 = screen.getByRole("radio", { name: "3" })

    floor2.focus()
    const arrowLeft = new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(floor2, arrowLeft)

    expect(arrowLeft.defaultPrevented).toBe(true)
    expect(onFloorChange).toHaveBeenLastCalledWith(1)
    expect(floor1).toHaveFocus()

    const arrowUp = new KeyboardEvent("keydown", {
      key: "ArrowUp",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(floor1, arrowUp)

    expect(arrowUp.defaultPrevented).toBe(true)
    expect(onFloorChange).toHaveBeenLastCalledWith(3)
    expect(floor3).toHaveFocus()

    const enterKey = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(floor3, enterKey)

    expect(enterKey.defaultPrevented).toBe(false)
    expect(onFloorChange).toHaveBeenCalledTimes(2)
  })

  it("drags the sheet in a browser without pointer capture", () => {
    setViewportHeight(1000)
    renderSidebar({ isMobile: true })
    const handle = screen.getByRole("slider", { name: "Drag to resize panel" })
    // The shared test setup adds both methods; an older browser has neither.
    for (const method of ["setPointerCapture", "releasePointerCapture"]) {
      Object.defineProperty(handle, method, { configurable: true, value: undefined })
    }
    const errors: unknown[] = []
    const collect = (event: ErrorEvent) => {
      event.preventDefault()
      errors.push(event.error)
    }
    window.addEventListener("error", collect)
    onTestFinished(() => window.removeEventListener("error", collect))

    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 500 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 200 })
    expect(handle).toHaveAttribute("aria-valuenow", "800")
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 200 })

    expect(errors).toEqual([])
    // The release still snaps the sheet to the full height.
    expect(handle).toHaveAttribute("aria-valuenow", "850")
  })

  it("opens a reopened sheet with its scrolling locked until the entrance ends", () => {
    vi.useFakeTimers()
    const committed: string[] = []
    function Page({ building }: { building?: CampusBuilding }) {
      // Layout effects see the sheet as it is committed, before any effect unlocks it.
      useLayoutEffect(() => {
        const body = document.querySelector(".scrollbar-hide")
        if (body) committed.push(body.className)
      })
      return (
        <AppShellProvider>
          <CampusTimezoneProvider timeZone="Europe/Moscow">
            <MapSidebar
              building={building}
              floor={FLOOR_1}
              selectedFloor={1}
              selectedRoom={null}
              onFloorChange={vi.fn()}
              onRoomClick={vi.fn()}
              onClose={vi.fn()}
              isMobile
            />
          </CampusTimezoneProvider>
        </AppShellProvider>
      )
    }
    const view = render(<Page building={THREE_FLOOR_BUILDING} />)
    act(() => vi.advanceTimersByTime(260))
    view.rerender(<Page />)
    committed.length = 0

    view.rerender(<Page building={THREE_FLOOR_BUILDING} />)

    expect(committed[0]).toContain("overflow-hidden")
    vi.useRealTimers()
  })

  it("traps Tab inside the mobile sheet and closes it on Escape", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <>
        <button type="button">Outside action</button>
        <AppShellProvider>
          <CampusTimezoneProvider timeZone="Europe/Moscow">
            <MapSidebar
              building={THREE_FLOOR_BUILDING}
              floor={FLOOR_1}
              selectedFloor={1}
              selectedRoom={null}
              onFloorChange={vi.fn()}
              onRoomClick={vi.fn()}
              onClose={onClose}
              isMobile
            />
          </CampusTimezoneProvider>
        </AppShellProvider>
      </>
    )

    const outside = screen.getByRole("button", { name: "Outside action" })
    const dialog = screen.getByRole("dialog")
    const handle = screen.getByRole("slider", { name: "Drag to resize panel" })
    handle.focus()

    await user.tab()
    expect(screen.getByRole("button", { name: "Close sidebar" })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("radio", { name: "1" })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("button", { name: /GUK-101/ })).toHaveFocus()
    await user.tab()
    expect(handle).toHaveFocus()
    expect(outside).not.toHaveFocus()
    expect(dialog.contains(document.activeElement)).toBe(true)

    await user.keyboard("{Escape}")
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("keeps the mobile sheet dialog and focus trap intact when switching buildings", async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    function SheetHarness({ building, floor }: { building: CampusBuilding; floor: BuildingFloor }) {
      return (
        <>
          <button type="button">Outside action</button>
          <AppShellProvider>
            <CampusTimezoneProvider timeZone="Europe/Moscow">
              <MapSidebar
                building={building}
                floor={floor}
                selectedFloor={1}
                selectedRoom={null}
                onFloorChange={vi.fn()}
                onRoomClick={vi.fn()}
                onClose={onClose}
                isMobile
              />
            </CampusTimezoneProvider>
          </AppShellProvider>
        </>
      )
    }

    const view = render(<SheetHarness building={THREE_FLOOR_BUILDING} floor={FLOOR_1} />)
    const initialDialog = screen.getByRole("dialog")
    const initialScroll = initialDialog.querySelector(".scrollbar-hide")
    expect(initialScroll).not.toBeNull()

    const initialHandle = screen.getByRole("slider", { name: "Drag to resize panel" })
    initialHandle.focus()
    await user.tab()
    await user.tab()
    await user.tab()
    await user.tab()
    expect(initialHandle).toHaveFocus()

    view.rerender(<SheetHarness building={SECOND_BUILDING} floor={SECOND_FLOOR_1} />)

    const nextDialog = screen.getByRole("dialog")
    const nextScroll = nextDialog.querySelector(".scrollbar-hide")
    expect(nextDialog).toBe(initialDialog)
    expect(nextScroll).not.toBeNull()
    expect(nextScroll).not.toBe(initialScroll)

    const outside = screen.getByRole("button", { name: "Outside action" })
    const nextHandle = screen.getByRole("slider", { name: "Drag to resize panel" })
    nextHandle.focus()

    await user.tab()
    expect(screen.getByRole("button", { name: "Close sidebar" })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole("button", { name: /PA-101/ })).toHaveFocus()
    await user.tab()
    expect(nextHandle).toHaveFocus()
    expect(outside).not.toHaveFocus()
    expect(nextDialog.contains(document.activeElement)).toBe(true)

    await user.keyboard("{Escape}")
    expect(onClose).toHaveBeenCalledOnce()
  })
})
