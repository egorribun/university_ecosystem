import {
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  lazy,
  Suspense,
} from "react"
import { useTranslation } from "react-i18next"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useURLState } from "@/hooks/useURLState"
import { logError } from "@/app/logger"
import { breakpoints } from "@/theme/tokens"
import { Button } from "@/components/ui/Button"
import { MapHeader } from "@/components/map/MapHeader"
import { MapSidebar } from "@/components/map/MapSidebar"
import { MapSearchBar } from "@/components/map/MapSearchBar"
import { MapCategoryFilter } from "@/components/map/MapCategoryFilter"
import { useNextLesson } from "@/hooks/useNextLesson"
import { useScheduleData } from "@/hooks/useScheduleData"
import { useMapWeather } from "@/hooks/useMapWeather"
import { useTimeOfDay } from "@/hooks/useTimeOfDay"
import { useSeason } from "@/hooks/useSeason"
import { useMapEvents } from "@/hooks/useMapEvents"
import { useMapKeyboardShortcuts } from "@/hooks/useMapKeyboardShortcuts"
import { MapShortcutsOverlay } from "@/components/map/MapShortcutsOverlay"
import { MapWeatherBadge } from "@/components/map/MapWeatherBadge"
import {
  getCampusBuildings,
  type BuildingId,
  type MapCategory,
  type CampusBuilding,
} from "@/data/campusBuildings"
import {
  parseMapViewport,
  serializeMapViewport,
  type MapSearch,
  type MapViewport,
} from "@/features/map/schema"
import { isSameMapViewportSearch } from "@/features/map/viewportSearch"
import { WidgetErrorBoundary } from "@/components/error"
import FadeSection from "@/components/motion/FadeSection"
import type { MapRef } from "react-map-gl/maplibre"
import { loadMapLibre } from "@/features/map/loadMapLibre"

/* ── Reactive dark mode detection ── */
function subscribeToDarkMode(cb: () => void) {
  const mq = window.matchMedia("(prefers-color-scheme: dark)")
  mq.addEventListener("change", cb)
  const observer = new MutationObserver(cb)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
  return () => {
    mq.removeEventListener("change", cb)
    observer.disconnect()
  }
}
function getIsDark() {
  return document.documentElement.classList.contains("dark")
}
const SERVER_SNAPSHOT = false

/* ── Focus handed to the map viewport when the map replaces its placeholder ── */
const MAP_FOCUS_OPTIONS: FocusOptions = { preventScroll: true }
// A press activates the map before the browser's own mouse focus, so this focus
// is scripted with nothing focused before it, and Chrome would draw the
// keyboard focus ring for it. A press is not keyboard navigation.
const POINTER_MAP_FOCUS_OPTIONS: FocusOptions = { ...MAP_FOCUS_OPTIONS, focusVisible: false }

/**
 * MapFeature — central orchestrator for the campus map page.
 * Single view mode: MapLibre GL 3D map.
 * Wave 101: removed isometric SVG + floor plan modes.
 */
export function MapFeature() {
  const { t, i18n } = useTranslation("map")
  const isNarrow = useMediaQuery(`(max-width: ${breakpoints.content})`)
  const isDark = useSyncExternalStore(subscribeToDarkMode, getIsDark, () => SERVER_SNAPSHOT)
  const timePeriod = useTimeOfDay()
  const season = useSeason()
  // Preserve identity during this mount; reopening can retry a rejected load.
  const [MapLibreMapComponent] = useState(() => lazy(loadMapLibre))

  /* ── Campus data ── */
  const buildings = useMemo(
    () => getCampusBuildings(i18n.resolvedLanguage ?? i18n.language),
    [i18n.resolvedLanguage, i18n.language]
  )

  /* ── View state ── */
  const [selectedBuilding, setSelectedBuilding] = useState<BuildingId | null>(null)
  const [selectedFloor, setSelectedFloor] = useState<number>(1)
  const [selectedRoom, setSelectedRoom] = useState<string | null>(null)
  const [activeCategory, setActiveCategory] = useState<MapCategory>("all")
  const [showShortcuts, setShowShortcuts] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)

  /* ── Schedule integration ── */
  const nextLessonInfo = useNextLesson()
  const { todayLessons } = useScheduleData()

  /* ── Events on map ── */
  const { events: mapEvents, hasMoreEvents, isLoadingMoreEvents, loadMoreEvents } = useMapEvents()

  /* ── Weather ── */
  const { data: weatherData } = useMapWeather()

  /* ── MapLibre GL map ref ── */
  const mapLibreRef = useRef<MapRef | null>(null)
  const mapViewportRef = useRef<HTMLDivElement | null>(null)
  const [mapReady, setMapReady] = useState(false)
  const mapPlaceholderRef = useRef<HTMLButtonElement | null>(null)
  const restoreMapFocusRef = useRef<FocusOptions | null>(null)
  const activateMap = useCallback((preserveFocus = false, byPointer = false) => {
    let focusOptions: FocusOptions | null = null
    if (preserveFocus || document.activeElement === mapPlaceholderRef.current) {
      focusOptions = byPointer ? POINTER_MAP_FOCUS_OPTIONS : MAP_FOCUS_OPTIONS
    }
    restoreMapFocusRef.current = focusOptions
    setMapReady(true)
  }, [])

  useEffect(() => {
    const focusOptions = restoreMapFocusRef.current
    if (!mapReady || !focusOptions) return
    restoreMapFocusRef.current = null
    mapViewportRef.current?.focus(focusOptions)
  }, [mapReady])

  /* ── URL-state sync (Wave 120 SW5 — Item #2) ──
     Reads ?z/lat/lng/p/b on mount → if all five present + valid, MapLibreMap
     uses URL viewport instead of cinematic intro. On every map.moveend,
     debounced ~500ms, URL is updated. Pattern matches Events / Activity /
     News URL-state from Wave 112 SW3 (FIX-77-03 viewTransition: false +
     replace: true via useURLState).
  */
  const { params: urlParams, setParams: setUrlParams } = useURLState<MapSearch>()
  // useState with init function latches the FIRST URL viewport on mount —
  // subsequent URL writes from our own onMoveEnd don't trigger MapLibreMap
  // re-init. React Compiler forbids ref access during render (RC-78-01
  // pattern), so useState is the right tool here, not useRef.
  const [latchedInitialViewport] = useState<MapViewport | null>(() => parseMapViewport(urlParams))

  const moveEndDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const setUrlParamsRef = useRef(setUrlParams)
  const urlParamsRef = useRef(urlParams)

  useEffect(() => {
    setUrlParamsRef.current = setUrlParams
  }, [setUrlParams])

  useEffect(() => {
    urlParamsRef.current = urlParams
  }, [urlParams])

  useEffect(
    () => () => {
      if (moveEndDebounceRef.current !== null) clearTimeout(moveEndDebounceRef.current)
    },
    []
  )

  const handleMapMoveEnd = useCallback(
    (state: {
      zoom: number
      latitude: number
      longitude: number
      pitch: number
      bearing: number
    }) => {
      if (moveEndDebounceRef.current !== null) clearTimeout(moveEndDebounceRef.current)
      const viewport = serializeMapViewport(state)
      moveEndDebounceRef.current = setTimeout(() => {
        moveEndDebounceRef.current = null
        // The map reports its unchanged URL viewport after the initial resize.
        // Writing it again is a same-location navigation, which the router
        // runs as a reload with its default view transition (it ignores
        // `viewTransition: false` there); the transition overlay then takes
        // the next wheel or pinch away from the map.
        if (isSameMapViewportSearch(urlParamsRef.current, viewport)) return
        setUrlParamsRef.current(viewport)
      }, 500)
    },
    []
  )

  /* ── Building selection ── */
  const handleBuildingClick = useCallback(
    (letter: BuildingId) => {
      activateMap()
      setSelectedBuilding(letter)
      setSelectedFloor(1)
      setSelectedRoom(null)
    },
    [activateMap]
  )

  const handleFloorChange = useCallback((floor: number) => {
    setSelectedFloor(floor)
    setSelectedRoom(null)
  }, [])

  const handleRoomClick = useCallback((roomId: string) => {
    setSelectedRoom(roomId)
  }, [])

  const handleCloseSidebar = useCallback(() => {
    setSelectedBuilding(null)
    setSelectedFloor(1)
    setSelectedRoom(null)
  }, [])

  /* ── Navigate to a specific room (from search or schedule) ── */
  const navigateToRoom = useCallback(
    (letter: BuildingId, floor: number, roomId: string) => {
      activateMap()
      setSelectedBuilding(letter)
      setSelectedFloor(floor)
      setSelectedRoom(roomId)
    },
    [activateMap]
  )

  /* ── Escape key → close sidebar ── */
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (!e.defaultPrevented && e.key === "Escape" && selectedBuilding) {
        handleCloseSidebar()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [selectedBuilding, handleCloseSidebar])

  /* ── Keyboard shortcuts ── */
  const handleToggleFullscreen = useCallback(() => {
    // The map viewport card goes fullscreen (the same element MapControls
    // resolves through `data-map-fullscreen-root`).
    const container = mapViewportRef.current
    if (!container?.isConnected) return
    if (!document.fullscreenElement) {
      container.requestFullscreen().catch(logError)
    } else {
      document.exitFullscreen().catch(logError)
    }
  }, [])

  useMapKeyboardShortcuts({
    onSelectBuilding: handleBuildingClick,
    onToggleFullscreen: handleToggleFullscreen,
    onFocusSearch: () => searchInputRef.current?.focus(),
    onToggleShortcuts: () => setShowShortcuts((prev) => !prev),
  })

  /* ── Selected building/floor data ── */
  const currentBuilding: CampusBuilding | undefined = useMemo(
    () => buildings.find((b) => b.letter === selectedBuilding),
    [buildings, selectedBuilding]
  )

  const currentFloor = useMemo(
    () => currentBuilding?.floors.find((f) => f.floor === selectedFloor),
    [currentBuilding, selectedFloor]
  )

  return (
    <div
      className="map-theme relative w-full text-text-primary py-6 sm:py-8 md:py-10 px-4 sm:px-6 md:px-10 lg:px-14 overflow-x-clip"
      data-weather={weatherData?.condition}
      data-time-period={timePeriod}
      data-season={season}
    >
      <div className="relative">
        <MapHeader />
        <MapWeatherBadge />

        <FadeSection delay="100ms" className="flex flex-col sm:flex-row gap-3 mb-4">
          <div className="flex-1 min-w-0 sm:min-w-[240px] sm:max-w-md">
            <MapSearchBar
              buildings={buildings}
              onSelectBuilding={handleBuildingClick}
              onSelectRoom={navigateToRoom}
              searchInputRef={searchInputRef}
            />
          </div>
          <div className="flex-1 min-w-0 overflow-x-auto">
            <MapCategoryFilter active={activeCategory} onChange={setActiveCategory} />
          </div>
        </FadeSection>

        {/* Map viewport + sidebar layout */}
        <FadeSection delay="140ms">
          <div className={`flex gap-4 ${!isNarrow && currentBuilding ? "flex-row" : "flex-col"}`}>
            <div
              ref={mapViewportRef}
              className="map-viewport relative min-w-0 flex-1 overflow-hidden rounded-xl border border-border-subtle bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              data-map-fullscreen-root=""
              role="region"
              aria-label={t("campusMap.ariaLabel")}
              tabIndex={-1}
              onPointerDown={() => activateMap(!mapReady, true)}
            >
              <WidgetErrorBoundary
                widgetName="MapLibreGL"
                showFallback
                fallback={
                  <div className="h-full min-h-[inherit] flex items-center justify-center text-text-secondary text-sm">
                    {t("campusMap.loadError")}
                  </div>
                }
              >
                {mapReady ? (
                  <Suspense
                    fallback={
                      <div className="h-full min-h-[inherit] flex items-center justify-center">
                        <div className="animate-pulse rounded-full border border-border-subtle bg-surface px-2.5 py-1 text-xs font-medium text-text-secondary">
                          {t("campusMap.loading")}
                        </div>
                      </div>
                    }
                  >
                    <MapLibreMapComponent
                      selectedBuilding={selectedBuilding}
                      activeCategory={activeCategory}
                      highlightedBuilding={nextLessonInfo?.building ?? null}
                      onSelectBuilding={handleBuildingClick}
                      onDeselectBuilding={handleCloseSidebar}
                      mapRef={mapLibreRef}
                      isDark={isDark}
                      timePeriod={timePeriod}
                      weatherCondition={weatherData?.condition}
                      mapEvents={mapEvents}
                      urlInitialViewport={latchedInitialViewport}
                      onMapMoveEnd={handleMapMoveEnd}
                    />
                  </Suspense>
                ) : (
                  <button
                    type="button"
                    data-testid="map-activation-placeholder"
                    ref={mapPlaceholderRef}
                    className="absolute inset-0 flex min-h-[inherit] cursor-pointer items-center justify-center p-6 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
                    aria-label={t("campusMap.interactiveHint")}
                    onFocus={() => activateMap(true)}
                    onClick={() => activateMap(true)}
                  >
                    <span className="rounded-full border border-border-subtle bg-surface px-2.5 py-1 text-xs font-medium text-text-secondary">
                      {t("campusMap.interactiveHint")}
                    </span>
                  </button>
                )}
              </WidgetErrorBoundary>
            </div>

            {/* Sidebar — desktop: inline panel, mobile: bottom sheet */}
            {currentBuilding && (
              <MapSidebar
                building={currentBuilding}
                floor={currentFloor}
                selectedFloor={selectedFloor}
                selectedRoom={selectedRoom}
                onFloorChange={handleFloorChange}
                onRoomClick={handleRoomClick}
                onClose={handleCloseSidebar}
                isMobile={isNarrow}
                todayLessons={todayLessons}
              />
            )}
          </div>
          {hasMoreEvents ? (
            <div className="mt-4 flex justify-center">
              <Button
                variant="outline"
                size="sm"
                type="button"
                loading={isLoadingMoreEvents}
                onClick={loadMoreEvents}
              >
                {t("common:buttons.loadMore")}
              </Button>
            </div>
          ) : null}
        </FadeSection>
      </div>

      {/* Keyboard shortcuts overlay */}
      <MapShortcutsOverlay open={showShortcuts} onClose={() => setShowShortcuts(false)} />
    </div>
  )
}
