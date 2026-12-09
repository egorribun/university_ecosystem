import type { User } from "@/types/User"
import { useTranslation } from "react-i18next"
import { useMemo } from "react"
import { Badge } from "@/components/ui/Badge"
import WeatherWidget from "@/components/ui/WeatherWidget"
import { Sparkles } from "lucide-react"
import { useGreeting } from "@/hooks/useGreeting"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { isoWeekNumber, nowParity } from "@/utils/scheduleUtils"
import { Skeleton } from "@/components/ui/Skeleton"

interface DashboardHeroProps {
  user: User | null
  time: Date
  hh: string
  mm: string
  dateStr: string
  isClockReady?: boolean
  isNarrow?: boolean
  prefersReducedMotion?: boolean
  /** Wave 54: Stories slot — rendered inside hero flex-row at ≥1220px */
  storiesSlot?: React.ReactNode
}

export function DashboardHero({
  user,
  time,
  hh,
  mm,
  dateStr,
  isClockReady = true,
  storiesSlot,
}: DashboardHeroProps) {
  const { t } = useTranslation(["dashboard", "common"])
  // The greeting, ISO week and parity read the campus calendar and clock, like
  // the schedule page and the clock/date this header shows; the browser clock
  // is only the fallback while the campus zone is unavailable.
  const timeZone = useCampusTimezone()
  const { greeting, greetingKey, specialKey, emoji } = useGreeting(time, timeZone)
  const greetingText = `${greeting}${user?.full_name ? `, ${user.full_name.split(" ")[0]}` : ""}!`
  const lastSpace = greetingText.lastIndexOf(" ")
  const greetingHead = greetingText.slice(0, lastSpace + 1)
  const greetingTail = greetingText.slice(lastSpace + 1)

  // Wave 49: Academic week number + parity (replaces day progress ring)
  const weekNumber = useMemo(() => isoWeekNumber(time, timeZone), [time, timeZone])
  const parity = isClockReady ? nowParity(time, timeZone) : null

  // CLS reservations. Below `md` the clock, week, weather and date row can wrap
  // onto more lines once the clock is ready, so the section reserves the loaded
  // phone height; from `md` that row stays on one line. The greeting reserves
  // two lines only below `md`, where it wraps; from `md` it fits on one line.
  return (
    <section className="relative flex w-full flex-col px-4 pb-3 pt-5 text-text-primary sm:px-6 md:px-10 lg:px-14 min-h-[244px] md:min-h-0">
      <div className="relative z-deep">
        {/* The same padding rhythm as the dashboard cards below. */}
        <header
          className={`relative rounded-xl border border-border-subtle bg-surface p-6 md:p-7 greeting-${isClockReady ? greetingKey : "night"}`}
        >
          {/* Wave 54: flex-row at ≥1220px — greeting left, stories right */}
          <div className="relative flex flex-col gap-4 min-[1220px]:flex-row min-[1220px]:items-center min-[1220px]:gap-6">
            <div className="shrink-0 space-y-4">
              <h1
                className="font-semibold leading-[1.15] tracking-tight min-h-[2lh] md:min-h-[1lh]"
                style={{ fontSize: "clamp(1.75rem, 3vw, 2.75rem)" }}
                aria-busy={!isClockReady}
                aria-label={!isClockReady ? t("common:aria.loadingGreeting") : undefined}
              >
                {isClockReady ? (
                  <>
                    {specialKey && (
                      <span className="mr-2 inline-flex text-warning-text">
                        {/* Sized in em so it never makes the line taller. */}
                        <Sparkles className="size-[0.8em]" aria-hidden="true" />
                      </span>
                    )}
                    {greetingHead}
                    {/* The last word, "!" and the emoji never break apart, so
                        the emoji cannot wrap onto a line of its own. */}
                    <span className="whitespace-nowrap">
                      {greetingTail}
                      {emoji && (
                        <span className="ml-2 inline-block" aria-hidden="true">
                          {emoji}
                        </span>
                      )}
                    </span>
                  </>
                ) : (
                  // Exactly one line box tall, so the heading keeps its height
                  // when the greeting replaces the placeholder.
                  <span
                    aria-hidden="true"
                    className="skeleton inline-block h-[1lh] rounded-(--radius-md) bg-surface-hover animate-pulse align-top"
                    style={{ width: "14rem" }}
                  />
                )}
              </h1>
              {!isClockReady && (
                <span
                  className="sr-only"
                  role="status"
                  aria-live="polite"
                  aria-label={t("common:aria.loadingGreeting")}
                >
                  {t("common:aria.loadingGreeting")}
                </span>
              )}
              <div
                className="flex min-h-[40px] flex-wrap items-center gap-x-4 gap-y-2"
                role="status"
                aria-live="polite"
              >
                <Badge
                  size="sm"
                  className="shrink-0 text-text-primary"
                  aria-label={
                    isClockReady ? t("common:ariaCurrentTime") : t("common:aria.loadingTime")
                  }
                >
                  <span className="flex items-baseline gap-1.5 text-xl leading-none tabular-nums">
                    <span>{isClockReady ? hh : "--"}</span>
                    <span aria-hidden="true" className="inline-block opacity-soft">
                      :
                    </span>
                    <span>{isClockReady ? mm : "--"}</span>
                  </span>
                </Badge>
                {isClockReady ? (
                  <span className="shrink-0 text-base text-text-secondary">
                    {t("dashboard:academicWeek", { week: weekNumber })}
                    {" · "}
                    <span className="text-brand">
                      {parity === "even" ? t("dashboard:parityEven") : t("dashboard:parityOdd")}
                    </span>
                  </span>
                ) : (
                  <Skeleton width="5rem" height="1rem" />
                )}
                <WeatherWidget className="shrink-0" />
                <span className="text-base text-text-secondary">
                  {isClockReady ? (
                    dateStr
                  ) : (
                    <Skeleton width="8rem" height="1rem" ariaLabel={t("common:aria.loadingDate")} />
                  )}
                </span>
              </div>
            </div>

            {/* Wave 54: Stories — flex-1 with min-w-0 for scroll, NO overflow-hidden (FIX-54-01).
                The strip stays inside the card's padding; beside the greeting
                it shows whole circles only (`fitWholeStories` in the slot). */}
            {storiesSlot && (
              <div className="relative z-10 min-[1220px]:flex-1 min-[1220px]:min-w-0 min-[1220px]:self-center">
                {storiesSlot}
              </div>
            )}
          </div>
        </header>
      </div>
    </section>
  )
}
