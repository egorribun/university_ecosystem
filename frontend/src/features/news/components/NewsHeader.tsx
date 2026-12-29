import { Newspaper, Plus, Search, X, ArrowUpDown, Bookmark as BookmarkIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useRef } from "react"
import { Button } from "@/components/ui/Button"
import { FilterChip } from "@/components/ui/FilterChip"
import { FilterChipBar } from "@/components/ui/FilterChipBar"
import { PageHeader } from "@/components/ui/PageHeader"
import { ALL_CATEGORIES, type NewsCategory } from "@/features/news/categories"
import type { SortMode } from "@/features/news/NewsFeature"

interface NewsHeaderProps {
  onAddClick: () => void
  isAdmin: boolean
  newsCount?: number
  searchQuery: string
  onSearchChange: (q: string) => void
  activeCategory: NewsCategory | "all" | "saved"
  onCategoryChange: (c: NewsCategory | "all" | "saved") => void
  sortMode: SortMode
  onSortChange: (s: SortMode) => void
  bookmarkCount?: number
}

export const NewsHeader = ({
  onAddClick,
  isAdmin,
  newsCount,
  searchQuery,
  onSearchChange,
  activeCategory,
  onCategoryChange,
  sortMode,
  onSortChange,
  bookmarkCount = 0,
}: NewsHeaderProps) => {
  const { t } = useTranslation(["news", "common"])
  const searchInputRef = useRef<HTMLInputElement>(null)

  // The sort label includes the visible text ("Sort: Newest"),
  // so axe label-content-name-mismatch does not fire.
  const currentSortLabel = sortMode === "newest" ? t("news:sort.newest") : t("news:sort.popular")

  // The category row is a sibling of <header>: on phones its chips scroll
  // sideways past the viewport, and the header itself must stay inside it.
  return (
    <>
      <PageHeader
        icon={Newspaper}
        title={t("news:pageTitle")}
        badge={newsCount}
        badgeLabel={newsCount !== undefined ? `${t("news:pageTitle")}: ${newsCount}` : undefined}
        className="mb-4"
        search={
          <>
            <Search
              size={16}
              aria-hidden="true"
              className="absolute left-3 top-1/2 -translate-y-1/2 text-(--text-secondary) pointer-events-none"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={t("news:search.placeholder")}
              className="min-h-11 w-full rounded-xl matte-input py-2 pl-9 pr-14 text-sm text-text-primary placeholder:text-(--text-secondary)/[calc(var(--opacity-medium)*100%)] focus:outline-none transition-shadow"
              aria-label={t("news:search.placeholder")}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  onSearchChange("")
                  searchInputRef.current?.focus()
                }}
                className="absolute right-1 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full text-(--text-secondary) hover:text-text-primary transition-colors focus-visible:ring-2 focus-visible:ring-brand"
                aria-label={t("common:buttons.clear")}
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </>
        }
        actions={
          isAdmin && (
            <Button
              id="news-header-add-btn"
              variant="outline"
              size="sm"
              onClick={onAddClick}
              leadingIcon={<Plus size={16} aria-hidden="true" />}
              className="shrink-0"
            >
              {t("news:actions.add")}
            </Button>
          )
        }
      />

      <FilterChipBar
        className="news-category-bar mb-6 sm:mb-8"
        label={t("news:aria.categoryFilter")}
        activeKey={activeCategory}
        trailing={
          <FilterChip
            onClick={() => onSortChange(sortMode === "newest" ? "popular" : "newest")}
            aria-label={`${t("news:sort.label")}: ${currentSortLabel}`}
            icon={<ArrowUpDown size={13} aria-hidden="true" />}
          >
            {currentSortLabel}
          </FilterChip>
        }
      >
        <FilterChip
          id="news-filter-all"
          active={activeCategory === "all"}
          aria-current={activeCategory === "all" ? "page" : undefined}
          onClick={() => onCategoryChange("all")}
        >
          {t("news:categories.all")}
        </FilterChip>

        {ALL_CATEGORIES.map((cat) => (
          <FilterChip
            key={cat.id}
            active={activeCategory === cat.id}
            aria-current={activeCategory === cat.id ? "page" : undefined}
            onClick={() => onCategoryChange(cat.id)}
          >
            {t(cat.labelKey)}
          </FilterChip>
        ))}

        {/* Saved/bookmark filter — only shown when bookmarks exist */}
        {bookmarkCount > 0 && (
          <FilterChip
            active={activeCategory === "saved"}
            aria-current={activeCategory === "saved" ? "page" : undefined}
            onClick={() => onCategoryChange("saved")}
            icon={<BookmarkIcon size={12} aria-hidden="true" />}
          >
            <span>{t("news:categories.saved")}</span>
            <span className="tabular-nums">({bookmarkCount})</span>
          </FilterChip>
        )}
      </FilterChipBar>
    </>
  )
}
