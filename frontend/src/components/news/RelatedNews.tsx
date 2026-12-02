import { type NewsItem } from "@/api/news"

import SmartImage from "@/components/media/SmartImage"
import { cn } from "@/utils/cn"
import { localizeField } from "@/utils/localize"
import { Link } from "@tanstack/react-router"
import { ArrowUpRight } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { useLanguage } from "@/contexts/LanguageContext"
import { formatCampusDateTime } from "@/utils/campusTimezone"
import { NewsCategoryBadge } from "./NewsCategoryBadge"
import { inferNewsCategory } from "@/features/news/categories"

interface RelatedNewsProps {
  items: NewsItem[]
}

export function RelatedNews({ items }: RelatedNewsProps) {
  const { t } = useTranslation(["news"])
  const { language } = useLanguage()

  if (items.length === 0) return null

  return (
    <section aria-label={t("news:related.title")}>
      <h2 className="text-lg font-semibold tracking-tight text-text-primary mb-4">
        {t("news:related.title")}
      </h2>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {items.map((item) => (
          <RelatedCard key={item.id} item={item} language={language} />
        ))}
      </div>
    </section>
  )
}

function RelatedCard({ item, language }: { item: NewsItem; language: string }) {
  const { t } = useTranslation(["news", "common"])
  const timeZone = useCampusDisplayTimezone()

  const title = localizeField(item.title, item.title_en, language)
  const category = inferNewsCategory(item)
  const dateLabel = item.created_at
    ? formatCampusDateTime(item.created_at, language === "ru" ? "ru-RU" : "en-US", timeZone)
    : ""

  return (
    <Link
      to="/news/$id"
      params={{ id: item.id }}
      className={cn(
        "group flex flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary shadow-xs",
        "transition-colors duration-base hover:border-border-strong"
      )}
    >
      {/* Compact image */}
      <div className="relative h-32 overflow-hidden">
        {item.image_url ? (
          <SmartImage
            srcRaw={item.image_url}
            alt={title ? t("news:alt.hero", { title }) : t("news:alt.heroFallback")}
            sizes="(min-width: 640px) 33vw, 100vw"
            className="h-full w-full object-cover transition-transform duration-slower group-hover:scale-105"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-surface-hover">
            <ArrowUpRight size={24} className="text-brand/[calc(var(--opacity-medium)*100%)]" />
          </div>
        )}
        {/* Category badge */}
        <div className="absolute left-2 top-2 z-surface">
          <NewsCategoryBadge category={category} size="sm" />
        </div>
      </div>

      {/* Content */}
      <div className="flex flex-1 flex-col gap-1.5 p-4">
        <h3 className="text-sm font-semibold leading-snug text-text-primary line-clamp-2">
          {title}
        </h3>
        {dateLabel && (
          <span className="text-xs font-medium text-(--text-secondary)">{dateLabel}</span>
        )}
      </div>
    </Link>
  )
}
