import { expectInlineStyle, expectInlineStyleAbsent } from "@/tests/helpers/expectInlineStyle"
import { act, createEvent, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { getRoomStatus } from "@/utils/roomStatus"
import { BUILDING_COLORS, type CampusBuilding, type BuildingFloor } from "@/data/campusBuildings"
import { expectInlineBackground } from "@/tests/helpers/expectInlineBackground"

const state = vi.hoisted(() => ({
  open: true,
  roomStatus: null as { status: "free" | "busy"; busyUntil?: string } | null,
  setOverlayState: vi.fn(),
  useFocusTrap: vi.fn(() => ({ current: null })),
}))

const mockUseTranslation = vi.hoisted(() => vi.fn())

function translate(key: string, options?: Record<string, unknown>) {
  return options && Object.keys(options).length > 0 ? `${key}:${JSON.stringify(options)}` : key
}

vi.mock("react-i18next", () => ({ useTranslation: mockUseTranslation }))
vi.mock("@/contexts/AppShellContext", () => ({
  useAppShell: () => ({ setOverlayState: state.setOverlayState }),
}))
vi.mock("@/contexts/CampusTimezoneContext", () => ({
  useCampusTimezone: () => "Europe/Istanbul",
}))
vi.mock("@/hooks/useFocusTrap", () => ({ default: state.useFocusTrap }))
vi.mock("@/utils/buildingHours", () => ({ isOpenNow: () => state.open }))
vi.mock("@/utils/roomStatus", () => ({
  getRoomStatus: vi.fn(() => state.roomStatus),
}))

import {
  getDragMoveDeps,
  getInitialSheetReadyState,
  getMobileSheetSafeAreaPadding,
  getOverlayEffectDeps,
  getScrollKey,
  getSheetResetHeight,
  getSnapPointMemoDeps,
  getSnapToNearestDeps,
  applySheetResetHeight,
  shouldApplySheetResetHeight,
  MapSidebar,
} from "@/components/map/MapSidebar"

const NAMED_ROOM = {
  id: "ГУК-101",
  number: "101",
  type: "lecture" as const,
  capacity: 120,
  name: "Большая аудитория",
}
const PLAIN_ROOM = {
  id: "ГУК-102",
  number: "102",
  type: "seminar" as const,
}
const FLOOR_1: BuildingFloor = { floor: 1, rooms: [NAMED_ROOM, PLAIN_ROOM] }
const FLOOR_2: BuildingFloor = {
  floor: 2,
  rooms: [{ id: "ГУК-201", number: "201", type: "lab", capacity: 24 }],
}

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
  floorCount: 2,
  floors: [FLOOR_1, FLOOR_2],
  geoCoords: [55.71, 37.81],
}
const OTHER_BUILDING: CampusBuilding = {
  ...BUILDING,
  letter: "ПА",
  structureId: "стр. 6",
  name: "Приёмная администрация",
  description: "Административный корпус.",
  address: "Рязанский проспект, 97",
  colorVar: "var(--color-amber-500)",
  colorHex: "#f59e0b",
}

const baseProps = {
  building: BUILDING,
  floor: FLOOR_1,
  selectedFloor: 1,
  selectedRoom: null,
  onFloorChange: vi.fn(),
  onRoomClick: vi.fn(),
  onClose: vi.fn(),
  isMobile: false,
}

function latestFocusTrapOptions() {
  const calls = state.useFocusTrap.mock.calls as unknown[][]
  return calls[calls.length - 1]?.[0] as Record<string, unknown> | undefined
}

function getRoomButton(roomId: string) {
  const roomButton = screen
    .getAllByRole("button")
    .find((button) => button.textContent?.includes(roomId))
  expect(roomButton).toBeDefined()
  return roomButton as HTMLElement
}

beforeEach(() => {
  state.open = true
  state.roomStatus = null
  state.setOverlayState.mockReset()
  state.useFocusTrap.mockReset().mockImplementation(() => ({ current: null }))
  mockUseTranslation.mockReset().mockImplementation(() => ({
    t: translate,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }))
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 })
  vi.useRealTimers()
})

describe("MapSidebar mutation contracts", () => {
  it("refreshes room occupancy at lesson boundaries without changing sidebar props", async () => {
    const actual = await vi.importActual<typeof import("@/utils/roomStatus")>("@/utils/roomStatus")
    vi.mocked(getRoomStatus).mockImplementation(actual.getRoomStatus)
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-11-17T06:59:00Z"))
    const todayLessons = [{ room: "ГУК-101", start_time: "10:00", end_time: "10:01" }]
    const view = render(<MapSidebar {...baseProps} todayLessons={todayLessons} />)

    try {
      expect(within(getRoomButton("ГУК-101")).getByText("sidebar.roomFree")).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(60_000))
      expect(within(getRoomButton("ГУК-101")).getByText(/sidebar.roomBusy/)).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(60_000))
      expect(within(getRoomButton("ГУК-101")).getByText("sidebar.roomFree")).toBeInTheDocument()
      expect(within(getRoomButton("ГУК-102")).getByText("sidebar.roomFree")).toBeInTheDocument()
    } finally {
      view.unmount()
      vi.mocked(getRoomStatus).mockImplementation(() => state.roomStatus)
      vi.useRealTimers()
    }
  })

  it("keeps the SSR, dependency, and sheet transition contracts explicit", () => {
    const setOverlayState = vi.fn()

    expect(getMobileSheetSafeAreaPadding()).toBe("env(safe-area-inset-bottom, 0px)")
    expect(getSnapPointMemoDeps()).toEqual([])
    expect(getOverlayEffectDeps(true, true, setOverlayState)).toEqual([true, true, setOverlayState])
    expect(getSnapToNearestDeps(160, 400, 680)).toEqual([160, 400, 680])
    expect(getDragMoveDeps()).toEqual([])
    expect(getInitialSheetReadyState()).toBe(false)
    expect(getSheetResetHeight(true, 400)).toBe(400)
    expect(getSheetResetHeight(false, 400)).toBeUndefined()
    expect(shouldApplySheetResetHeight(400)).toBe(true)
    expect(shouldApplySheetResetHeight(undefined)).toBe(false)
    const setSheetHeight = vi.fn()
    applySheetResetHeight(400, setSheetHeight)
    applySheetResetHeight(undefined, setSheetHeight)
    expect(setSheetHeight).toHaveBeenCalledTimes(1)
    expect(setSheetHeight).toHaveBeenCalledWith(400)
    expect(getScrollKey(BUILDING)).toBe("ГУК")
    expect(getScrollKey(undefined)).toBe("")
  })

  it("does not schedule an entrance timer without a building", () => {
    vi.useFakeTimers()
    const view = render(
      <MapSidebar {...baseProps} isMobile building={undefined} floor={undefined} />
    )
    // The minute clock remains active for live open-hours status, but it is
    // the only timer until a building starts the sheet entrance transition.
    expect(vi.getTimerCount()).toBe(1)

    view.rerender(<MapSidebar {...baseProps} isMobile />)
    expect(vi.getTimerCount()).toBe(2)
    act(() => vi.advanceTimersByTime(260))
    expect(screen.getByRole("dialog").querySelector(".overflow-y-auto")).toBeInTheDocument()
    expect(vi.getTimerCount()).toBe(1)

    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("uses the map translation namespace and exposes the desktop shell contract", () => {
    render(<MapSidebar {...baseProps} />)

    expect(mockUseTranslation).toHaveBeenCalledWith("map")
    const sidebar = document.querySelector(".map-sidebar-container") as HTMLElement
    expect(sidebar).toBeInTheDocument()
    expect(sidebar.style.backgroundColor).toBe("var(--map-sidebar-bg)")
    // A flat panel: a 1px subtle border instead of a drop shadow.
    expect(sidebar.style.boxShadow).toBe("")
    expect(sidebar).toHaveClass("border", "border-border-subtle")
    expectInlineStyle(sidebar, { maxHeight: "calc(100vh - 200px)" })
  })

  it("keeps mobile overlay state untouched unless an open mobile sheet exists", () => {
    const desktop = render(<MapSidebar {...baseProps} isMobile={false} />)
    expect(state.setOverlayState).not.toHaveBeenCalled()
    desktop.unmount()

    const closed = render(
      <MapSidebar {...baseProps} isMobile building={undefined} floor={undefined} />
    )
    expect(state.setOverlayState).not.toHaveBeenCalled()
    closed.unmount()

    const open = render(<MapSidebar {...baseProps} isMobile />)
    expect(state.setOverlayState).toHaveBeenCalledWith("map-sidebar", {
      scrollLocked: true,
      blurred: false,
    })

    open.rerender(<MapSidebar {...baseProps} isMobile building={undefined} floor={undefined} />)
    expect(state.setOverlayState).toHaveBeenLastCalledWith("map-sidebar", null)
  })

  it("passes the mobile focus-trap activation, close callback, and initial-focus policy", () => {
    const onClose = vi.fn()
    const { rerender } = render(<MapSidebar {...baseProps} isMobile onClose={onClose} />)

    let options = latestFocusTrapOptions()
    expect(options).toMatchObject({ active: true, initialFocus: false })
    expect(options?.onDeactivate).toBe(onClose)

    rerender(<MapSidebar {...baseProps} isMobile={false} onClose={onClose} />)
    options = latestFocusTrapOptions()
    expect(options?.active).toBe(false)

    rerender(
      <MapSidebar
        {...baseProps}
        isMobile
        onClose={onClose}
        building={undefined}
        floor={undefined}
      />
    )
    options = latestFocusTrapOptions()
    expect(options?.active).toBe(false)
  })

  it("renders deterministic initial mobile geometry and safe-area styles", () => {
    vi.useFakeTimers()
    const { baseElement } = render(<MapSidebar {...baseProps} isMobile />)
    const dialog = screen.getByRole("dialog")
    const handle = screen.getByRole("slider", { name: "sidebar.dragToResize" })
    const scrollArea = baseElement.querySelector(".scrollbar-hide") as HTMLElement

    expect(dialog.style.height).toBe("400px")
    expect(getMobileSheetSafeAreaPadding()).toBe("env(safe-area-inset-bottom, 0px)")
    expect(dialog.style.boxShadow).toBe("")
    expect(dialog).toHaveClass("flex", "flex-col", "border-t", "border-border-subtle", "shadow-xs")
    expect(handle).toHaveAttribute("aria-roledescription", "sidebar.dragHandleRole")
    expect(handle).toHaveAttribute("aria-valuemin", "100")
    expect(handle).toHaveAttribute("aria-valuemax", "720")
    expect(handle).toHaveAttribute("aria-valuenow", "400")
    expect(scrollArea).toHaveClass("flex-1", "min-h-0", "overflow-hidden", "scrollbar-hide")
    expect(scrollArea.style.height).toBe("")
    act(() => vi.advanceTimersByTime(260))
    expect(scrollArea).toHaveClass("overflow-y-auto")
  })

  it("requires pointer-down before drag movement or release and ends the drag after release", () => {
    const { unmount } = render(<MapSidebar {...baseProps} isMobile />)
    const handle = screen.getByRole("slider", { name: "sidebar.dragToResize" })
    const setPointerCapture = vi.fn()
    const releasePointerCapture = vi.fn()
    Object.defineProperty(handle, "setPointerCapture", {
      configurable: true,
      value: setPointerCapture,
    })
    Object.defineProperty(handle, "releasePointerCapture", {
      configurable: true,
      value: releasePointerCapture,
    })

    fireEvent.pointerMove(handle, { pointerId: 7, clientY: 600 })
    fireEvent.pointerUp(handle, { pointerId: 7, clientY: 600 })
    expect(handle).toHaveAttribute("aria-valuenow", "400")
    expect(releasePointerCapture).not.toHaveBeenCalled()

    fireEvent.pointerDown(handle, { pointerId: 7, clientY: 500 })
    fireEvent.pointerMove(handle, { pointerId: 7, clientY: 600 })
    expect(handle).toHaveAttribute("aria-valuenow", "300")
    fireEvent.pointerUp(handle, { pointerId: 7, clientY: 600 })
    expect(setPointerCapture).toHaveBeenCalledWith(7)
    expect(releasePointerCapture).toHaveBeenCalledWith(7)
    expect(handle).toHaveAttribute("aria-valuenow", "400")

    fireEvent.pointerMove(handle, { pointerId: 7, clientY: 300 })
    expect(handle).toHaveAttribute("aria-valuenow", "400")
    unmount()
  })

  it("refreshes the drag handler when the responsive mode changes", () => {
    const view = render(<MapSidebar {...baseProps} isMobile={false} />)
    view.rerender(<MapSidebar {...baseProps} isMobile />)
    const handle = screen.getByRole("slider", { name: "sidebar.dragToResize" })
    const setPointerCapture = vi.fn()
    const releasePointerCapture = vi.fn()
    Object.defineProperty(handle, "setPointerCapture", {
      configurable: true,
      value: setPointerCapture,
    })
    Object.defineProperty(handle, "releasePointerCapture", {
      configurable: true,
      value: releasePointerCapture,
    })

    fireEvent.pointerDown(handle, { pointerId: 9, clientY: 500 })
    fireEvent.pointerMove(handle, { pointerId: 9, clientY: 600 })
    expect(handle).toHaveAttribute("aria-valuenow", "300")
    fireEvent.pointerUp(handle, { pointerId: 9, clientY: 600 })
    expect(handle).toHaveAttribute("aria-valuenow", "400")
  })

  it("snaps a drag to the lower point on a midpoint and keeps the nearest point arithmetic", () => {
    const { baseElement } = render(<MapSidebar {...baseProps} isMobile />)
    const handle = screen.getByRole("slider", { name: "sidebar.dragToResize" })
    const setPointerCapture = vi.fn()
    const releasePointerCapture = vi.fn()
    Object.defineProperty(handle, "setPointerCapture", {
      configurable: true,
      value: setPointerCapture,
    })
    Object.defineProperty(handle, "releasePointerCapture", {
      configurable: true,
      value: releasePointerCapture,
    })

    // 280 is exactly halfway between the 160px and 400px snap points.
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 500 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 620 })
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 620 })
    expect(handle).toHaveAttribute("aria-valuenow", "160")

    // At the peek point, the nearest point must remain the peek point.
    fireEvent.pointerDown(handle, { pointerId: 2, clientY: 500 })
    fireEvent.pointerMove(handle, { pointerId: 2, clientY: 500 })
    fireEvent.pointerUp(handle, { pointerId: 2, clientY: 500 })
    expect(handle).toHaveAttribute("aria-valuenow", "160")
    expect(baseElement.querySelector('[aria-valuenow="160"]')).toBe(handle)
  })

  it("supports every bounded keyboard resize direction and ignores unknown keys", () => {
    const handle = render(<MapSidebar {...baseProps} isMobile />).getByRole("slider", {
      name: "sidebar.dragToResize",
    })

    fireEvent.keyDown(handle, { key: "ArrowDown" })
    expect(handle).toHaveAttribute("aria-valuenow", "160")
    fireEvent.keyDown(handle, { key: "ArrowUp" })
    expect(handle).toHaveAttribute("aria-valuenow", "400")
    fireEvent.keyDown(handle, { key: "ArrowRight" })
    expect(handle).toHaveAttribute("aria-valuenow", "680")
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(handle).toHaveAttribute("aria-valuenow", "400")
    // A second increase at the upper endpoint must remain bounded.
    fireEvent.keyDown(handle, { key: "ArrowRight" })
    expect(handle).toHaveAttribute("aria-valuenow", "680")
    fireEvent.keyDown(handle, { key: "ArrowRight" })
    expect(handle).toHaveAttribute("aria-valuenow", "680")
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(handle).toHaveAttribute("aria-valuenow", "400")
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(handle).toHaveAttribute("aria-valuenow", "160")
    fireEvent.keyDown(handle, { key: "PageUp" })
    expect(handle).toHaveAttribute("aria-valuenow", "400")
    fireEvent.keyDown(handle, { key: "PageDown" })
    expect(handle).toHaveAttribute("aria-valuenow", "160")
    fireEvent.keyDown(handle, { key: "ArrowDown" })
    expect(handle).toHaveAttribute("aria-valuenow", "160")
    fireEvent.keyDown(handle, { key: "ArrowUp" })
    expect(handle).toHaveAttribute("aria-valuenow", "400")
    fireEvent.keyDown(handle, { key: "Home" })
    expect(handle).toHaveAttribute("aria-valuenow", "160")
    fireEvent.keyDown(handle, { key: "End" })
    expect(handle).toHaveAttribute("aria-valuenow", "680")

    fireEvent.keyDown(handle, { key: "Escape" })
    expect(handle).toHaveAttribute("aria-valuenow", "680")
  })

  it("consumes resize keys only when they move the sheet", () => {
    const handle = render(<MapSidebar {...baseProps} isMobile />).getByRole("slider", {
      name: "sidebar.dragToResize",
    })

    expect(fireEvent.keyDown(handle, { key: "End" })).toBe(false)
    expect(fireEvent.keyDown(handle, { key: "ArrowUp" })).toBe(true)
    expect(fireEvent.keyDown(handle, { key: "Escape" })).toBe(true)
    expect(fireEvent.keyDown(handle, { key: "Home" })).toBe(false)
  })

  it("uses the lower keyboard snap point on an exact midpoint", () => {
    const handle = render(<MapSidebar {...baseProps} isMobile />).getByRole("slider", {
      name: "sidebar.dragToResize",
    })
    const setPointerCapture = vi.fn()
    const releasePointerCapture = vi.fn()
    Object.defineProperty(handle, "setPointerCapture", {
      configurable: true,
      value: setPointerCapture,
    })
    Object.defineProperty(handle, "releasePointerCapture", {
      configurable: true,
      value: releasePointerCapture,
    })

    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 500 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 620 })
    expect(handle).toHaveAttribute("aria-valuenow", "280")
    fireEvent.keyDown(handle, { key: "ArrowUp" })
    expect(handle).toHaveAttribute("aria-valuenow", "400")
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 620 })
  })

  it("does not cancel endpoint keyboard events that cannot change the sheet", () => {
    const handle = render(<MapSidebar {...baseProps} isMobile />).getByRole("slider", {
      name: "sidebar.dragToResize",
    })
    fireEvent.keyDown(handle, { key: "End" })
    const event = createEvent.keyDown(handle, { key: "End" })
    fireEvent(handle, event)
    expect(event.defaultPrevented).toBe(false)
  })

  it("resets mobile height and sheet readiness for each building and cleans up timers", () => {
    vi.useFakeTimers()
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout")
    const { rerender } = render(<MapSidebar {...baseProps} isMobile />)
    const handle = screen.getByRole("slider", { name: "sidebar.dragToResize" })
    const setPointerCapture = vi.fn()
    const releasePointerCapture = vi.fn()
    Object.defineProperty(handle, "setPointerCapture", {
      configurable: true,
      value: setPointerCapture,
    })
    Object.defineProperty(handle, "releasePointerCapture", {
      configurable: true,
      value: releasePointerCapture,
    })
    act(() => vi.advanceTimersByTime(260))

    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 500 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 740 })
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 740 })
    expect(handle).toHaveAttribute("aria-valuenow", "160")

    rerender(<MapSidebar {...baseProps} isMobile building={OTHER_BUILDING} />)
    expect(clearTimeoutSpy).toHaveBeenCalled()
    const dialog = screen.getByRole("dialog")
    const scrollArea = dialog.querySelector(".scrollbar-hide") as HTMLElement
    expect(dialog).toHaveAttribute("aria-labelledby")
    expect(dialog.style.height).toBe("400px")
    expect(scrollArea).toHaveClass("overflow-hidden")
    act(() => vi.advanceTimersByTime(260))
    expect(scrollArea).toHaveClass("overflow-y-auto")
  })

  it("renders active and inactive room semantics, names, and stable room actions", async () => {
    const user = userEvent.setup()
    const onRoomClick = vi.fn()
    const { rerender } = render(
      <MapSidebar {...baseProps} selectedRoom="ГУК-101" onRoomClick={onRoomClick} />
    )
    const activeRoom = getRoomButton("ГУК-101")
    const plainRoom = getRoomButton("ГУК-102")

    expect(activeRoom).toHaveClass("map-accent-tint-light", "flex", "items-center")
    expect(activeRoom.querySelector(".truncate")).toHaveTextContent("Большая аудитория")
    // Text uses the contrast-safe building colour, and the name the secondary grey on the tint.
    expectInlineStyle(activeRoom.querySelector(".font-medium"), { color: "var(--_bldg-text)" })
    expect(activeRoom.querySelector(".truncate")).toHaveClass("text-text-secondary")
    expect(plainRoom).not.toHaveClass("map-accent-tint-light")
    expect(plainRoom.querySelector(".truncate")).not.toBeInTheDocument()
    expectInlineStyleAbsent(plainRoom.querySelector(".font-medium"), {
      color: "var(--_bldg-text)",
    })

    await user.click(plainRoom)
    expect(onRoomClick).toHaveBeenCalledWith("ГУК-102")

    rerender(<MapSidebar {...baseProps} selectedRoom={null} onRoomClick={onRoomClick} />)
    expect(getRoomButton("ГУК-101")).not.toHaveClass("map-accent-tint-light")
  })

  it("greys the room name only while its row is not the selected one", () => {
    const { rerender } = render(<MapSidebar {...baseProps} selectedRoom={null} />)
    const idleName = getRoomButton("ГУК-101").querySelector(".truncate")

    expect(idleName).toHaveTextContent("Большая аудитория")
    expect(idleName).toHaveClass("text-[var(--text-tertiary)]")
    expect(idleName).not.toHaveClass("text-text-secondary")

    rerender(<MapSidebar {...baseProps} selectedRoom="ГУК-101" />)
    const selectedName = getRoomButton("ГУК-101").querySelector(".truncate")
    expect(selectedName).toHaveClass("text-text-secondary")
    expect(selectedName).not.toHaveClass("text-[var(--text-tertiary)]")
  })

  it("keeps the room list absent when a selected building has no floor", () => {
    render(<MapSidebar {...baseProps} floor={undefined} />)

    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(BUILDING.name)
    expect(screen.queryByText(/sidebar\.rooms/)).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /ГУК-101/ })).not.toBeInTheDocument()
  })

  it("renders free and busy status badges with exact copy and color contracts", () => {
    state.roomStatus = { status: "free" }
    const { rerender } = render(
      <MapSidebar {...baseProps} todayLessons={[{ room: "ГУК-101", start_time: "10:00" }]} />
    )
    const free = screen.getAllByText("sidebar.roomFree")[0]!
    expect(free).toHaveClass("bg-success-bg", "text-success-text")
    expect(free).not.toHaveAttribute("style")

    state.roomStatus = { status: "busy", busyUntil: "11:30" }
    rerender(
      <MapSidebar {...baseProps} todayLessons={[{ room: "ГУК-101", start_time: "10:00" }]} />
    )
    const busy = screen.getAllByText('sidebar.roomBusy:{"time":"11:30"}')[0]!
    expect(busy).toHaveClass("bg-error-bg", "text-error-text")
    expect(busy).not.toHaveAttribute("style")
  })

  it("renders selected-room details only for available optional name and capacity", () => {
    const { rerender } = render(<MapSidebar {...baseProps} selectedRoom="ГУК-101" />)
    const detail = document.querySelector(".rounded-lg.p-3") as HTMLElement
    expect(detail).toBeInTheDocument()
    expectInlineStyle(within(detail).getByText("ГУК-101"), { color: "var(--_bldg-text)" })
    expect(within(detail).getByText("Большая аудитория")).toBeInTheDocument()
    expect(within(detail).getByTestId("selected-room-name")).toHaveTextContent("Большая аудитория")
    expect(within(detail).getByText("roomTypes.lecture")).toBeInTheDocument()
    expect(within(detail).getByText("120")).toBeInTheDocument()
    expect(detail.querySelector("p.flex")).toHaveTextContent("120")

    rerender(<MapSidebar {...baseProps} selectedRoom="ГУК-102" />)
    const noOptionalDetail = document.querySelector(".rounded-lg.p-3") as HTMLElement
    expect(noOptionalDetail).toBeInTheDocument()
    expect(within(noOptionalDetail).queryByText("Большая аудитория")).not.toBeInTheDocument()
    expect(within(noOptionalDetail).queryByTestId("selected-room-name")).not.toBeInTheDocument()
    expect(noOptionalDetail.querySelector("p.flex")).not.toBeInTheDocument()
  })

  it("keeps the room-list heading interpolation and action geometry explicit", () => {
    render(<MapSidebar {...baseProps} />)

    expect(screen.getByText('sidebar.rooms — sidebar.roomCount:{"count":2}')).toBeInTheDocument()
    const roomButton = getRoomButton("ГУК-101")
    expect(roomButton).toHaveClass(
      "flex",
      "items-center",
      "justify-between",
      "gap-2",
      "px-3",
      "py-2",
      "rounded-lg",
      "text-left",
      "transition-colors",
      "text-xs",
      // A 44px touch target, like the floor buttons above the list.
      "min-h-[44px]"
    )
  })

  it("derives a contrast-safe text shade from the building colour for coloured text", () => {
    render(<MapSidebar {...baseProps} />)
    const scope = document.querySelector(".flex.flex-col.gap-4") as HTMLElement
    expect(scope.style.getPropertyValue("--_bldg-color")).toBe("#3b82f6")
    // Half building colour, half primary text: 4.5:1 on the surface and the
    // accent tints in both themes, where the raw identity colours are not.
    expect(scope.style.getPropertyValue("--_bldg-text")).toBe(
      "color-mix(in srgb, var(--_bldg-color) 50%, var(--text-primary))"
    )
  })

  it("renders placeholder/header colors and both open and closed hour styles", () => {
    const { rerender } = render(<MapSidebar {...baseProps} />)
    const placeholder = document.querySelector(".map-sidebar-photo-placeholder") as HTMLElement
    // A flat building-colour fill, not a gradient.
    expect(placeholder.style.backgroundColor).toBe("rgb(59, 130, 246)")
    expect(placeholder.style.backgroundImage).toBe("")
    const letter = document.querySelector(".font-semibold.text-lg") as HTMLElement
    // The letter tile uses the building's badge shade with white text, the
    // pairing tokenContrast.test.ts holds at 4.5:1; the identity colour is not.
    expectInlineBackground(letter, BUILDING_COLORS.ГУК.badgeVar, "background-color")
    expect(letter).toHaveClass("text-white")
    expect(letter.style.color).toBe("")

    const hourLabels = Array.from(document.querySelectorAll(".font-medium")).map((node) =>
      node.textContent?.trim()
    )
    expect(hourLabels).toEqual(
      expect.arrayContaining(["hours.weekday:", "hours.saturday:", "hours.sunday:"])
    )
    expect(screen.getByText("08:00–22:00")).toBeInTheDocument()
    expect(screen.getByText("09:00–20:00")).toBeInTheDocument()
    expect(screen.getByText("Закрыто")).toBeInTheDocument()
    expect(screen.getByText("sidebar.floor")).toBeInTheDocument()
    expect(screen.getByRole("radiogroup", { name: "floorPlan.selectFloor" })).toBeInTheDocument()

    const open = screen.getByText("hours.openNow")
    expect(open).toHaveClass("bg-success-bg", "text-success-text")

    state.open = false
    rerender(<MapSidebar {...baseProps} />)
    const closed = screen.getByText("hours.closedNow")
    expect(closed).toHaveClass("bg-error-bg", "text-error-text")
  })

  it("exposes floor radio selection, target sizes, and active/inactive colors", () => {
    render(<MapSidebar {...baseProps} selectedFloor={2} />)
    const floorOne = screen.getByRole("radio", { name: "1" })
    const floorTwo = screen.getByRole("radio", { name: "2" })

    expect(floorOne).toHaveAttribute("aria-checked", "false")
    expect(floorOne).toHaveAttribute("tabindex", "-1")
    expect(floorOne).not.toHaveClass("map-accent-tint-medium")
    expect(floorOne.className).toBe(
      "min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-xs font-medium transition-colors"
    )
    expectInlineStyle(floorOne, {
      backgroundColor: "var(--bg-surface-hover)",
      color: "var(--text-secondary)",
    })
    expect(floorOne).toHaveClass("min-h-[44px]", "min-w-[44px]")
    expect(floorTwo).toHaveAttribute("aria-checked", "true")
    expect(floorTwo).toHaveAttribute("tabindex", "0")
    expect(floorTwo).toHaveClass("map-accent-tint-medium")
    expect(floorTwo.className).toBe(
      "min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-xs font-medium transition-colors map-accent-tint-medium"
    )
    expectInlineStyle(floorTwo, { color: "var(--_bldg-text)" })
  })

  it("supports arrow, Home, and End keyboard navigation on the floor radiogroup", () => {
    const onFloorChange = vi.fn()
    render(<MapSidebar {...baseProps} selectedFloor={2} onFloorChange={onFloorChange} />)
    const floorOne = screen.getByRole("radio", { name: "1" })
    const floorTwo = screen.getByRole("radio", { name: "2" })

    floorTwo.focus()
    fireEvent.keyDown(floorTwo, { key: "ArrowRight" })
    expect(onFloorChange).toHaveBeenLastCalledWith(1)
    expect(floorOne).toHaveFocus()

    fireEvent.keyDown(floorOne, { key: "ArrowDown" })
    expect(onFloorChange).toHaveBeenLastCalledWith(2)
    expect(floorTwo).toHaveFocus()

    fireEvent.keyDown(floorTwo, { key: "ArrowLeft" })
    expect(onFloorChange).toHaveBeenLastCalledWith(1)
    expect(floorOne).toHaveFocus()

    fireEvent.keyDown(floorOne, { key: "ArrowUp" })
    expect(onFloorChange).toHaveBeenLastCalledWith(2)
    expect(floorTwo).toHaveFocus()

    fireEvent.keyDown(floorTwo, { key: "Home" })
    expect(onFloorChange).toHaveBeenLastCalledWith(1)
    expect(floorOne).toHaveFocus()

    fireEvent.keyDown(floorOne, { key: "End" })
    expect(onFloorChange).toHaveBeenLastCalledWith(2)
    expect(floorTwo).toHaveFocus()

    onFloorChange.mockClear()
    fireEvent.keyDown(floorTwo, { key: "Enter" })
    expect(onFloorChange).not.toHaveBeenCalled()
  })

  it("keeps the mobile sheet scroll area dimensions and classes stable", () => {
    const { baseElement } = render(<MapSidebar {...baseProps} isMobile />)
    const dialog = screen.getByRole("dialog")
    const scrollArea = baseElement.querySelector(".scrollbar-hide") as HTMLElement

    expect(dialog).toHaveAttribute("aria-modal", "true")
    expect(dialog).toHaveAttribute("aria-labelledby")
    expect(dialog).toHaveAttribute("aria-describedby")
    expect(dialog).toHaveClass("flex", "flex-col")
    expect(scrollArea.className).toContain("flex-1")
    expect(scrollArea.className).toContain("min-h-0")
    expect(scrollArea.className).toContain("overflow-hidden")
    expect(scrollArea.className).toContain("scrollbar-hide")
    expect(scrollArea.style.height).toBe("")
  })
})
