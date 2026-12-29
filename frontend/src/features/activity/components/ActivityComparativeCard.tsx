import { useTranslation } from "react-i18next"
import type { i18n as I18n } from "i18next"
import { formatDecimal } from "@/utils/formatDecimal"
import { TrendingUp, TrendingDown, Minus } from "lucide-react"
import { cn } from "@/utils/cn"

type ActivityComparativeCardProps = {
  label: string
  current: number
  previous: number
  delta: number
  format?: "percent" | "decimal" | "count"
  colorVar: string
}

function formatValue(
  value: number,
  format: ActivityComparativeCardProps["format"],
  i18n: I18n | undefined
): string {
  const safe = Number.isFinite(value) ? value : 0 // NaN guard (L4)
  if (format === "percent") return `${Math.round(safe)}%`
  if (format === "decimal") return formatDecimal(safe, 1, i18n)
  return String(Math.round(safe))
}

export function ActivityComparativeCard({
  label,
  current,
  previous,
  delta,
  format,
  colorVar,
}: ActivityComparativeCardProps) {
  const { t, i18n } = useTranslation("activity")

  const roundedDelta = Number((Number.isFinite(delta) ? delta : 0).toFixed(1)) || 0
  const isPositive = roundedDelta > 0
  const isNegative = roundedDelta < 0
  const isNeutral = roundedDelta === 0

  return (
    <div className="activity-comparative-card min-w-0 border border-border-subtle">
      {/* The metric colour marks the label; text stays on the neutral and
          status tokens, which keep WCAG AA contrast in both themes. */}
      <p className="mb-1 flex min-w-0 items-center gap-2 text-sm font-medium text-text-secondary">
        <span
          aria-hidden="true"
          data-testid="comparative-metric-mark"
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: colorVar }}
        />
        <span className="truncate">{label}</span>
      </p>
      <div className="flex flex-wrap items-end gap-x-2">
        <span className="text-2xl font-semibold tracking-tight text-text-primary tabular-nums lining-nums">
          {formatValue(current, format, i18n)}
        </span>
        <span className="mb-0.5 text-xs text-text-tertiary">
          {t("comparative.vsPrevious", { value: formatValue(previous, format, i18n) })}
        </span>
      </div>
      <div className="mt-1.5 flex items-center gap-1">
        {isPositive && <TrendingUp size={14} className="text-success-text" aria-hidden="true" />}
        {isNegative && <TrendingDown size={14} className="text-error-text" aria-hidden="true" />}
        {isNeutral && <Minus size={14} className="text-text-tertiary" aria-hidden="true" />}
        <span
          className={cn(
            "text-xs font-medium",
            isPositive && "text-success-text",
            isNegative && "text-error-text",
            isNeutral && "text-text-tertiary"
          )}
        >
          {isNeutral
            ? t("comparative.unchanged")
            : `${isPositive ? "+" : ""}${formatDecimal(roundedDelta, 1, i18n)}%`}
        </span>
      </div>
    </div>
  )
}
