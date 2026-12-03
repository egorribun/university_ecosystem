import { useTranslation } from "react-i18next"
import type { NewsCategory } from "@/features/news/categories"
import { getCategoryMeta } from "@/features/news/categories"

interface NewsCategoryBadgeProps {
  category: NewsCategory
  size?: "sm" | "md"
}

export function NewsCategoryBadge({ category, size = "sm" }: NewsCategoryBadgeProps) {
  const { t } = useTranslation(["news"])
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
        } as React.CSSProperties
      }
    >
      <span
        className="mr-1 inline-block h-1.5 w-1.5 rounded-full"
        style={{ backgroundColor: `var(--cat-${color}-text)` }}
        aria-hidden="true"
      />
      {t(labelKey, { defaultValue: category })}
    </span>
  )
}
