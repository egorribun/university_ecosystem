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
import { deriveNextLessonInfo } from "@/hooks/useNextLesson"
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
import { findMapPlace, placeViewport, type MapPlace } from "@/features/map/place"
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

/**
 * MapFeature — central orchestrator for the campus map page.
 * Single view mode: MapLibre GL 3D map.
 * Removed isometric SVG + floor plan modes.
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
  const { nextLesson, timeLeftShort, todayLessons, isOwnGroupSelected } = useScheduleData()
  const nextLessonInfo = useMemo(
    () => deriveNextLessonInfo(nextLesson, timeLeftShort, isOwnGroupSelected),
    [nextLesson, timeLeftShort, isOwnGroupSelected]
  )

  /* ── Events on map ── */
  const {
    events: mapEvents,
    hasMoreEvents,
    isLoadingMoreEvents,
    isError: isEventsError,
    isFetchNextPageError,
    loadMoreEvents,
    refetch: refetchEvents,
  } = useMapEvents()

  /* ── Weather ── */
  const { data: weatherData } = useMapWeather()

  /* ── MapLibre GL map ref ── */
  const mapLibreRef = useRef<MapRef | null>(null)
  const mapViewportRef = useRef<HTMLDivElement | null>(null)

  /* ── URL-state sync (— Item #2) ──
     Reads ?z/lat/lng/p/b on mount → if all five present + valid, MapLibreMap
     uses URL viewport instead of the campus intro. On every map.moveend,
     debounced ~500ms, URL is updated. Pattern matches Events / Activity /
     News URL-state (viewTransition: false +
     replace: true via useURLState).
  */
  const { params: urlParams, setParams: setUrlParams } = useURLState<MapSearch>()
  // useState with init function latches the FIRST URL viewport on mount
  // subsequent URL writes from our own onMoveEnd don't trigger MapLibreMap
  // re-init. React Compiler forbids ref access during render (
  // pattern), so useState is the right tool here, not useRef.
  // Without a URL viewport, a map opened on a place starts there.
  const [latchedInitialViewport] = useState<MapViewport | null>(() => {
    const viewport = parseMapViewport(urlParams)
    if (viewport) return viewport
    const place = urlParams.place ? findMapPlace(buildings, urlParams.place) : null
    return place ? placeViewport(place) : null
  })

  /* ── A place opened from the search dialog (?place=) ── */
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [appliedPlace, setAppliedPlace] = useState<string>()
  const [requestedPlace, setRequestedPlace] = useState<MapPlace | null>(null)
  if (urlParams.place !== appliedPlace) {
    setAppliedPlace(urlParams.place)
    const place = urlParams.place ? findMapPlace(buildings, urlParams.place) : null
    if (place) {
      // A category filter could hide the marker of the requested building.
      setActiveCategory("all")
      // A new object every time: asking again for the place on show pans back to it.
      setRequestedPlace(place)
      if (place.kind === "poi") {
        setSelectedBuilding(null)
      } else {
        setSelectedBuilding(place.building)
        setSelectedFloor(place.floor)
        setSelectedRoom(place.room)
      }
    }
  }
  useEffect(() => {
    if (urlParams.place !== undefined) setUrlParams({ place: undefined })
  }, [urlParams.place, setUrlParams])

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

  /* ── Fullscreen overlay isolation ── */
  const isViewportFullscreen = useCallback(
    () =>
      document.fullscreenElement !== null && document.fullscreenElement === mapViewportRef.current,
    []
  )

  useEffect(() => {
    const onFullscreenChange = () => {
      const fullscreen = isViewportFullscreen()
      setIsFullscreen(fullscreen)
      if (fullscreen) {
        setShowShortcuts(false)
      }
    }
    document.addEventListener("fullscreenchange", onFullscreenChange)
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange)
  }, [isViewportFullscreen])

  /* ── Building selection ── */
  const ensureBuildingVisible = useCallback(
    (letter: BuildingId) => {
      setActiveCategory((prev) => {
        if (prev === "all") return prev
        const building = buildings.find((b) => b.letter === letter)
        return building && !building.tags.includes(prev) ? "all" : prev
      })
    },
    [buildings]
  )

  const handleBuildingClick = useCallback(
    (letter: BuildingId) => {
      ensureBuildingVisible(letter)
      setSelectedBuilding(letter)
      setSelectedFloor(1)
      setSelectedRoom(null)
    },
    [ensureBuildingVisible]
  )

  const handleFloorChange = useCallback((floor: number) => {
    setSelectedFloor(floor)
    setSelectedRoom(null)
  }, [])

  const handleRoomClick = useCallback((roomId: string) => {
    setSelectedRoom(roomId)
  }, [])

  // Floor and room only render inside the sidebar, and every path that selects a
  // building sets them first, so closing needs to clear the building alone.
  const handleCloseSidebar = useCallback(() => {
    setSelectedBuilding(null)
  }, [])

  /* ── Navigate to a specific room (from search or schedule) ── */
  const navigateToRoom = useCallback(
    (letter: BuildingId, floor: number, roomId: string) => {
      ensureBuildingVisible(letter)
      setSelectedBuilding(letter)
      setSelectedFloor(floor)
      setSelectedRoom(roomId)
    },
    [ensureBuildingVisible]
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
    onFocusSearch: () => {
      if (!isViewportFullscreen()) searchInputRef.current?.focus()
    },
    onToggleShortcuts: () => {
      if (!isViewportFullscreen()) setShowShortcuts((prev) => !prev)
    },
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

        {/* The search keeps the PageHeader search widths (16rem, 18rem from lg) so
            its placeholder and clear button fit; the chips take the rest. */}
        <FadeSection className="flex flex-col sm:flex-row gap-3 mb-4">
          <div className="w-full sm:w-64 sm:shrink-0 lg:w-72">
            <MapSearchBar
              buildings={buildings}
              onSelectBuilding={handleBuildingClick}
              onSelectRoom={navigateToRoom}
              searchInputRef={searchInputRef}
            />
          </div>
          <div className="flex-1 min-w-0">
            <MapCategoryFilter active={activeCategory} onChange={setActiveCategory} />
          </div>
        </FadeSection>

        {/* Map viewport + sidebar layout */}
        <FadeSection>
          <div className={`flex gap-4 ${!isNarrow && currentBuilding ? "flex-row" : "flex-col"}`}>
            {/* Content-box sizing: the .map-viewport min-height sizes the map area and
                the 1px border sits outside it. The in-flow map inherits that min-height
                and the loading state is absolute, so both give the same outer height.
                Fullscreen drops the card's corners and border: they would frame
                the screen edge with the backdrop showing through. */}
            <div
              ref={mapViewportRef}
              className="map-viewport relative box-content min-w-0 flex-1 overflow-hidden rounded-xl border border-border-subtle bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand [&:fullscreen]:rounded-none [&:fullscreen]:border-0"
              data-map-fullscreen-root=""
              role="region"
              aria-label={t("campusMap.ariaLabel")}
              tabIndex={-1}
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
                {/* The map loads as soon as the page opens. Until its lazy MapLibre
                    chunk is ready, this placeholder is only a loading state. */}
                <Suspense
                  fallback={
                    <div
                      data-testid="map-loading-placeholder"
                      className="absolute inset-0 flex min-h-[inherit] items-center justify-center p-6"
                      role="status"
                      aria-busy="true"
                    >
                      <span className="animate-pulse rounded-full border border-border-subtle bg-surface px-2.5 py-1 text-xs font-medium text-text-secondary motion-reduce:animate-none">
                        {t("campusMap.loading")}
                      </span>
                    </div>
                  }
                >
                  <MapLibreMapComponent
                    selectedBuilding={selectedBuilding}
                    suppressBuildingPopup={isNarrow && !isFullscreen}
                    requestedPlace={requestedPlace}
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
              </WidgetErrorBoundary>
            </div>

            {/* Sidebar — desktop: inline panel, mobile: bottom sheet */}
            {currentBuilding && !isFullscreen && (
              <MapSidebar
                building={currentBuilding}
                floor={currentFloor}
                selectedFloor={selectedFloor}
                selectedRoom={selectedRoom}
                onFloorChange={handleFloorChange}
                onRoomClick={handleRoomClick}
                onClose={handleCloseSidebar}
                isMobile={isNarrow}
                todayLessons={isOwnGroupSelected ? todayLessons : undefined}
              />
            )}
          </div>
          {isEventsError || isFetchNextPageError ? (
            <div
              role="alert"
              className="mt-4 flex items-center gap-3 rounded-lg border border-border-subtle bg-error-bg px-4 py-3 text-sm text-error-text"
            >
              <span>
                {isFetchNextPageError ? t("events.loadMoreError") : t("events.loadError")}
              </span>
              <Button
                variant="outline"
                size="sm"
                type="button"
                className="ml-auto min-h-11 shrink-0"
                onClick={isFetchNextPageError ? loadMoreEvents : refetchEvents}
              >
                {t("events.retry")}
              </Button>
            </div>
          ) : null}
          {!isFetchNextPageError && hasMoreEvents ? (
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
