import { useMemo, type CSSProperties } from "react"
import { Card } from "@/components/ui/Card"
import { m } from "framer-motion"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useTranslation } from "react-i18next"
import { motion as motionTokens } from "@/theme/tokens"

type TrendPoint = { date: string; value: number }

type ActivityTrendChartProps = {
  data: TrendPoint[]
  colorVar?: string
  height?: number
  ariaLabel: string
  formatDate?: (date: string) => string
}

const PADDING = { top: 12, right: 12, bottom: 28, left: 36 }
const GRID_LINES = 4

export function ActivityTrendChart({
  data,
  colorVar = "var(--activity-present-accent)",
  height = 180,
  ariaLabel,
  formatDate,
}: ActivityTrendChartProps) {
  const { t } = useTranslation(["activity"])
  const reduce = useMediaQuery("(prefers-reduced-motion: reduce)")

  const chartWidth = 400 // SVG viewBox width; responsive via CSS width:100%

  const { points, yLabels, xLabels, areaPath } = useMemo(() => {
    if (data.length < 2) return { points: "", yLabels: [], xLabels: [], areaPath: "" }

    const values = data.map((d) => d.value)
    const rawMin = Math.min(...values)
    const rawMax = Math.max(...values)
    const padding10 = (rawMax - rawMin) * 0.1 || 5
    const yMin = Math.max(0, Math.floor(rawMin - padding10))
    const yMax = Math.ceil(rawMax + padding10)

    const plotW = chartWidth - PADDING.left - PADDING.right
    const plotH = height - PADDING.top - PADDING.bottom

    const pts = data.map((d, i) => {
      const x = PADDING.left + (i / (data.length - 1)) * plotW
      const y = PADDING.top + plotH - ((d.value - yMin) / (yMax - yMin)) * plotH
      return { x, y }
    })

    const pointsStr = pts.map((p) => `${p.x},${p.y}`).join(" ")

    // Area fill path (line + close to bottom). Guarded by data.length >= 2 below.
    const firstX = pts[0]!.x
    const lastX = pts[pts.length - 1]!.x
    const bottomY = PADDING.top + plotH
    const areaPath = `M${firstX},${bottomY} L${pointsStr} L${lastX},${bottomY} Z`

    // Y-axis labels
    const yLabels = Array.from({ length: GRID_LINES + 1 }, (_, i) => {
      const val = yMin + ((yMax - yMin) * i) / GRID_LINES
      const y = PADDING.top + plotH - (i / GRID_LINES) * plotH
      return { label: Math.round(val).toString(), y }
    })

    // X-axis labels: first, middle, last.  For a two-point series the middle
    // index is the last point; de-duplicate the source indices so we do not
    // render the same marker twice.  Visible labels are presentation data and
    // must never be used as React identity (repeated dates are valid input).
    const indices = [...new Set([0, Math.floor(data.length / 2), data.length - 1])]
    const xLabels = indices.map((idx) => {
      const datum = data[idx]!
      const pt = pts[idx]!
      return {
        label: formatDate?.(datum.date) ?? datum.date.slice(5),
        x: pt.x,
      }
    })

    return { points: pointsStr, yLabels, xLabels, areaPath }
  }, [data, height, formatDate])

  if (data.length < 2) {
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
        {t("activity:charts.attendanceTrend")}
      </h3>
      <svg
        viewBox={`0 0 ${chartWidth} ${height}`}
        className="block w-full"
        role="img"
        aria-label={ariaLabel}
        style={{ "--_chart-color": colorVar } as CSSProperties}
      >
        {/* Grid lines */}
        {yLabels.map((yl, index) => (
          <line
            key={`y-grid-${index}`}
            x1={PADDING.left}
            y1={yl.y}
            x2={chartWidth - PADDING.right}
            y2={yl.y}
            stroke="var(--activity-chart-grid)"
            strokeWidth={1}
          />
        ))}

        {/* Area fill — a flat, light tint of the line colour */}
        <path d={areaPath} fill={colorVar} fillOpacity={0.08} />

        {/* Trend line */}
        <m.polyline
          points={points}
          fill="none"
          stroke={colorVar}
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          initial={reduce ? undefined : { pathLength: 0 }}
          animate={{ pathLength: 1 }}
          transition={{ duration: reduce ? 0 : motionTokens.durationLazy, ease: "easeOut" }}
        />

        {/* Y-axis labels */}
        {yLabels.map((yl, index) => (
          <text
            key={`y-label-${index}`}
            x={PADDING.left - 6}
            y={yl.y + 4}
            textAnchor="end"
            fill="var(--activity-chart-label)"
            fontSize={10}
          >
            {yl.label}
          </text>
        ))}

        {/* X-axis labels */}
        {xLabels.map((xl, index) => (
          <text
            key={`x-label-${index}`}
            x={xl.x}
            y={height - 4}
            textAnchor="middle"
            fill="var(--activity-chart-label)"
            fontSize={10}
          >
            {xl.label}
          </text>
        ))}
      </svg>

      {/*
        Wave 112 SW4 — sr-only data table for screen readers (WCAG 1.1.1
        non-text content + WCAG 1.3.1 info-and-relationships). The SVG above
        carries `role="img"` + `aria-label`, which announces the chart's
        purpose; this table announces the actual values.
      */}
      <table className="sr-only">
        <caption>{ariaLabel}</caption>
        <thead>
          <tr>
            <th scope="col">{t("activity:chartTableHeaders.date")}</th>
            <th scope="col">{t("activity:chartTableHeaders.value")}</th>
          </tr>
        </thead>
        <tbody>
          {data.map((point, index) => (
            <tr key={`data-row-${index}`}>
              <th scope="row">{formatDate ? formatDate(point.date) : point.date}</th>
              <td>{point.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  )
}
