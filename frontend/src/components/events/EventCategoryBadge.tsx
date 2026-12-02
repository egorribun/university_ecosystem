import type { CSSProperties } from "react"
import { useTranslation } from "react-i18next"
import type { EventCategory } from "@/features/events/categories"
import { getCategoryMeta } from "@/features/events/categories"

interface EventCategoryBadgeProps {
  category: EventCategory
  size?: "sm" | "md"
}

/**
 * Color-coded category badge for event type.
 * Pattern source: components/news/NewsCategoryBadge.tsx
 */
export function EventCategoryBadge({ category, size = "sm" }: EventCategoryBadgeProps) {
  const { t } = useTranslation(["events"])
  const { labelKey, color } = getCategoryMeta(category)

  return (
    <span
      className={
        size === "sm"
          ? "inline-flex items-center rounded-full border border-border-subtle bg-surface px-2.5 py-0.5 text-xs font-medium text-text-primary"
          : "inline-flex items-center rounded-full border border-border-subtle bg-surface px-3 py-1 text-sm font-medium text-text-primary"
      }
      style={
        {
          "--_badge-accent": `var(--cat-${color}-text)`,
        } as CSSProperties
      }
    >
      <span
        className="mr-1 inline-block h-1.5 w-1.5 rounded-full"
        style={{ backgroundColor: `var(--cat-${color}-text)` }}
        aria-hidden="true"
      />
      {t(labelKey)}
    </span>
  )
}
