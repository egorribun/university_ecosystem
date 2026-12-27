import { useMemo, type CSSProperties } from "react"
import { useTranslation } from "react-i18next"
import { motion as motionTokens } from "@/theme/tokens"
import { useAnimatedFloat } from "@/hooks/useAnimatedFloat"
import { formatDecimal } from "@/utils/formatDecimal"

// Refactored from framer-motion useMotionValue/useTransform/
// animate (require domMax) to shared rAF helper in @/hooks/useAnimatedFloat.
// Same easeOutExpo formula + same durationLazy (0.9s) as the prior framer
// animate() call. UX-equivalent. useReducedMotion handled inside the helper.
function useAnimatedNumber(
  target: number,
  duration: number = motionTokens.durationLazy,
  fraction = 0
) {
  const val = useAnimatedFloat(target, duration)
  const { i18n } = useTranslation()
  return formatDecimal(Number(val), fraction, i18n)
}

type AnimatedRingMode = "percent" | "gauge" | "count"

type AnimatedRingProps = {
  /** Current value */
  value: number
  /** Maximum value (used by gauge/count modes to calculate fill %) */
  max?: number
  /** Display mode: percent (default), gauge (value/max), count (raw number) */
  mode?: AnimatedRingMode
  /** Ring diameter in px */
  size?: number
  /** CSS color for the ring stroke — uses --_ring-color CSS variable */
  colorVar?: string
  /** Fraction digits for inner label */
  fraction?: number
  /** Accessible label for the SVG gauge (WCAG) */
  ariaLabel?: string
}

const RING_STROKE_WIDTH = 8

export default function AnimatedRing({
  value,
  max = 100,
  mode = "percent",
  size = 96,
  colorVar,
  fraction,
  ariaLabel,
}: AnimatedRingProps) {
  const { i18n } = useTranslation()
  const stroke = RING_STROKE_WIDTH
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r

  // Compute fill percentage based on mode
  const fillPercent = useMemo(() => {
    if (mode === "percent") return Math.max(0, Math.min(100, value))
    // gauge and count modes: fill is value/max (goal)
    return max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
  }, [mode, value, max])

  const animatedFillPercent = useAnimatedFloat(fillPercent, motionTokens.durationLazy)
  const dash = c - (Math.max(0, Math.min(100, animatedFillPercent)) / 100) * c

  // Inner label text — NaN guard (M6)
  const safeValue = Number.isFinite(value) ? value : 0
  const innerLabel =
    mode === "percent"
      ? `${Math.round(safeValue)}%`
      : mode === "gauge"
        ? formatDecimal(safeValue, fraction ?? 1, i18n)
        : `${Math.round(safeValue)}`

  // Sub-label (below number) for gauge mode
  const subLabel =
    mode === "gauge" ? `/ ${max === 4 ? formatDecimal(max, 1, i18n) : String(max)}` : null

  const strokeColor = colorVar ?? "var(--activity-present-accent)"

  return (
    <div
      className="relative shrink-0"
      style={{ width: size, height: size, "--_ring-color": strokeColor } as CSSProperties}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="block"
        role="img"
        aria-label={ariaLabel}
      >
        <circle
          className="activity-ring-track"
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={stroke}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={dash}
        />
      </svg>
      <div
        className="absolute inset-0 flex flex-col items-center justify-center"
        style={{ fontSize: Math.round(size * 0.17) }}
      >
        <span className="font-semibold tracking-tight tabular-nums lining-nums text-text-primary leading-none">
          {innerLabel}
        </span>
        {subLabel && (
          <span className="text-[0.55em] text-text-secondary leading-none">{subLabel}</span>
        )}
      </div>
    </div>
  )
}

export { useAnimatedNumber }
