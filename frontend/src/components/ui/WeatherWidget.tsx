import {
  Cloud,
  CloudFog,
  CloudLightning,
  CloudRain,
  Snowflake,
  Sun,
  Thermometer,
  type LucideIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/Badge"
import { Skeleton } from "@/components/ui/Skeleton"
import { Tooltip } from "@/components/ui/Tooltip"
import { useWeather } from "@/hooks/useWeather"
import { useTranslation } from "react-i18next"
import { cn } from "@/utils/cn"
import { useLocaleFormatters } from "@/i18n/formatters"

type WeatherWidgetProps = {
  className?: string
}

const TEMPERATURE_PRECISION = 0

// Line icons in a text token colour, keyed by the condition suffix of
// utils/weatherIcons. The colour emoji they replace (a pale lilac cloud, a
// white snowflake) all but vanished on the light chip.
const CONDITION_ICONS = new Map<string, LucideIcon>([
  ["clear", Sun],
  ["mostlyClear", Sun],
  ["cloudy", Cloud],
  ["fog", CloudFog],
  ["drizzle", CloudRain],
  ["freezingDrizzle", CloudRain],
  ["rain", CloudRain],
  ["freezingRain", CloudRain],
  ["rainShowers", CloudRain],
  ["snow", Snowflake],
  ["snowGrains", Snowflake],
  ["snowShowers", Snowflake],
  ["thunderstorm", CloudLightning],
  ["thunderstormHail", CloudLightning],
])

const isFiniteNumber = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value)

export default function WeatherWidget({ className }: WeatherWidgetProps) {
  const { data, isLoading } = useWeather()
  const { t } = useTranslation(["dashboard", "common"])
  const { formatNumber } = useLocaleFormatters()

  const wrapperClassName = cn("inline-flex", className)

  if (isLoading) {
    return (
      <span className={wrapperClassName}>
        <Skeleton
          rounded="full"
          ariaLabel={t("common:loading")}
          className="chip-weather__skeleton h-8 w-[5.5rem]"
        />
      </span>
    )
  }

  if (!data || !isFiniteNumber(data.temperatureC)) {
    return null
  }

  const conditionText = t(data.translationKey, {
    defaultValue: data.conditionLabel,
  })

  const labelText = t("dashboard:weather.label")

  const roundedTemperature = Math.round(data.temperatureC)
  const signedTemperature = formatNumber(roundedTemperature, {
    maximumFractionDigits: TEMPERATURE_PRECISION,
    signDisplay: "always",
  })
  const displayTemperature = `${signedTemperature}°`

  const tooltipContent = t("dashboard:weather.tooltip", {
    label: labelText,
    condition: conditionText,
    temperature: displayTemperature,
    defaultValue: `${conditionText} · ${displayTemperature}`,
  })

  const ariaLabel = t("dashboard:weather.aria.status", {
    label: labelText,
    condition: conditionText,
    temperature: signedTemperature,
    defaultValue: `${conditionText}. Temperature ${signedTemperature}°C.`,
  })

  const ConditionIcon = CONDITION_ICONS.get(data.translationKeySuffix) ?? Thermometer

  return (
    <span className={wrapperClassName}>
      <Tooltip content={tooltipContent}>
        {/* The reading sits in the greeting's meta row, so it keeps the row's
            body size beside the week and date instead of the small chip size. */}
        <Badge
          size="sm"
          className="chip-weather focus-ring-premium text-base"
          aria-live="polite"
          aria-label={ariaLabel}
          role="status"
          tabIndex={0}
          data-animation={data.animation}
          leadingIcon={
            <ConditionIcon
              size={16}
              aria-hidden="true"
              className="chip-weather__icon text-text-secondary"
            />
          }
        >
          <span className="chip-weather__temp" aria-hidden>
            {displayTemperature}
          </span>
        </Badge>
      </Tooltip>
    </span>
  )
}
