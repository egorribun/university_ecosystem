import { useState, useMemo, useCallback, useRef, useId, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import { Search, X } from "lucide-react"
import { cn } from "@/utils/cn"
import type { CampusBuilding, BuildingId } from "@/data/campusBuildings"
import enMapData from "@/i18n/locales/en/map.json"
import ruMapData from "@/i18n/locales/ru/map.json"

type SearchResult =
  | {
      type: "building"
      buildingLetter: BuildingId
      label: string
      sublabel?: string
    }
  | {
      type: "room"
      buildingLetter: BuildingId
      label: string
      sublabel?: string
      roomId: string
      floor: number
    }

type SelectionResult = SearchResult

/** Keep the combobox closed until the user supplies a query. */
export const getInitialSearchOpenState = (): boolean => false

/**
 * Dispatch a selected result to the matching consumer.  A stale keyboard or
 * pointer event may arrive without a result while the dropdown is closing;
 * treating that input as a no-op keeps the selection boundary total.
 */
export function applySearchSelection(
  result: SelectionResult | undefined,
  onSelectBuilding: (letter: BuildingId) => void,
  onSelectRoom: (letter: BuildingId, floor: number, roomId: string) => void,
  onSelectionApplied?: () => void
): boolean {
  if (!result) return false

  switch (result.type) {
    case "building":
      onSelectBuilding(result.buildingLetter)
      break
    case "room":
      onSelectRoom(result.buildingLetter, result.floor, result.roomId)
      break
    default:
      return false
  }
  if (onSelectionApplied) onSelectionApplied()
  return true
}

/** Keep transient focus operations total when a route transition clears the ref. */
export function blurSearchInput(input: HTMLInputElement | null): void {
  if (input) input.blur()
}

/** Keep the clear-button focus operation total when its input has unmounted. */
export function focusSearchInput(input: HTMLInputElement | null): void {
  if (input) input.focus()
}

/**
 * Keep the callback-ref lifecycle explicit: attaching a node must never cancel
 * a pending blur close, while detaching one must cancel that close before the
 * DOM reference is cleared. Keeping this boundary total also makes the
 * unmount race directly testable without relying on React internals.
 */
export function updateSearchInputRef(
  node: HTMLInputElement | null,
  inputRef: { current: HTMLInputElement | null },
  blurTimeoutRef: { current: ReturnType<typeof setTimeout> | null },
  publicRef?: { current: HTMLInputElement | null }
): void {
  if (node === null && blurTimeoutRef.current !== null) {
    clearTimeout(blurTimeoutRef.current)
    blurTimeoutRef.current = null
  }
  inputRef.current = node
  if (publicRef) publicRef.current = node
}

/** Focus may reopen the list only when the current query has results. */
export function shouldOpenSearchOnFocus(resultCount: number): boolean {
  return resultCount > 0
}

interface MapSearchBarProps {
  buildings: CampusBuilding[]
  onSelectBuilding: (letter: BuildingId) => void
  onSelectRoom: (letter: BuildingId, floor: number, roomId: string) => void
  /** External ref for keyboard shortcut "/" focus */
  searchInputRef?: React.RefObject<HTMLInputElement | null>
}

/**
 * MapSearchBar — fuzzy autocomplete over buildings + rooms.
 * role="combobox" + aria-expanded + aria-activedescendant.
 */
export function MapSearchBar({
  buildings,
  onSelectBuilding,
  onSelectRoom,
  searchInputRef,
}: MapSearchBarProps) {
  const { t } = useTranslation("map")
  const baseId = useId()
  const listboxId = `${baseId}-listbox`
  const buildingsLabelId = `${baseId}-group-buildings`
  const roomsLabelId = `${baseId}-group-rooms`
  const inputRef = useRef<HTMLInputElement>(null)

  const [query, setQuery] = useState("")
  const [isOpen, setIsOpen] = useState(getInitialSearchOpenState)
  // null represents "no active option" without relying on a magic sentinel.
  const [activeIdx, setActiveIdx] = useState<number | null>(null)

  // Tracks the blur→close timeout so it can be cancelled on unmount or explicit
  // close events, preventing state updates into a torn-down environment.
  const blurTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // A successful keyboard/click selection deliberately blurs the input. That
  // blur must not schedule a delayed close which can race with an immediate
  // second search and swallow its Escape/Enter key handling.
  const skipNextBlurCloseRef = useRef(false)
  // A stable callback ref receives `null` exactly when the input leaves the
  // tree, so pending blur work is cancelled without an effect dependency
  // array (which can be mutated into an equivalent static value).
  const setInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      updateSearchInputRef(node, inputRef, blurTimeoutRef, searchInputRef)
    },
    // A changed external ref represents a new parent-owned binding. Let React
    // detach/attach the callback so pending blur work is cleaned up at the old
    // binding boundary instead of racing the new one.
    [blurTimeoutRef, inputRef, searchInputRef]
  )

  const results = useMemo((): SearchResult[] => {
    const q = query.trim().toLowerCase()
    if (!q) return []

    const hasDigit = /\d/.test(q)
    const items: SearchResult[] = []
    // Found by their structure number alone: they take only the places that
    // names, letters and rooms leave free.
    const byStructureNumber: SearchResult[] = []

    for (const bldg of buildings) {
      const matchesStructureNumber =
        hasDigit &&
        (ruMapData.buildings[bldg.letter].structureId.toLowerCase().includes(q) ||
          enMapData.buildings[bldg.letter].structureId.toLowerCase().includes(q))

      // Match building name, letter, or Russian/English structure number
      const matchesName = bldg.name.toLowerCase().includes(q) || bldg.letter.toLowerCase() === q
      if (matchesName || matchesStructureNumber) {
        const hits = matchesName ? items : byStructureNumber
        hits.push({
          type: "building",
          buildingLetter: bldg.letter,
          label: bldg.name,
          sublabel: t("tooltip.floors", { count: bldg.floorCount }),
        })
      }

      // Match rooms
      for (const floor of bldg.floors) {
        for (const room of floor.rooms) {
          const roomName = room.name?.toLowerCase() ?? ""
          if (room.id.toLowerCase().includes(q) || roomName.includes(q)) {
            items.push({
              type: "room",
              buildingLetter: bldg.letter,
              label: room.id,
              sublabel: room.name,
              roomId: room.id,
              floor: floor.floor,
            })
          }
        }
      }
    }

    return [...items, ...byStructureNumber].slice(0, 12)
  }, [query, buildings, t])

  const handleSelect = useCallback(
    (result: SelectionResult | undefined) => {
      applySearchSelection(result, onSelectBuilding, onSelectRoom, () => {
        // Cancel any pending blur→close timer so it doesn't race with this explicit close.
        if (blurTimeoutRef.current !== null) {
          clearTimeout(blurTimeoutRef.current)
          blurTimeoutRef.current = null
        }
        setQuery("")
        skipNextBlurCloseRef.current = true
        blurSearchInput(inputRef.current)
      })
    },
    [onSelectBuilding, onSelectRoom]
  )

  // The list renders buildings first, then rooms. activeIdx indexes that rendered
  // order, so keyboard selection must read the same ordering as the highlight.
  const { buildingResults, roomResults, options } = useMemo(() => {
    const buildings = results.filter((r) => r.type === "building")
    const rooms = results.filter((r) => r.type === "room")
    return { buildingResults: buildings, roomResults: rooms, options: [...buildings, ...rooms] }
  }, [results])

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (!isOpen) return
      if (results.length === 0) {
        // Escape also dismisses the "nothing found" note by clearing its query.
        if (e.key === "Escape" && query) {
          e.preventDefault()
          setQuery("")
        }
        return
      }

      switch (e.key) {
        case "ArrowDown":
          e.preventDefault()
          setActiveIdx((prev) => Math.min((prev ?? -1) + 1, results.length - 1))
          break
        case "ArrowUp":
          e.preventDefault()
          setActiveIdx((prev) => Math.max((prev ?? 0) - 1, 0))
          break
        case "Enter": {
          e.preventDefault()
          // Slicing at the active index yields either exactly one valid result
          // or an empty iterable. It keeps Enter a total operation even when
          // focus/async updates leave no active option.
          const selectedIndex = activeIdx ?? options.length
          for (const option of options.slice(selectedIndex, selectedIndex + 1)) {
            handleSelect(option)
          }
          break
        }
        case "Escape":
          e.preventDefault()
          setQuery("")
          break
      }
    },
    [isOpen, query, results, options, activeIdx, handleSelect]
  )

  const isExpanded = isOpen && options.length > 0
  const showNoResults = isOpen && query.trim() !== "" && options.length === 0
  const activeOptionId =
    isExpanded && activeIdx !== null && activeIdx < options.length
      ? `${baseId}-opt-${activeIdx}`
      : undefined

  return (
    <div className="relative">
      {/* One fixed 44px row whether or not the clear button shows (it sits in
          the field's end padding), so typing never moves the map below; the
          input fills the row so the whole field is its click target. */}
      <div className="relative flex min-h-11 items-center gap-2 rounded-xl border border-border-subtle bg-surface px-3 transition-shadow focus-within:ring-2 focus-within:ring-brand">
        <Search className="h-4 w-4 text-[var(--text-tertiary)] shrink-0" />
        <input
          ref={setInputRef}
          type="text"
          role="combobox"
          aria-expanded={isExpanded}
          aria-controls={isExpanded ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          aria-label={t("search.ariaLabel")}
          placeholder={t("search.placeholder")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setIsOpen(true)
            setActiveIdx(null)
          }}
          onFocus={() => {
            if (blurTimeoutRef.current !== null) {
              clearTimeout(blurTimeoutRef.current)
              blurTimeoutRef.current = null
            }
            setIsOpen(shouldOpenSearchOnFocus(results.length))
          }}
          onBlur={() => {
            if (skipNextBlurCloseRef.current) {
              skipNextBlurCloseRef.current = false
              return
            }
            blurTimeoutRef.current = setTimeout(() => setIsOpen(false), 200)
          }}
          onKeyDown={handleKeyDown}
          className={cn(
            "min-w-0 flex-1 self-stretch bg-transparent text-sm font-medium text-text-primary placeholder:text-[var(--text-tertiary)] outline-none",
            query && "pr-8"
          )}
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              // Cancel the blur timer that fires when the clear button receives focus.
              if (blurTimeoutRef.current !== null) {
                clearTimeout(blurTimeoutRef.current)
                blurTimeoutRef.current = null
              }
              setQuery("")
              focusSearchInput(inputRef.current)
            }}
            className="absolute right-0 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full hover:bg-[var(--bg-surface-hover)]"
            aria-label={t("search.clear")}
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* A query that matches nothing says so instead of leaving no feedback. */}
      {showNoResults && (
        <p
          role="status"
          className="absolute top-full left-0 right-0 z-20 mt-1 rounded-xl border border-border-subtle bg-surface px-3 py-2 text-sm text-text-secondary shadow-xs"
        >
          {t("search.noResults")}
        </p>
      )}

      {/* Dropdown */}
      {isExpanded && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={t("search.ariaLabel")}
          className="absolute top-full left-0 right-0 z-20 mt-1 max-h-[min(16rem,calc(100dvh-200px))] overflow-y-auto rounded-xl border border-border-subtle bg-surface shadow-xs"
        >
          {buildingResults.length > 0 && (
            <div role="group" aria-labelledby={buildingsLabelId}>
              <div role="presentation" className="px-3 pt-2 pb-1">
                <p
                  id={buildingsLabelId}
                  role="presentation"
                  className="text-xs font-medium text-text-secondary"
                >
                  {t("search.groupBuildings")}
                </p>
              </div>
              {buildingResults.map((r, i) => {
                const globalIdx = i
                return (
                  <button
                    key={r.buildingLetter}
                    id={`${baseId}-opt-${globalIdx}`}
                    role="option"
                    aria-selected={activeIdx === globalIdx}
                    type="button"
                    tabIndex={-1}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleSelect(r)}
                    onPointerEnter={() => setActiveIdx(globalIdx)}
                    className="w-full min-h-11 flex items-center gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--bg-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--map-accent-icon)] focus-visible:outline-none"
                    style={
                      activeIdx === globalIdx
                        ? { backgroundColor: "var(--bg-surface-hover)" }
                        : undefined
                    }
                  >
                    <span className="font-medium">{r.label}</span>
                    {r.sublabel && (
                      <span className="text-xs text-[var(--text-tertiary)]">{r.sublabel}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )}

          {roomResults.length > 0 && (
            <div role="group" aria-labelledby={roomsLabelId}>
              <div role="presentation" className="px-3 pt-2 pb-1">
                <p
                  id={roomsLabelId}
                  role="presentation"
                  className="text-xs font-medium text-text-secondary"
                >
                  {t("search.groupRooms")}
                </p>
              </div>
              {roomResults.map((r, i) => {
                const globalIdx = buildingResults.length + i
                return (
                  <button
                    key={r.roomId}
                    id={`${baseId}-opt-${globalIdx}`}
                    role="option"
                    aria-selected={activeIdx === globalIdx}
                    type="button"
                    tabIndex={-1}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleSelect(r)}
                    onPointerEnter={() => setActiveIdx(globalIdx)}
                    className="w-full min-h-11 flex items-center gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--bg-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--map-accent-icon)] focus-visible:outline-none"
                    style={
                      activeIdx === globalIdx
                        ? { backgroundColor: "var(--bg-surface-hover)" }
                        : undefined
                    }
                  >
                    <span className="font-medium">{r.label}</span>
                    {r.sublabel && (
                      <span className="text-xs text-[var(--text-tertiary)]">{r.sublabel}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
