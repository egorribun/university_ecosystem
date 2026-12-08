import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react"
import { useTranslation } from "react-i18next"
import { X, Clock, MapPin, Users, ChevronRight } from "lucide-react"
import {
  BUILDING_COLORS,
  type CampusBuilding,
  type CampusRoom,
  type BuildingFloor,
} from "@/data/campusBuildings"
import { isOpenNow } from "@/utils/buildingHours"
import { getPrimaryIcon } from "@/utils/buildingCategoryIcons"
import { getRoomStatus } from "@/utils/roomStatus"
import { useAppShell } from "@/contexts/AppShellContext"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { useMinuteClock } from "@/hooks/useMinuteClock"
import { BodyPortal } from "@/components/ui/BodyPortal"
import useFocusTrap from "@/hooks/useFocusTrap"

interface TodayLesson {
  room?: string | null
  start_time?: string | null
  end_time?: string | null
}

interface MapSidebarProps {
  building: CampusBuilding | undefined
  floor: BuildingFloor | undefined
  selectedFloor: number
  selectedRoom: string | null
  onFloorChange: (floor: number) => void
  onRoomClick: (roomId: string) => void
  onClose: () => void
  isMobile: boolean
  todayLessons?: TodayLesson[]
}

type OverlaySetter = (id: string, state: { scrollLocked: boolean; blurred: boolean } | null) => void

export function getViewportHeight(): number {
  return typeof window === "undefined" ? 800 : window.innerHeight
}

/** Safe-area fallback used by the mobile sheet on notched devices. */
export function getMobileSheetSafeAreaPadding(): string {
  return "env(safe-area-inset-bottom, 0px)"
}

/** Stable dependency contracts are named so they can be audited independently. */
export function getSnapPointMemoDeps(): readonly unknown[] {
  return []
}

export function getOverlayEffectDeps(
  isMobile: boolean,
  isOpen: boolean,
  setOverlayState: OverlaySetter
): readonly unknown[] {
  return [isMobile, isOpen, setOverlayState]
}

export function getSnapToNearestDeps(
  snapPeek: number,
  snapHalf: number,
  snapFull: number
): readonly unknown[] {
  return [snapPeek, snapHalf, snapFull]
}

export function getDragMoveDeps(): readonly unknown[] {
  return []
}

export function getInitialSheetReadyState(): boolean {
  return false
}

export function getSheetResetHeight(isMobile: boolean, snapHalf: number): number | undefined {
  return isMobile ? clampSheetHeight(snapHalf, getViewportHeight()) : undefined
}

export function shouldApplySheetResetHeight(
  resetHeight: number | undefined
): resetHeight is number {
  return resetHeight !== undefined
}

/** Apply a mobile sheet reset only when the responsive height was derived. */
export function applySheetResetHeight(
  resetHeight: number | undefined,
  setSheetHeight: (height: number) => void
): void {
  if (shouldApplySheetResetHeight(resetHeight)) setSheetHeight(resetHeight)
}

export function getScrollKey(building: CampusBuilding | undefined): string {
  return building?.letter ?? ""
}

/**
 * Keep the initial mobile sheet geometry as a named, SSR-safe contract.  The
 * entrance effect may reset the height when a building changes, but the first
 * render still needs a deterministic viewport-relative value for hydration and
 * for consumers that render the sheet outside the browser.
 */
export function getInitialSheetHeight(): number {
  const viewportHeight = getViewportHeight()
  return clampSheetHeight(viewportHeight * 0.5, viewportHeight)
}

interface SheetSnapPoints {
  peek: number
  half: number
  full: number
  ordered: number[]
}

function getSheetHeightBounds(viewportHeight: number): { min: number; max: number } {
  const max = Math.max(0, viewportHeight * 0.9)
  return { min: Math.min(100, max), max }
}

function clampSheetHeight(height: number, viewportHeight: number): number {
  const bounds = getSheetHeightBounds(viewportHeight)
  return Math.max(bounds.min, Math.min(height, bounds.max))
}

function getSheetSnapPoints(viewportHeight: number): SheetSnapPoints {
  const peek = clampSheetHeight(160, viewportHeight)
  const half = clampSheetHeight(viewportHeight * 0.5, viewportHeight)
  const full = clampSheetHeight(viewportHeight * 0.85, viewportHeight)
  return {
    peek,
    half,
    full,
    ordered: [...new Set([peek, half, full])].sort((left, right) => left - right),
  }
}

/**
 * MapSidebar — building/room info panel with integrated floor selector.
 * Desktop: inline panel (no overlay). Mobile: bottom sheet.
 * Wave 101: FloorSelector integrated (was separate component for SVG mode).
 */
export function MapSidebar({
  building,
  floor,
  selectedFloor,
  selectedRoom,
  onFloorChange,
  onRoomClick,
  onClose,
  isMobile,
  todayLessons,
}: MapSidebarProps) {
  const { t } = useTranslation("map")
  const { setOverlayState } = useAppShell()
  const campusTimeZone = useCampusTimezone()
  const minuteClock = useMinuteClock()
  const isOpen = !!building
  const isBuildingOpenNow = building
    ? isOpenNow(building.hours, new Date(minuteClock), campusTimeZone)
    : false
  const sidebarTitleId = useId()
  const sidebarDescriptionId = useId()

  /* ── Bottom sheet drag state (mobile only) ── */
  const [sheetHeight, setSheetHeight] = useState(getInitialSheetHeight)
  const [viewportHeight, setViewportHeight] = useState(getViewportHeight)
  /** Scroll locked during entrance animation — prevents focus-trap auto-scroll */
  const [sheetReady, setSheetReady] = useState(getInitialSheetReadyState)
  const dragStartY = useRef(0)
  const dragStartH = useRef(0)
  const isDragging = useRef(false)
  const previousViewportHeight = useRef(viewportHeight)
  const snapPoints = useMemo(() => getSheetSnapPoints(viewportHeight), [viewportHeight])
  const sheetBounds = getSheetHeightBounds(viewportHeight)

  useEffect(() => {
    const updateViewportHeight = () => setViewportHeight(getViewportHeight())
    window.addEventListener("resize", updateViewportHeight)
    return () => window.removeEventListener("resize", updateViewportHeight)
  }, [])

  useEffect(() => {
    const previous = previousViewportHeight.current
    previousViewportHeight.current = viewportHeight
    if (previous === viewportHeight) return
    if (viewportHeight <= 0) {
      setSheetHeight(0)
      return
    }
    if (previous <= 0) {
      setSheetHeight(getSheetSnapPoints(viewportHeight).half)
      return
    }

    const oldSnapPoints = getSheetSnapPoints(previous)
    setSheetHeight((currentHeight) => {
      const closestSnap = (
        [
          { name: "peek", height: oldSnapPoints.peek },
          { name: "half", height: oldSnapPoints.half },
          { name: "full", height: oldSnapPoints.full },
        ] as const
      ).reduce((best, current) =>
        Math.abs(current.height - currentHeight) < Math.abs(best.height - currentHeight)
          ? current
          : best
      )
      if (Math.abs(closestSnap.height - currentHeight) <= 1) {
        return snapPoints[closestSnap.name]
      }
      return clampSheetHeight((currentHeight / previous) * viewportHeight, viewportHeight)
    })
  }, [snapPoints, viewportHeight])

  /* ── Body scroll lock for mobile sheet ── */
  useEffect(() => {
    if (!isMobile || !isOpen) return
    setOverlayState("map-sidebar", { scrollLocked: true, blurred: false })
    return () => setOverlayState("map-sidebar", null)
  }, [isMobile, isOpen, setOverlayState])

  /* ── Focus trap for mobile sheet ── */
  const sheetRef = useFocusTrap<HTMLDivElement>({
    active: isMobile && isOpen,
    onDeactivate: onClose,
    // FIX-110-sidebar: `false` prevents auto-focus on the first tabbable element,
    // which would cause the browser to scroll the overflow container to bring a
    // deep floor/room button into view — hiding the top content (photo, header).
    initialFocus: false,
  })

  const snapToNearest = useCallback(() => {
    const closest = snapPoints.ordered.reduce((prev, curr) =>
      Math.abs(curr - sheetHeight) < Math.abs(prev - sheetHeight) ? curr : prev
    )
    setSheetHeight(closest)
  }, [sheetHeight, snapPoints])

  /** setPointerCapture ensures reliable tracking even when pointer escapes the handle (CQ-110-02) */
  const handleDragStart = useCallback(
    (e: React.PointerEvent) => {
      isDragging.current = true
      dragStartY.current = e.clientY
      dragStartH.current = sheetHeight
      ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
    },
    [sheetHeight]
  )

  /** Keyboard equivalent of the touch drag handle for WCAG 2.2 Target Size/Keyboard access. */
  const handleResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const snaps = snapPoints.ordered
      const nearestIndex = snaps.reduce(
        (best, current, index) =>
          Math.abs(current - sheetHeight) < Math.abs(snaps[best]! - sheetHeight) ? index : best,
        0
      )

      let nextIndex: number | undefined
      if (e.key === "ArrowUp" || e.key === "ArrowRight" || e.key === "PageUp") {
        nextIndex = Math.min(nearestIndex + 1, snaps.length - 1)
      } else if (e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "PageDown") {
        nextIndex = Math.max(nearestIndex - 1, 0)
      } else if (e.key === "Home") {
        nextIndex = 0
      } else if (e.key === "End") {
        nextIndex = snaps.length - 1
      }

      if (nextIndex === undefined || nextIndex === nearestIndex) return
      e.preventDefault()
      setSheetHeight(snaps[nextIndex]!)
    },
    [sheetHeight, snapPoints]
  )

  const handleDragMove = useCallback(
    (clientY: number) => {
      if (!isMobile || !isDragging.current) return
      const dy = dragStartY.current - clientY
      const viewH = getViewportHeight()
      const newH = clampSheetHeight(dragStartH.current + dy, viewH)
      setSheetHeight(newH)
    },
    [isMobile]
  )

  const handleDragEnd = useCallback(
    (e: React.PointerEvent) => {
      if (!isDragging.current) return
      isDragging.current = false
      try {
        ;(e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId)
      } catch {
        // Ignore NotFoundError if pointer capture was already released.
      }
      snapToNearest()
    },
    [snapToNearest]
  )

  /**
   * FIX-109-10: Fresh scroll key forces React to remount the scroll container
   * when building changes. This guarantees scrollTop=0 on the new DOM element,
   * regardless of focus trap, browser scroll restoration, or content layout.
   * A `key` change is the only approach that reliably beats all timing issues.
   */
  const scrollKey = getScrollKey(building)

  // Reset height + unlock scroll after CSS animation completes
  useEffect(() => {
    if (!building) {
      setSheetReady(getInitialSheetReadyState())
      return
    }
    const resetHeight = getSheetResetHeight(isMobile, getViewportHeight() * 0.5)
    applySheetResetHeight(resetHeight, setSheetHeight)
    setSheetReady(getInitialSheetReadyState())
    // Enable scroll AFTER CSS @keyframes entrance (350ms)
    // Enable scroll AFTER CSS map-sheet-enter animation (250ms) + paint buffer
    function enableSheetScrolling() {
      setSheetReady(true)
    }
    const id = setTimeout(enableSheetScrolling, 260)
    function cancelSheetEntranceTimer() {
      clearTimeout(id)
    }
    return cancelSheetEntranceTimer
  }, [building, isMobile])

  const selectedRoomData: CampusRoom | undefined = floor?.rooms.find((r) => r.id === selectedRoom)

  /** Memoized room list items — avoids re-rendering all buttons on unrelated state changes (PERF-109-03). */
  const roomListItems = useMemo(() => {
    if (!floor || !building) return null
    return floor.rooms.map((room) => {
      const isActive = selectedRoom === room.id
      const status =
        todayLessons && campusTimeZone
          ? getRoomStatus(room.id, todayLessons, campusTimeZone, new Date(minuteClock))
          : null
      return (
        <button
          key={room.id}
          type="button"
          onClick={() => onRoomClick(room.id)}
          className={`flex min-h-[44px] items-center justify-between gap-2 px-3 py-2 rounded-lg text-left transition-colors text-xs${isActive ? " map-accent-tint-light" : ""}`}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className="font-medium"
              style={isActive ? { color: "var(--_bldg-text)" } : undefined}
            >
              {room.id}
            </span>
            {room.name && (
              // The tertiary grey falls under 4.5:1 on the selected row's tint.
              <span
                className={`truncate ${isActive ? "text-text-secondary" : "text-[var(--text-tertiary)]"}`}
              >
                {room.name}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {status && (
              <span
                className={`whitespace-nowrap rounded-full px-1.5 py-0.5 text-[9px] font-medium ${
                  status.status === "free"
                    ? "bg-success-bg text-success-text"
                    : "bg-error-bg text-error-text"
                }`}
              >
                {status.status === "free"
                  ? t("sidebar.roomFree")
                  : t("sidebar.roomBusy", { time: status.busyUntil })}
              </span>
            )}
            <ChevronRight className="h-3 w-3 text-[var(--text-tertiary)] opacity-50" />
          </div>
        </button>
      )
    })
  }, [floor, building, selectedRoom, todayLessons, campusTimeZone, minuteClock, t, onRoomClick])

  if (!isOpen) return null

  const BuildingIcon = getPrimaryIcon(building.tags)

  /* ── Content ── */
  const content = (
    <div
      className="flex flex-col gap-4 p-4 sm:p-5"
      style={
        {
          "--_bldg-color": building.colorHex,
          // Text in the building colour: half-mixed with the theme's primary
          // text so it keeps 4.5:1 on the surface and on the accent tints in
          // both themes; the raw identity colours drop to 2:1 (amber, light).
          "--_bldg-text": "color-mix(in srgb, var(--_bldg-color) 50%, var(--text-primary))",
        } as CSSProperties
      }
    >
      {/* Building photo / placeholder */}
      {building.photo ? (
        <img
          src={building.photo}
          alt={building.name}
          className="map-sidebar-photo"
          loading="lazy"
        />
      ) : (
        <div
          className="map-sidebar-photo-placeholder"
          style={{ backgroundColor: building.colorHex }}
        >
          <BuildingIcon size={40} strokeWidth={1.5} />
        </div>
      )}

      {/* Building header */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          {/* The darker badge shade keeps white text at 4.5:1 in both themes
              (tokenContrast.test.ts); the identity colour itself is too light. */}
          <div
            className="flex items-center justify-center h-10 w-10 rounded-lg font-semibold text-lg text-white"
            style={{ backgroundColor: BUILDING_COLORS[building.letter].badgeVar }}
          >
            {building.letter}
          </div>
          <div>
            {/* Wave 121 polish: h3 → h2 — sidebar is a page sub-region under the
                /map h1, no intermediate h2 exists. Lighthouse 13 heading-order
                audit catches the h1 → h3 skip; chrome-devtools live-axe didn't.
                Page heading sequence is now h1 (MapHeader) → h2 (this) →
                downstream h3 in InstallPrompt (when visible). */}
            <h2 id={sidebarTitleId} className="font-semibold text-sm text-text-primary">
              {building.name}
            </h2>
            <p className="text-xs text-[var(--text-tertiary)] flex items-center gap-1 mt-0.5">
              <MapPin className="h-3 w-3 shrink-0" />
              {building.address}
            </p>
          </div>
        </div>
        {/* Also on the phone sheet: it is a modal dialog, and touch and
            screen-reader users have no Escape key to leave it. */}
        <button
          type="button"
          onClick={onClose}
          className="map-control-btn min-h-[44px] min-w-[44px] shrink-0 flex items-center justify-center rounded-lg"
          aria-label={t("sidebar.close")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Description */}
      <p id={sidebarDescriptionId} className="text-xs text-[var(--text-secondary)] leading-relaxed">
        {building.description}
      </p>

      {/* Hours — structured Пн-Пт / Сб / Вс */}
      <div className="flex flex-col gap-1 text-xs">
        <div className="flex items-center gap-1.5 mb-1">
          <Clock className="h-3.5 w-3.5 text-(--map-accent-icon)" />
          {isBuildingOpenNow !== null && (
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                isBuildingOpenNow
                  ? "bg-success-bg text-success-text"
                  : "bg-error-bg text-error-text"
              }`}
            >
              {isBuildingOpenNow ? t("hours.openNow") : t("hours.closedNow")}
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[var(--text-secondary)]">
          <span>
            <span className="font-medium">{t("hours.weekday")}:</span> {building.hours.weekday}
          </span>
          <span>
            <span className="font-medium">{t("hours.saturday")}:</span> {building.hours.saturday}
          </span>
          <span>
            <span className="font-medium">{t("hours.sunday")}:</span> {building.hours.sunday}
          </span>
        </div>
      </div>

      {/* Amenities */}
      {building.amenities.length > 0 && (
        <div className="map-amenities">
          <p className="mb-1.5 text-xs font-medium text-text-secondary">{t("sidebar.amenities")}</p>
          <div className="flex flex-wrap gap-1.5">
            {building.amenities.map((a) => (
              <span
                key={a}
                className="rounded-full border border-border-subtle bg-surface-hover px-2 py-0.5 text-[10px] text-text-secondary"
              >
                {a}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Floor selector — replaces deleted FloorSelector.tsx (Wave 101) */}
      {building.floors.length > 1 && (
        <div>
          <p className="mb-2 text-xs font-medium text-text-secondary">{t("sidebar.floor")}</p>
          <div
            role="radiogroup"
            aria-label={t("floorPlan.selectFloor")}
            className="flex flex-wrap gap-1.5"
          >
            {building.floors.map(({ floor: flNum }, index) => {
              const isActive = selectedFloor === flNum
              return (
                <button
                  key={flNum}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => onFloorChange(flNum)}
                  onKeyDown={(event) => {
                    const floors = building.floors
                    let nextIndex: number | null = null
                    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                      nextIndex = (index + 1) % floors.length
                    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                      nextIndex = (index - 1 + floors.length) % floors.length
                    } else if (event.key === "Home") {
                      nextIndex = 0
                    } else if (event.key === "End") {
                      nextIndex = floors.length - 1
                    }
                    if (nextIndex === null) return
                    event.preventDefault()
                    onFloorChange(floors[nextIndex]!.floor)
                    const radios =
                      event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>(
                        '[role="radio"]'
                      )
                    radios[nextIndex]!.focus()
                  }}
                  className={`min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-xs font-medium transition-colors${isActive ? " map-accent-tint-medium" : ""}`}
                  style={{
                    backgroundColor: isActive ? undefined : "var(--bg-surface-hover)",
                    color: isActive ? "var(--_bldg-text)" : "var(--text-secondary)",
                  }}
                >
                  {flNum}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Selected room detail */}
      {selectedRoomData && (
        <div className="rounded-lg border border-border-subtle bg-surface p-3">
          <div className="flex items-center justify-between">
            <div>
              <p className="font-semibold text-sm" style={{ color: "var(--_bldg-text)" }}>
                {selectedRoomData.id}
              </p>
              {selectedRoomData.name && (
                <p
                  data-testid="selected-room-name"
                  className="text-xs text-[var(--text-secondary)] mt-0.5"
                >
                  {selectedRoomData.name}
                </p>
              )}
            </div>
            <div className="text-right text-xs text-[var(--text-tertiary)]">
              <p>{t(`roomTypes.${selectedRoomData.type}`)}</p>
              {selectedRoomData.capacity && (
                <p className="flex items-center gap-1 mt-0.5">
                  <Users className="h-3 w-3" />
                  {selectedRoomData.capacity}
                </p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Room list — memoized via roomListItems (PERF-109-03) */}
      {roomListItems ? (
        <div>
          <p className="mb-2 text-xs font-medium text-text-secondary">
            {t("sidebar.rooms")} — {t("sidebar.roomCount", { count: floor!.rooms.length })}
          </p>
          <div className="flex flex-col gap-1">{roomListItems}</div>
        </div>
      ) : null}
    </div>
  )

  /* ── Mobile bottom sheet ──
     A viewport sheet, not part of the map's box: it is portalled to <body> with
     the page's `.map-theme` tokens (see BodyPortal). z-overlay lifts it over the
     bottom navigation (z-navbar) and keeps it under modal dialogs such as the
     shortcuts help. */
  if (isMobile) {
    return (
      <BodyPortal className="map-theme">
        <div
          key={scrollKey}
          ref={sheetRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={sidebarTitleId}
          aria-describedby={sidebarDescriptionId}
          className="fixed inset-x-0 bottom-0 z-overlay flex flex-col rounded-t-xl border-t border-border-subtle bg-[var(--map-sidebar-bg)] shadow-xs map-sheet-slide-up"
          style={{
            height: `${sheetHeight}px`,
            paddingBottom: getMobileSheetSafeAreaPadding(),
          }}
        >
          {/* Drag handle */}
          <div
            aria-roledescription={t("sidebar.dragHandleRole")}
            aria-label={t("sidebar.dragToResize")}
            role="slider"
            tabIndex={0}
            aria-orientation="vertical"
            aria-valuemin={Math.round(sheetBounds.min)}
            aria-valuemax={Math.round(sheetBounds.max)}
            aria-valuenow={Math.round(sheetHeight)}
            className="flex min-h-[44px] shrink-0 justify-center py-3 cursor-grab active:cursor-grabbing touch-none"
            onPointerDown={handleDragStart}
            onPointerMove={(e) => handleDragMove(e.clientY)}
            onPointerUp={handleDragEnd}
            onPointerCancel={handleDragEnd}
            onKeyDown={handleResizeKeyDown}
          >
            <div className="w-10 h-1 rounded-full bg-[var(--text-tertiary)] opacity-30" />
          </div>
          <div
            className={`flex-1 min-h-0 ${sheetReady ? "overflow-y-auto" : "overflow-hidden"} scrollbar-hide`}
          >
            {content}
          </div>
        </div>
      </BodyPortal>
    )
  }

  /* ── Desktop slide-over ── */
  return (
    <div
      key={scrollKey}
      className="map-sidebar-container w-80 lg:w-96 shrink-0 overflow-y-auto rounded-xl border border-border-subtle scrollbar-hide map-sidebar-fade-in"
      style={{
        backgroundColor: "var(--map-sidebar-bg)",
        maxHeight: "calc(100vh - 200px)",
      }}
    >
      {content}
    </div>
  )
}
