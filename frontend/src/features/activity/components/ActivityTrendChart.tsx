import { useMemo, type CSSProperties } from "react"
import { Card } from "@/components/ui/Card"
import { m } from "framer-motion"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useTranslation } from "react-i18next"
import { motion as motionTokens } from "@/theme/tokens"
import { useChartWidth } from "./useChartWidth"
import { omitWhenReducedMotion } from "@/utils/reducedMotion"

type TrendPoint = { date: string; value: number }
type TextAnchor = "start" | "middle" | "end"

type ActivityTrendChartProps = {
  data: TrendPoint[]
  colorVar?: string
  height?: number
  ariaLabel: string
  formatDate?: (date: string) => string
  /**
   * Fixed value axis, e.g. `[0, 100]` for a percentage series.  Without it
   * the axis is fitted to the data with 10% head-room.
   */
  valueDomain?: readonly [number, number]
}

const PADDING = { top: 12, right: 12, bottom: 28, left: 36 }
const GRID_LINES = 4
// Width the chart is laid out for before it is measured (SSR, first render);
// `height` is the chart height at this width.
const BASE_WIDTH = 400
const LABEL_FONT_SIZE = 11
// Below this width the middle date label would run into the edge labels.
const MIDDLE_LABEL_MIN_WIDTH = 360

export function ActivityTrendChart({
  data,
  colorVar = "var(--activity-present-accent)",
  height = 180,
  ariaLabel,
  formatDate,
  valueDomain,
}: ActivityTrendChartProps) {
  const { t } = useTranslation(["activity"])
  const reduce = useMediaQuery("(prefers-reduced-motion: reduce)")

  // The viewBox follows the rendered width (and keeps the aspect ratio), so
  // one user unit is one CSS pixel and the labels keep their size.
  const [svgRef, chartWidth] = useChartWidth(BASE_WIDTH)
  const chartHeight = Math.round((height * chartWidth) / BASE_WIDTH)

  const { points, yLabels, xLabels, areaPath } = useMemo(() => {
    if (data.length < 2) return { points: "", yLabels: [], xLabels: [], areaPath: "" }

    const values = data.map((d) => d.value)
    const rawMin = Math.min(...values)
    const rawMax = Math.max(...values)
    const padding10 = (rawMax - rawMin) * 0.1 || 5
    const [yMin, yMax] = valueDomain ?? [
      Math.max(0, Math.floor(rawMin - padding10)),
      Math.ceil(rawMax + padding10),
    ]

    const plotW = Math.max(1, chartWidth - PADDING.left - PADDING.right)
    const plotH = Math.max(1, chartHeight - PADDING.top - PADDING.bottom)
    const ySpan = yMax - yMin || 1

    const pts = data.map((d, i) => {
      const x = PADDING.left + (i / (data.length - 1)) * plotW
      const y = PADDING.top + plotH - ((d.value - yMin) / ySpan) * plotH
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

    // X-axis labels: first, middle (when there is room), last.  For a
    // two-point series the middle index is the last point; de-duplicate the
    // source indices so we do not render the same marker twice.  Visible
    // labels are presentation data and must never be used as React identity
    // (repeated dates are valid input).  The edge labels grow inwards so they
    // stay inside the viewBox.
    const lastIndex = data.length - 1
    const middle = chartWidth >= MIDDLE_LABEL_MIN_WIDTH ? [Math.floor(data.length / 2)] : []
    const indices = [...new Set([0, ...middle, lastIndex])]
    const xLabels = indices.map((idx) => {
      const datum = data[idx]!
      const pt = pts[idx]!
      const anchor: TextAnchor = idx === 0 ? "start" : idx === lastIndex ? "end" : "middle"
      return { label: formatDate?.(datum.date) ?? datum.date.slice(5), x: pt.x, anchor }
    })

    return { points: pointsStr, yLabels, xLabels, areaPath }
  }, [data, chartWidth, chartHeight, formatDate, valueDomain])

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
        ref={svgRef}
        viewBox={`0 0 ${chartWidth} ${chartHeight}`}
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
          initial={omitWhenReducedMotion(reduce, { pathLength: 0 })}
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
            fontSize={LABEL_FONT_SIZE}
          >
            {yl.label}
          </text>
        ))}

        {/* X-axis labels */}
        {xLabels.map((xl, index) => (
          <text
            key={`x-label-${index}`}
            x={xl.x}
            y={chartHeight - 6}
            textAnchor={xl.anchor}
            fill="var(--activity-chart-label)"
            fontSize={LABEL_FONT_SIZE}
          >
            {xl.label}
          </text>
        ))}
      </svg>

      {/*
         sr-only data table for screen readers (WCAG 1.1.1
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
