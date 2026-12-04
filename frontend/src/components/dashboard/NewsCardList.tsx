import { memo, useId } from "react"
import { useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { ArrowRight } from "lucide-react"
import { cn } from "@/utils/cn"
import { Skeleton } from "@/components/ui/Skeleton"
import { useNewsPreviewText } from "@/hooks/useNewsPreviewText"
import { DateBullet } from "./DateBullet"
import type { NewsItem } from "@/api/news"

interface NewsCardListProps {
  news: NewsItem[]
  loading: boolean
  locale: string
}

const EXCERPT_LIMIT = 110

/** The start of a preview, cut on code points so an emoji is never split. */
function truncateExcerpt(text: string): string {
  const characters = Array.from(text)
  if (characters.length <= EXCERPT_LIMIT) return text
  return `${characters.slice(0, EXCERPT_LIMIT).join("").trimEnd()}…`
}

/**
 * A news body as plain words: the same sanitizer and Markdown pipeline as the
 * news feed cards, so "## Итоги" or "**18-е место**" shows its text, not its
 * syntax.
 */
function NewsExcerpt({ id, content }: { id: string; content: string }) {
  const preview = useNewsPreviewText(content)
  return (
    <span
      id={id}
      aria-hidden="true"
      className="text-sm text-(--text-secondary) leading-relaxed line-clamp-2"
    >
      {truncateExcerpt(preview)}
    </span>
  )
}

export const NewsCardList = memo(function NewsCardList({
  news,
  loading,
  locale,
}: NewsCardListProps) {
  const { t } = useTranslation(["dashboard"])
  const navigate = useNavigate()
  const dateDescriptionId = useId()

  if (loading) {
    return (
      <div className="space-y-3" role="presentation">
        {[1, 2].map((i) => (
          <div
            key={i}
            className="flex items-start gap-4 rounded-lg bg-(--bg-surface-hover) px-4 py-3 opacity-medium"
          >
            <Skeleton width="2.75rem" height="2.75rem" rounded="9999rem" className="shrink-0" />
            <div className="flex-1 space-y-2">
              <Skeleton height={20} width="90%" />
              <Skeleton height={14} width="70%" />
              <Skeleton height={14} width="40%" />
            </div>
          </div>
        ))}
      </div>
    )
  }

  if (news.length === 0) {
    return <p className="text-sm text-(--text-secondary)">{t("dashboard:news.empty")}</p>
  }

  return (
    <ul className="space-y-2.5" aria-label={t("dashboard:aria.newsList")}>
      {news.map((n, idx) => {
        const rowId = `${dateDescriptionId}-${idx}`
        return (
          <li key={n.id} className="dash-list-item">
            <button
              type="button"
              className={cn(
                "group flex w-full items-center gap-4 rounded-lg border border-border-subtle bg-surface px-4 py-3.5 text-left sm:gap-5",
                "transition-colors duration-fast hover:bg-(--bg-surface-hover)"
              )}
              onClick={() => navigate({ to: "/news/$id", params: { id: n.id } })}
              title={n.title}
              aria-describedby={n.content ? `${rowId} ${rowId}-excerpt` : rowId}
              style={{ "--stagger-i": idx } as React.CSSProperties}
            >
              <DateBullet date={n.created_at} locale={locale} descriptionId={rowId} />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-base font-semibold leading-snug text-text-primary line-clamp-2">
                  {n.title}
                </span>
                {/* The title alone names the row; the excerpt is its description. */}
                <NewsExcerpt id={`${rowId}-excerpt`} content={n.content ?? String()} />
              </div>
              <span
                aria-hidden="true"
                className="ml-auto inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-brand opacity-0 transition-opacity duration-base group-hover:opacity-100"
              >
                <ArrowRight aria-hidden="true" className="h-4 w-4" />
              </span>
            </button>
          </li>
        )
      })}
    </ul>
  )
})
