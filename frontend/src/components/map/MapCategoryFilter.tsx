import { useTranslation } from "react-i18next"
import { FilterChip } from "@/components/ui/FilterChip"
import { MAP_CATEGORIES, type MapCategory } from "@/data/campusBuildings"

interface MapCategoryFilterProps {
  active: MapCategory | "all"
  onChange: (cat: MapCategory | "all") => void
}

/**
 * Category chip row — role="radiogroup" + aria-checked with one tab stop.
 * The chips are the shared `FilterChip` used by the News and Events rows.
 */
export function MapCategoryFilter({ active, onChange }: MapCategoryFilterProps) {
  const { t } = useTranslation("map")

  const allCategories: Array<MapCategory | "all"> = ["all", ...MAP_CATEGORIES]
  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown"
    const backward = event.key === "ArrowLeft" || event.key === "ArrowUp"
    const group = event.currentTarget.closest('[role="radiogroup"]')
    if (!group) return

    const radios = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
    const focusedIndex = radios.indexOf(event.currentTarget)

    if (focusedIndex < 0 || radios.length === 0) return

    let nextIndex: number
    if (event.key === "Home") {
      nextIndex = 0
    } else if (event.key === "End") {
      nextIndex = radios.length - 1
    } else if (forward) {
      nextIndex = (focusedIndex + 1) % radios.length
    } else if (backward) {
      nextIndex = (focusedIndex - 1 + radios.length) % radios.length
    } else {
      return
    }

    event.preventDefault()
    radios[nextIndex]?.focus()
    const nextCategory = allCategories[nextIndex]
    if (nextCategory !== undefined) onChange(nextCategory)
  }

  return (
    <div
      role="radiogroup"
      aria-label={t("categories.filterLabel")}
      // Same row behaviour as FilterChipBar (ADR-057): one scrolling row on
      // phones, wrapping from `sm`; the 4px inset keeps focus rings unclipped.
      className="-m-1 flex min-w-0 gap-2 p-1 max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:scrollbar-none sm:flex-wrap"
    >
      {allCategories.map((cat) => {
        const isActive = active === cat
        return (
          <FilterChip
            key={cat}
            active={isActive}
            role="radio"
            aria-checked={isActive}
            tabIndex={isActive ? 0 : -1}
            onKeyDown={handleKeyDown}
            onClick={() => onChange(cat)}
          >
            {t(`categories.${cat}`)}
          </FilterChip>
        )
      })}
    </div>
  )
}
