import { useMemo } from "react"
import { m } from "framer-motion"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useTranslation } from "react-i18next"
import { formatDecimal } from "@/utils/formatDecimal"
import { motion as motionTokens } from "@/theme/tokens"
import { Card } from "@/components/ui/Card"
import { useChartWidth } from "./useChartWidth"
import { reducedMotionChoice } from "@/utils/reducedMotion"

type BarData = { label: string; value: number; max?: number }

type ActivityBarChartProps = {
  data: BarData[]
  colorVar?: string
  ariaLabel: string
  title?: string
}

const BAR_HEIGHT = 24
const GAP = 8
const LABEL_WIDTH = 80
const VALUE_WIDTH = 40
const PADDING = { top: 8, right: 8, bottom: 8, left: 8 }
// Width the chart is laid out for before it is measured (SSR, first render).
const BASE_WIDTH = 400

export function ActivityBarChart({
  data,
  colorVar = "var(--activity-grade-accent)",
  ariaLabel,
  title,
}: ActivityBarChartProps) {
  const { t, i18n } = useTranslation(["activity"])
  const reduce = useMediaQuery("(prefers-reduced-motion: reduce)")
  // The viewBox follows the rendered width, so one user unit is one CSS pixel
  // and the labels and bars keep their size on every screen.
  const [svgRef, svgWidth] = useChartWidth(BASE_WIDTH)

  const { bars, svgHeight, barAreaWidth } = useMemo(() => {
    const maxVal = Math.max(
      ...data.map((d) => {
        const v = d.max ?? d.value
        return Number.isFinite(v) ? v : 0 // NaN guard (L1)
      }),
      1
    )
    const barAreaWidth = Math.max(
      1,
      svgWidth - PADDING.left - LABEL_WIDTH - VALUE_WIDTH - PADDING.right
    )
    const svgHeight = PADDING.top + data.length * (BAR_HEIGHT + GAP) - GAP + PADDING.bottom

    const bars = data.map((d, i) => {
      const y = PADDING.top + i * (BAR_HEIGHT + GAP)
      const safeValue = Number.isFinite(d.value) ? Math.max(0, d.value) : 0
      const width = (safeValue / maxVal) * barAreaWidth
      return {
        label: d.label,
        value: d.value,
        max: d.max,
        y,
        width: Math.max(width, 2),
        x: PADDING.left + LABEL_WIDTH,
      }
    })

    return { bars, svgHeight, barAreaWidth }
  }, [data, svgWidth])

  if (data.length === 0) {
    return (
      <Card
        padding="none"
        className="items-center justify-center overflow-clip p-4 md:p-6"
        style={{ minHeight: "var(--activity-chart-min-h, 120px)" }}
      >
        <p className="text-sm text-text-secondary">{t("activity:charts.noChartData")}</p>
      </Card>
    )
  }

  return (
    <Card padding="none" className="overflow-clip p-4 md:p-6">
      <h3 className="mb-3 text-sm font-medium text-text-secondary">
        {title ?? t("activity:charts.gradesBySubject")}
      </h3>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${svgWidth} ${svgHeight}`}
        className="block w-full"
        role="img"
        aria-label={ariaLabel}
      >
        {bars.map((bar, i) => (
          <g key={`${bar.label}-${i}`}>
            {/* Subject label */}
            <text
              x={PADDING.left + LABEL_WIDTH - 8}
              y={bar.y + BAR_HEIGHT / 2 + 4}
              textAnchor="end"
              fill="var(--activity-chart-label)"
              fontSize={11}
              fontWeight={600}
            >
              {bar.label.length > 10 ? (
                <>
                  <title>{bar.label}</title>
                  {`${bar.label.slice(0, 10)}…`}
                </>
              ) : (
                bar.label
              )}
            </text>

            {/* Background track */}
            <rect
              x={bar.x}
              y={bar.y}
              width={barAreaWidth}
              height={BAR_HEIGHT}
              rx={6}
              fill="var(--activity-chart-grid)"
            />

            {/* Value bar */}
            <m.rect
              x={bar.x}
              y={bar.y}
              height={BAR_HEIGHT}
              rx={6}
              fill={colorVar}
              initial={reducedMotionChoice(reduce, { width: bar.width }, { width: 0 })}
              animate={{ width: bar.width }}
              transition={{
                duration: reduce ? 0 : motionTokens.durationLazy,
                delay: reducedMotionChoice(reduce, 0, i * 0.08),
                ease: "easeOut",
              }}
            />

            {/* Value text */}
            <text
              x={bar.x + barAreaWidth + 8}
              y={bar.y + BAR_HEIGHT / 2 + 4}
              textAnchor="start"
              fill="var(--text-primary)"
              fontSize={12}
              fontWeight={600}
            >
              {bar.max
                ? `${formatDecimal(bar.value, 1, i18n)}/${bar.max}`
                : formatDecimal(bar.value, 1, i18n)}
            </text>
          </g>
        ))}
      </svg>

      {/*
         sr-only data table mirror (WCAG 1.1.1 + 1.3.1).
        SVG carries the chart purpose, table carries the values for AT.
      */}
      <table className="sr-only">
        <caption>{ariaLabel}</caption>
        <thead>
          <tr>
            <th scope="col">{t("activity:chartTableHeaders.subject")}</th>
            <th scope="col">{t("activity:chartTableHeaders.value")}</th>
          </tr>
        </thead>
        <tbody>
          {data.map((bar, i) => (
            <tr key={`${bar.label}-${i}`}>
              <th scope="row">{bar.label}</th>
              <td>
                {bar.max
                  ? `${formatDecimal(bar.value, 1, i18n)} / ${bar.max}`
                  : formatDecimal(bar.value, 1, i18n)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  )
}
