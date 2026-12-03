import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"

interface NewsDetailNavigationProps {
  prevId: string | null
  nextId: string | null
  prevTitle: string | null
  nextTitle: string | null
}

export function NewsDetailNavigation({
  prevId,
  nextId,
  prevTitle,
  nextTitle,
}: NewsDetailNavigationProps) {
  const { t } = useTranslation(["news"])

  if (!prevId && !nextId) return null

  return (
    // Phones stack the two cards so each title has the full width; titles wrap
    // to two lines before they are cut off.
    <nav
      className="flex flex-col gap-3 border-t border-border-subtle pt-6 sm:flex-row sm:items-stretch sm:gap-4"
      aria-label={t("news:navigation.label")}
    >
      {prevId ? (
        <Link
          to="/news/$id"
          params={{ id: prevId }}
          className="group flex flex-1 flex-col gap-1 rounded-xl border border-border-subtle bg-surface p-4 transition-colors hover:border-border-strong"
        >
          <span className="text-xs font-medium text-(--text-secondary)">
            {t("news:navigation.prev")}
          </span>
          <span className="text-sm font-semibold text-text-primary line-clamp-2 group-hover:text-brand transition-colors">
            {prevTitle}
          </span>
        </Link>
      ) : (
        <div className="hidden flex-1 sm:block" />
      )}

      {nextId ? (
        <Link
          to="/news/$id"
          params={{ id: nextId }}
          className="group flex flex-1 flex-col gap-1 rounded-xl border border-border-subtle bg-surface p-4 text-right transition-colors hover:border-border-strong"
        >
          <span className="text-xs font-medium text-(--text-secondary)">
            {t("news:navigation.next")}
          </span>
          <span className="text-sm font-semibold text-text-primary line-clamp-2 group-hover:text-brand transition-colors">
            {nextTitle}
          </span>
        </Link>
      ) : (
        <div className="hidden flex-1 sm:block" />
      )}
    </nav>
  )
}
