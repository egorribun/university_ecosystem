/**
 * MapLibreMap.tsx — Premium geographic map with MapLibre GL + OpenFreeMap.
 *
 * WebGL-powered: 3D buildings (generic + custom campus colors), sky, fog,
 * walking paths, a campus fly-in intro, premium markers.
 *
 * Leaflet → MapLibre; — premium visual masterpiece.
 * Reduced-motion, sky dedup, extrusion fix, timeout cleanup, POI perf.
 */

import { useState, useEffect, useMemo, useRef, useCallback, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Map, Layer, useMap } from "react-map-gl/maplibre"
import type { MapRef, LayerProps } from "react-map-gl/maplibre"
import { useTranslation } from "react-i18next"
import {
  CAMPUS_AREA_BOUNDS,
  CAMPUS_COORDINATES,
  CAMPUS_DETAIL_ZOOM,
  CAMPUS_MIN_ZOOM,
} from "@/constants/campus"
import { getCampusBuildings, type BuildingId, type MapCategory } from "@/data/campusBuildings"
import { CAMPUS_POIS } from "@/data/campusPOI"
import type { MapPlace } from "@/features/map/place"
import type { MapViewport } from "@/features/map/schema"
import { BuildingMarker } from "./BuildingMarker"
import { POIMarker } from "./POIMarker"
import { MapControls } from "./MapControls"
import { WeatherParticles } from "./WeatherParticles"
import { EventMarker } from "./EventMarker"
import type { WeatherCondition } from "@/utils/weatherCodes"
import type { MapEvent } from "@/hooks/useMapEvents"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { isLowPowerDevice } from "@/utils/deviceCapabilities"
import { motion } from "@/theme/tokens"
import {
  layoutCollocatedMarkerOffsets,
  type MapMarkerLayoutItem,
} from "@/features/map/markerCollocationLayout"
import "maplibre-gl/dist/maplibre-gl.css"

/* ── Canvas density ── */
/** High-DPR phones render the WebGL canvas at up to 2x; denser canvases cost
 *  proportionally more per frame (2.6x phones about 1.7x) for no visible gain. */
export const MAX_MAP_PIXEL_RATIO = 2

/** Device pixel ratio for the map canvas, capped at MAX_MAP_PIXEL_RATIO. */
export const getMapPixelRatio = (devicePixelRatio: number | undefined): number => {
  const ratio =
    typeof devicePixelRatio === "number" &&
    Number.isFinite(devicePixelRatio) &&
    devicePixelRatio > 0
      ? devicePixelRatio
      : 1
  return Math.min(ratio, MAX_MAP_PIXEL_RATIO)
}

/* ── Campus intro ── */
/** The view every visit settles on: the campus at marker-detail zoom, tilted. */
const CAMPUS_VIEW = {
  longitude: CAMPUS_COORDINATES.lon,
  latitude: CAMPUS_COORDINATES.lat,
  zoom: CAMPUS_DETAIL_ZOOM,
  pitch: 45,
  bearing: 0,
} as const

/** Where the intro starts: the same centre zoomed out as far as the map goes,
 *  seen from above. */
const CAMPUS_INTRO_START_VIEW = {
  longitude: CAMPUS_COORDINATES.lon,
  latitude: CAMPUS_COORDINATES.lat,
  zoom: CAMPUS_MIN_ZOOM,
  pitch: 0,
  bearing: -20,
} as const

/** The campus area as MapLibre bounds, [west, south, east, north]: the camera
 *  cannot be panned out of it. */
const CAMPUS_MAX_BOUNDS: [number, number, number, number] = [
  CAMPUS_AREA_BOUNDS.west,
  CAMPUS_AREA_BOUNDS.south,
  CAMPUS_AREA_BOUNDS.east,
  CAMPUS_AREA_BOUNDS.north,
]

/** The fly-in lasts one hero motion token (1.2 s). */
export const CAMPUS_INTRO_DURATION_MS = motion.durationHero * 1000

export interface CampusIntroConditions {
  /** A complete viewport restored from the URL (`?z/lat/lng/p/b`). */
  hasUrlViewport: boolean
  prefersReducedMotion: boolean
  /** An explicit constrained-device signal (see `isLowPowerDevice`). */
  lowPowerDevice: boolean
}

/**
 * Whether this page visit plays the campus fly-in. It is decided once, when the
 * map mounts; a gesture or a building selection before the map has loaded still
 * cancels it. The intro is decorative work on top of MapLibre's WebGL and style
 * bootstrap, so reduced-motion users and constrained devices start at the campus
 * view instead, and a restored URL viewport is kept as it is.
 */
export function shouldPlayCampusIntro({
  hasUrlViewport,
  prefersReducedMotion,
  lowPowerDevice,
}: CampusIntroConditions): boolean {
  return !hasUrlViewport && !prefersReducedMotion && !lowPowerDevice
}

/* ── Tile styles ── */
const STYLE_LIGHT = "https://tiles.openfreemap.org/styles/bright"
const STYLE_DARK = "https://tiles.openfreemap.org/styles/dark"

/**
 * Generic 3D buildings from vector tiles (warm neutral, surrounding).
 * NOTE: MapLibre GL paint properties are WebGL-based — they cannot read CSS
 * custom properties. Hex values here are intentional, with token equivalents
 * documented in comments for design system traceability.
 */
const isPopupOrBodyFocused = (activeEl: Element | null) =>
  activeEl === null || activeEl === document.body || Boolean(activeEl.closest(".maplibregl-popup"))

const GENERIC_BUILDINGS_LAYER: LayerProps = {
  id: "3d-buildings-generic",
  type: "fill-extrusion" as const,
  source: "openmaptiles",
  "source-layer": "building",
  minzoom: 15,
  paint: {
    "fill-extrusion-color": [
      "interpolate",
      ["linear"],
      ["get", "render_height"],
      0,
      "#d6d3d1", // --color-stone-300
      50,
      "#a8a29e", // --color-stone-400
      100,
      "#78716c", // --color-stone-500
    ],
    "fill-extrusion-height": [
      "interpolate",
      ["linear"],
      ["zoom"],
      15,
      0,
      16,
      ["get", "render_height"],
    ],
    // render_min_height used directly — minzoom: 15 already gates visibility
    "fill-extrusion-base": ["get", "render_min_height"],
    "fill-extrusion-opacity": 0.5,
  },
}

/**
 * Sky/fog configuration — MapLibre GL doesn't support CSS variables in paint
 * properties, so hex values are used with token equivalents documented.
 * Period-aware sky colors (dawn=warm, dusk=orange, night=graphite).
 * Day presets are scene colors (a sky, not UI chrome); the night preset also
 * backs dark mode, so it uses the warm graphite ramp of the dark theme.
 */
type TimePeriod = "dawn" | "morning" | "afternoon" | "dusk" | "night"

const SKY_PRESETS: Record<TimePeriod, { sky: string; horizon: string; fog: string }> = {
  dawn: { sky: "#fbbf24", horizon: "#fca5a5", fog: "#fef3c7" }, // warm amber-pink sunrise
  morning: { sky: "#87ceeb", horizon: "#f0f4ff", fog: "#e8edf5" }, // default bright blue
  afternoon: { sky: "#87ceeb", horizon: "#f0f4ff", fog: "#e8edf5" }, // same as morning
  dusk: { sky: "#f59e0b", horizon: "#a78bfa", fog: "#fde68a" }, // orange-violet sunset
  night: { sky: "#100f0e", horizon: "#1a1917", fog: "#1a1917" }, // --color-graphite-950 / -900
}

function getSkyConfig(isDark: boolean, period?: TimePeriod) {
  // Dark mode always uses the graphite night sky regardless of period
  const preset = isDark ? SKY_PRESETS.night : SKY_PRESETS[period ?? "afternoon"]
  return {
    "sky-color": preset.sky,
    "sky-horizon-blend": 0.3,
    "horizon-color": preset.horizon,
    "horizon-fog-blend": 0.8,
    "fog-color": preset.fog,
    "fog-ground-blend": 0.5,
  }
}

/**
 * Renders its children over the map imagery and under every marker and popup.
 * MapLibre appends each marker after its canvas in one container, so a host
 * right after the canvas is painted between them in document order. Render it
 * inside `<Map>`, which provides the map.
 */
function MapImageryOverlay({ children }: { children: ReactNode }) {
  const { current: map } = useMap()
  const [host] = useState(() => {
    const element = document.createElement("div")
    element.className = "map-imagery-overlay"
    return element
  })

  useIsomorphicLayoutEffect(() => {
    const canvas = map?.getCanvas()
    if (!canvas) return
    canvas.after(host)
    return () => host.remove()
  }, [map, host])

  return createPortal(children, host)
}

interface MapLibreMapProps {
  selectedBuilding: BuildingId | null
  /** A place asked for from outside the map; a new object asks again. */
  requestedPlace?: MapPlace | null
  activeCategory: MapCategory
  highlightedBuilding: BuildingId | null
  onSelectBuilding: (letter: BuildingId) => void
  onDeselectBuilding: () => void
  mapRef?: React.MutableRefObject<MapRef | null>
  isDark?: boolean
  timePeriod?: TimePeriod
  weatherCondition?: WeatherCondition
  mapEvents?: MapEvent[]
  /** Restored viewport from URL `?z/lat/lng/p/b` (parsed
   *  upstream by MapFeature). When non-null, skips the campus intro
   *  and starts straight at this viewport. */
  urlInitialViewport?: MapViewport | null
  /** Fires after pan/zoom/rotate/pitch settle. MapFeature
   *  debounces the URL write (~500ms) so rapid panning doesn't spam history. */
  onMapMoveEnd?: (state: {
    zoom: number
    latitude: number
    longitude: number
    pitch: number
    bearing: number
  }) => void
  /** Prevents building popups from opening when another view displays building details. */
  suppressBuildingPopup?: boolean
}

export function MapLibreMapComponent({
  selectedBuilding,
  requestedPlace = null,
  activeCategory,
  highlightedBuilding,
  onSelectBuilding,
  onDeselectBuilding,
  mapRef,
  isDark = false,
  timePeriod,
  weatherCondition,
  mapEvents,
  urlInitialViewport,
  onMapMoveEnd,
  suppressBuildingPopup = false,
}: MapLibreMapProps) {
  const { t, i18n } = useTranslation("map")
  const [playIntro] = useState(() =>
    shouldPlayCampusIntro({
      hasUrlViewport: !!urlInitialViewport,
      prefersReducedMotion:
        typeof window !== "undefined" && typeof window.matchMedia === "function"
          ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
          : false,
      lowPowerDevice: isLowPowerDevice(),
    })
  )
  /** True until the intro has started or something cancelled it. */
  const introPendingRef = useRef(playIntro)
  const resizedMapInstancesRef = useRef(new WeakSet<ReturnType<MapRef["getMap"]>>())
  /** Single active popup — only one marker popup open at a time. */
  const [activePopupId, setActivePopupId] = useState<string | null>(null)
  const popupTriggerRef = useRef<{ id: string; element: HTMLElement } | null>(null)
  const pendingEscapeFocusRef = useRef<{ id: string; element: HTMLElement } | null>(null)
  const openPopup = useCallback((id: string) => {
    pendingEscapeFocusRef.current = null
    popupTriggerRef.current =
      document.activeElement instanceof HTMLElement ? { id, element: document.activeElement } : null
    setActivePopupId(id)
  }, [])
  const closePopup = useCallback(() => {
    pendingEscapeFocusRef.current = null
    popupTriggerRef.current = null
    setActivePopupId(null)
  }, [])
  const closePopupFromControl = useCallback((id: string) => {
    pendingEscapeFocusRef.current = null
    const trigger = popupTriggerRef.current
    popupTriggerRef.current = null
    setActivePopupId(null)
    if (
      isPopupOrBodyFocused(document.activeElement) &&
      trigger?.id === id &&
      trigger.element.isConnected
    ) {
      trigger.element.focus()
    }
  }, [])
  const [prevSelectedBuilding, setPrevSelectedBuilding] = useState(selectedBuilding)
  if (selectedBuilding !== prevSelectedBuilding) {
    setPrevSelectedBuilding(selectedBuilding)
    const selectedPopupId = selectedBuilding ? `bldg-${selectedBuilding}` : null
    if (
      activePopupId !== null &&
      activePopupId !== selectedPopupId &&
      (selectedPopupId !== null || activePopupId.startsWith("bldg-"))
    ) {
      setActivePopupId(null)
    }
  }
  const [openedPlace, setOpenedPlace] = useState<MapPlace | null>(null)
  if (requestedPlace !== openedPlace) {
    setOpenedPlace(requestedPlace)
    if (requestedPlace?.kind === "poi") setActivePopupId(`poi-${requestedPlace.id}`)
  }
  const [mapReady, setMapReady] = useState(false)
  // pixelRatio is a MapLibre init option, so read it once when the map mounts.
  // A server render has no devicePixelRatio, which getMapPixelRatio maps to 1.
  const [mapPixelRatio] = useState(() => getMapPixelRatio(globalThis.devicePixelRatio))
  /** Latches when URL sync should fire. Programmatic moves
   *  during the campus intro (or building easeTo before any user input) must
   *  NOT write to URL — only user-initiated panning/zooming should. After
   *  the first user-initiated move, all subsequent moves (including
   *  programmatic easeTo for building selection) sync to URL since they
   *  represent user intent. */
  const enableUrlSyncRef = useRef(!!urlInitialViewport)

  const buildings = useMemo(
    () => getCampusBuildings(i18n.resolvedLanguage ?? i18n.language),
    [i18n.resolvedLanguage, i18n.language]
  )

  const filteredBuildings = useMemo(() => {
    if (activeCategory === "all") return buildings
    return buildings.filter((b) => b.tags.includes(activeCategory))
  }, [buildings, activeCategory])

  if (
    activePopupId?.startsWith("bldg-") &&
    (suppressBuildingPopup || !filteredBuildings.some((b) => `bldg-${b.letter}` === activePopupId))
  ) {
    setActivePopupId(null)
  }

  /* ── Gentle pan to selected building or POI (no zoom/pitch jump) ── */
  const panTo = useCallback(
    (coords: [number, number] | undefined) => {
      if (!coords || !mapRef?.current) return

      // A selection is user intent: an intro that has not started yet must not
      // take the camera away from the selected place afterwards.
      introPendingRef.current = false
      const prefersReducedMotion =
        typeof window.matchMedia === "function"
          ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
          : false
      mapRef.current.easeTo({
        center: [coords[1], coords[0]],
        duration: prefersReducedMotion ? 0 : 600,
      })
    },
    [mapRef]
  )

  useEffect(() => {
    popupTriggerRef.current = null
    pendingEscapeFocusRef.current = null
  }, [requestedPlace])

  useEffect(() => {
    if (activePopupId !== null) return
    popupTriggerRef.current = null
    const pending = pendingEscapeFocusRef.current
    pendingEscapeFocusRef.current = null
    if (
      selectedBuilding === null &&
      pending &&
      pending.element.isConnected &&
      isPopupOrBodyFocused(document.activeElement)
    ) {
      pending.element.focus()
    }
  }, [activePopupId, selectedBuilding])

  useEffect(() => {
    panTo(buildings.find((b) => b.letter === selectedBuilding)?.geoCoords)
  }, [selectedBuilding, buildings, panTo])

  useEffect(() => {
    panTo(requestedPlace?.coords)
  }, [requestedPlace, panTo])

  /* ── Close open popup on Escape ── */
  useEffect(() => {
    if (activePopupId === null) return
    const isBuildingPopup = activePopupId.startsWith("bldg-")
    const handle = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return
      const target = e.target
      if (
        target instanceof Element &&
        target.closest('dialog, [role="dialog"], [role="alertdialog"]')
      ) {
        return
      }
      const activeEl = document.activeElement
      const fromPopup =
        (activeEl instanceof Element && Boolean(activeEl.closest(".maplibregl-popup"))) ||
        (target instanceof Element && Boolean(target.closest(".maplibregl-popup")))
      const trigger = popupTriggerRef.current
      if (!isBuildingPopup) {
        e.preventDefault()
        popupTriggerRef.current = null
        setActivePopupId(null)
      }
      if (fromPopup && trigger?.id === activePopupId) {
        if (isBuildingPopup) {
          pendingEscapeFocusRef.current = trigger
        } else if (trigger.element.isConnected) {
          popupTriggerRef.current = null
          trigger.element.focus()
        }
      }
    }
    const handleWindow = (e: KeyboardEvent) => {
      if (e.target === e.currentTarget) handle(e)
    }
    document.addEventListener("keydown", handle)
    window.addEventListener("keydown", handleWindow)
    return () => {
      document.removeEventListener("keydown", handle)
      window.removeEventListener("keydown", handleWindow)
    }
  }, [activePopupId])

  /* ── POI data — hardcoded campus POIs (Overpass integration removed) ── */

  /** Event counts per building — used for indicator badges on markers. */
  const eventCountByBuilding = useMemo(() => {
    const counts: Record<string, number> = {}
    if (mapEvents) {
      for (const evt of mapEvents) {
        counts[evt.buildingId] = (counts[evt.buildingId] ?? 0) + 1
      }
    }
    return counts
  }, [mapEvents])

  /* ── Marker placement ──
     Every marker is glued to its coordinate: MapLibre moves it with the map in
     the same frame as the camera. Offsets come from the marker data only, so a
     pan, zoom or camera animation never repositions a marker relative to the
     map; only markers that share one coordinate sit beside each other. */
  const layoutMarkers = useMemo<readonly MapMarkerLayoutItem[]>(
    () => [
      ...buildings.map((building) => ({
        id: `building-${building.letter}`,
        latitude: building.geoCoords[0],
        longitude: building.geoCoords[1],
        width: 44,
        height: 50,
        anchor: "bottom" as const,
      })),
      ...CAMPUS_POIS.map((poi) => ({
        id: `poi-${poi.id}`,
        latitude: poi.coords[0],
        longitude: poi.coords[1],
        width: 44,
        height: 44,
        anchor: "center" as const,
      })),
      ...(mapEvents ?? []).map((event) => ({
        id: `event-${event.id}`,
        latitude: event.geoCoords[0],
        longitude: event.geoCoords[1],
        width: 44,
        height: 45,
        anchor: "bottom" as const,
      })),
    ],
    [buildings, mapEvents]
  )

  const markerOffsets = useMemo(() => layoutCollocatedMarkerOffsets(layoutMarkers), [layoutMarkers])

  const mapStyle = isDark ? STYLE_DARK : STYLE_LIGHT

  /**
   * Campus intro + sky/fog + canvas resize — all in one rAF polling loop.
   *
   * WHY NOT onLoad: MapLibre GL's `load` is a one-shot event. In React 18
   * StrictMode, the component mounts twice: the `load` event can fire during
   * the brief unmount gap between mounts, and the second mount's onLoad prop
   * never receives it. Polling via rAF avoids this entirely — it checks
   * map.loaded() every frame until true, regardless of event timing.
   *
   * Handles all cases:
   * - Fresh load: polls ~1-3s until the style and tiles are ready → intro
   * - StrictMode remount: map already loaded from first mount → runs on first frame
   * - Navigation back: a fresh, fully-owned instance restores the URL viewport
   *
   * The map is intentionally not placed in react-map-gl's global reuse pool:
   * unmount must release WebGL workers/listeners instead of retaining them.
   */
  useEffect(() => {
    let raf = 0
    let cancelled = false
    let applied = false
    let polls = 0
    const MAX_READY_POLLS = 600
    let subscribedMap: ReturnType<NonNullable<MapRef["getMap"]>> | null = null
    let loadHandler: (() => void) | null = null

    const onReady = (map: NonNullable<ReturnType<NonNullable<MapRef["getMap"]>>>) => {
      if (cancelled || applied) return

      // Keep the initial canvas resize, but do not interrupt gestures when a
      // theme or time-of-day change reruns this readiness effect.
      if (!resizedMapInstancesRef.current.has(map)) {
        map.resize()
        resizedMapInstancesRef.current.add(map)
      }

      applied = true
      setMapReady(true)
      if (subscribedMap && loadHandler && typeof subscribedMap.off === "function") {
        subscribedMap.off("load", loadHandler)
        subscribedMap = null
        loadHandler = null
      }

      // Sky/fog atmosphere
      map.setSky(getSkyConfig(isDark, timePeriod))

      // Campus intro — at most once per visit, started the first time the
      // loaded map is seen. flyTo then runs inside MapLibre, so a later rerun of
      // this effect (theme or time of day) can neither cancel nor repeat it; a
      // user gesture interrupts it as usual.
      if (!introPendingRef.current) return
      introPendingRef.current = false
      // Never take the camera back from a gesture that started before loading.
      if (enableUrlSyncRef.current) return
      map.flyTo({
        center: [CAMPUS_VIEW.longitude, CAMPUS_VIEW.latitude],
        zoom: CAMPUS_VIEW.zoom,
        pitch: CAMPUS_VIEW.pitch,
        bearing: CAMPUS_VIEW.bearing,
        duration: CAMPUS_INTRO_DURATION_MS,
      })
    }

    const check = () => {
      if (cancelled || applied) return
      const map = mapRef?.current?.getMap()

      if (map && map.loaded()) {
        onReady(map)
        return
      }

      if (map && !subscribedMap && typeof map.once === "function") {
        subscribedMap = map
        loadHandler = () => onReady(map)
        map.once("load", loadHandler)
      }

      if (polls >= MAX_READY_POLLS) return
      polls += 1
      raf = requestAnimationFrame(check)
    }

    raf = requestAnimationFrame(check)

    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      if (subscribedMap && loadHandler && typeof subscribedMap.off === "function") {
        subscribedMap.off("load", loadHandler)
      }
    }
  }, [mapRef, isDark, timePeriod])

  /* ── URL-sync latch ──
     A user gesture carries its DOM event from movestart on, while the intro
     and sky moves never do. The first gesture's last moveend can belong to
     the interrupted intro and arrive without originalEvent, so latch here. */
  const handleMoveStart = useCallback((evt: { originalEvent?: unknown }) => {
    if (evt.originalEvent) enableUrlSyncRef.current = true
  }, [])

  /* ── URL-sync onMoveEnd handler ── */
  const handleMoveEnd = useCallback(
    (evt: { originalEvent?: unknown }) => {
      const map = mapRef?.current?.getMap()
      if (!map) return

      // Skip programmatic moves until first user interaction (intro / sky setup).
      // After first user-initiated move, originalEvent is set on subsequent
      // user events; we latch enableUrlSyncRef so even programmatic easeTo
      // (e.g. building click) fires URL sync afterward.
      if (!enableUrlSyncRef.current) {
        if (evt.originalEvent) {
          enableUrlSyncRef.current = true
        } else {
          return
        }
      }
      const center = map.getCenter()
      onMapMoveEnd?.({
        zoom: map.getZoom(),
        latitude: center.lat,
        longitude: center.lng,
        pitch: map.getPitch(),
        bearing: map.getBearing(),
      })
    },
    [mapRef, onMapMoveEnd]
  )

  /* ── Update sky on theme/time-of-day change ── */
  useEffect(() => {
    const map = mapRef?.current?.getMap()
    if (!map || !map.loaded()) return
    map.setSky(getSkyConfig(isDark, timePeriod))
  }, [isDark, timePeriod, mapRef])

  /* ── Re-apply sky after MapLibre finishes loading a new style (e.g. theme toggle) ── */
  useEffect(() => {
    const map = mapRef?.current?.getMap()
    if (!map || typeof map.on !== "function") return

    const applySky = () => {
      map.setSky(getSkyConfig(isDark, timePeriod))
    }
    map.on("style.load", applySky)

    return () => {
      if (typeof map.off === "function") {
        map.off("style.load", applySky)
      }
    }
  }, [isDark, timePeriod, mapRef, mapReady])

  return (
    <div
      className="maplibre-map-wrapper relative h-full min-h-[inherit]"
      style={{ overscrollBehavior: "contain" }}
      role="application"
      aria-label={t("a11y.mapContainer")}
      aria-roledescription={t("a11y.mapRoleDescription")}
    >
      {/*
         sr-only keyboard instructions. WCAG 2.1.1 +
        SC 4.1.2: the application role removes implicit interaction model,
        so we MUST surface available keys to screen reader users. Visible
        in DOM only for AT; sighted users see the dedicated `?` overlay.
      */}
      <p className="sr-only">{t("a11y.mapKeyboardHint")}</p>
      <Map
        ref={mapRef}
        initialViewState={
          urlInitialViewport
            ? {
                longitude: urlInitialViewport.longitude,
                latitude: urlInitialViewport.latitude,
                zoom: urlInitialViewport.zoom,
                pitch: urlInitialViewport.pitch,
                bearing: urlInitialViewport.bearing,
              }
            : playIntro
              ? CAMPUS_INTRO_START_VIEW
              : CAMPUS_VIEW
        }
        mapStyle={mapStyle}
        style={{ width: "100%", height: "100%", minHeight: "inherit" }}
        attributionControl={false}
        pixelRatio={mapPixelRatio}
        onClick={() => {
          onDeselectBuilding()
          closePopup()
        }}
        onMoveStart={handleMoveStart}
        onMoveEnd={handleMoveEnd}
        maxPitch={70}
        // Campus scale: further out the markers pile up (constants/campus.ts).
        minZoom={CAMPUS_MIN_ZOOM}
        maxBounds={CAMPUS_MAX_BOUNDS}
      >
        {/* Generic 3D buildings (gray, surrounding area) */}
        <Layer {...GENERIC_BUILDINGS_LAYER} />

        {/* Building markers */}
        {filteredBuildings.map((building, index) => (
          <BuildingMarker
            key={building.letter}
            building={building}
            index={index}
            isSelected={selectedBuilding === building.letter}
            isHighlighted={highlightedBuilding === building.letter}
            onClick={onSelectBuilding}
            isPopupOpen={!suppressBuildingPopup && activePopupId === `bldg-${building.letter}`}
            onPopupOpen={() => {
              if (suppressBuildingPopup) closePopup()
              else openPopup(`bldg-${building.letter}`)
            }}
            onPopupClose={() => closePopupFromControl(`bldg-${building.letter}`)}
            eventCount={eventCountByBuilding[building.letter] ?? 0}
            offset={markerOffsets.get(`building-${building.letter}`)}
          />
        ))}

        {/* POI markers */}
        {CAMPUS_POIS.map((poi) => (
          <POIMarker
            key={poi.id}
            poi={poi}
            isPopupOpen={activePopupId === `poi-${poi.id}`}
            onPopupOpen={() => {
              openPopup(`poi-${poi.id}`)
              onDeselectBuilding()
            }}
            onPopupClose={() => closePopupFromControl(`poi-${poi.id}`)}
            offset={markerOffsets.get(`poi-${poi.id}`)}
          />
        ))}

        {/* Event markers — always visible */}
        {mapEvents?.map((event) => (
          <EventMarker
            key={event.id}
            event={event}
            isPopupOpen={activePopupId === `evt-${event.id}`}
            onPopupOpen={() => {
              openPopup(`evt-${event.id}`)
              onDeselectBuilding()
            }}
            onPopupClose={() => closePopupFromControl(`evt-${event.id}`)}
            offset={markerOffsets.get(`event-${event.id}`)}
          />
        ))}

        {/* Weather particles — over the map imagery, under the markers */}
        {weatherCondition && (
          <MapImageryOverlay>
            <WeatherParticles condition={weatherCondition} isDark={isDark} />
          </MapImageryOverlay>
        )}
      </Map>

      {/* Premium map controls — mobile: centered bottom strip, desktop: top-right column
          (keeps bottom-right building А unobstructed at 1440px while mobile keeps thumb reach). */}
      <div className="absolute z-10 map-controls-positioner">
        {mapRef && (
          <MapControls
            mapRef={mapRef}
            initialPitch={urlInitialViewport?.pitch ?? CAMPUS_VIEW.pitch}
            mapReady={mapReady}
          />
        )}
      </div>

      {/* OSM attribution in place of the built-in control: map.css gives it an
          opaque surface and a 24px target, clear of the phone control strip. */}
      <a
        href="https://www.openstreetmap.org/copyright"
        target="_blank"
        rel="noopener noreferrer"
        className="map-attribution"
      >
        © OpenStreetMap
      </a>
    </div>
  )
}
