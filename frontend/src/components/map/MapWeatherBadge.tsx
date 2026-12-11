/**
 * MapWeatherBadge.tsx — Compact weather indicator with expandable panel.
 * Click to expand → MapWeatherPanel with detailed forecast.
 * Wave 106; Wave 108 — click-to-expand panel.
 */

import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Sun,
  Moon,
  Cloud,
  CloudRain,
  Snowflake,
  CloudFog,
  CloudLightning,
  type LucideIcon,
} from "lucide-react"
import { useMapWeather } from "@/hooks/useMapWeather"
import { Skeleton } from "@/components/ui/Skeleton"
import { MapWeatherPanel } from "./MapWeatherPanel"

const CONDITION_ICONS: Record<string, { day: LucideIcon; night: LucideIcon }> = {
  clear: { day: Sun, night: Moon },
  cloudy: { day: Cloud, night: Cloud },
  rain: { day: CloudRain, night: CloudRain },
  snow: { day: Snowflake, night: Snowflake },
  fog: { day: CloudFog, night: CloudFog },
  storm: { day: CloudLightning, night: CloudLightning },
}

export function MapWeatherBadge() {
  const { t } = useTranslation("map")
  const { data, isLoading } = useMapWeather()
  const [isExpanded, setIsExpanded] = useState(false)
  const dismissBoundaryRef = useRef<HTMLButtonElement>(null)

  // Hold the pill's row while the forecast loads, so the search row and the
  // map below do not jump down when it arrives.
  if (isLoading) {
    return (
      <div className="mb-4" data-testid="map-weather-placeholder">
        <Skeleton rounded="full" className="h-11 w-20 sm:w-28" />
      </div>
    )
  }
  if (!data) return null

  const icons = CONDITION_ICONS[data.condition] ?? CONDITION_ICONS.clear!
  const Icon = data.isDay ? icons.day : icons.night
  const conditionText = t(`weather.${data.condition}`)
  const temperatureText = `${data.temperature > 0 ? "+" : ""}${data.temperature}°`

  return (
    <div className="relative mb-4">
      <button
        ref={dismissBoundaryRef}
        type="button"
        aria-expanded={isExpanded}
        aria-label={t("weather.ariaLabel", { condition: conditionText, temp: temperatureText })}
        className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full border border-border-subtle bg-surface px-3 text-xs text-text-primary transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
        onClick={() => setIsExpanded((prev) => !prev)}
      >
        <Icon size={14} strokeWidth={2.5} />
        <span className="font-medium">{temperatureText}</span>
        <span className="hidden sm:inline text-[var(--text-tertiary)]">{conditionText}</span>
      </button>

      <MapWeatherPanel
        data={data}
        open={isExpanded}
        onClose={() => setIsExpanded(false)}
        dismissBoundaryRef={dismissBoundaryRef}
      />
    </div>
  )
}
