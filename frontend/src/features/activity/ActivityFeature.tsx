import { useRef, type CSSProperties, type KeyboardEvent } from "react"
import { Activity as TimelineIcon } from "lucide-react"
import { cn } from "@/utils/cn"
import useMediaQuery from "@/hooks/useMediaQuery"
import { breakpoints } from "@/theme/tokens"
import FadeSection from "@/components/motion/FadeSection"
import useActivityData from "@/hooks/useActivityData"
import { useActivityComparative } from "@/hooks/useActivityComparative"
import { useSlidingIndicator } from "@/hooks/ui/useSlidingIndicator"
import { Card } from "@/components/ui/Card"
import { PageHeader } from "@/components/ui/PageHeader"

import { ActivityMotivation } from "./components/ActivityMotivation"
import { AttendanceCard } from "./components/AttendanceCard"
import { GradesCard } from "./components/GradesCard"
import { ParticipationCard } from "./components/ParticipationCard"
import { ActivityTrendChart } from "./components/ActivityTrendChart"
import { ActivityBarChart } from "./components/ActivityBarChart"
import { ActivityHeatmap } from "./components/ActivityHeatmap"
import { ActivityComparativeCard } from "./components/ActivityComparativeCard"
import { ActivityExportButton } from "./components/ActivityExportButton"
import { ActivityTimeline } from "./components/ActivityTimeline"
import { ActivityUnavailableCard } from "./components/ActivityUnavailableCard"

// The attendance trend is a daily share in percent.
const PERCENT_DOMAIN = [0, 100] as const

const RETRY_BUTTON_CLASS =
  "min-h-[44px] rounded-lg border border-border-subtle bg-surface px-5 py-2 text-sm font-medium text-text-primary transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"

/**
 * ActivityFeature — Wave 112 SW2 orchestrator.
 *
 * Migrated from `pages/Activity.tsx` (267 lines) into `features/activity/` to
 * match the News/Events pattern. Behaviour is byte-equivalent — the only
 * changes are import paths (relative within the feature) and the removal of
 * <PageLayout> + SEO wrapping (now lives in `pages/Activity.tsx` to keep the
 * feature reusable in non-page contexts like Storybook).
 *
 * Data layer (`useActivityData` + `useActivityComparative`) is internally
 * backed by TanStack Query (`useActivitySummaryQuery`) — see
 * `@/api/hooks/activity` for the queryKey factory and cache behaviour.
 */
export function ActivityFeature() {
  const {
    t,
    period,
    setPeriod,
    attendance,
    grades,
    participation,
    hasInitiallyLoaded,
    hasAnyData,
    isError,
    refetch,
    availability,
    isPartial,
    periodOptions,
    separator,
    formatDate,
    attendanceStatusLabel,
    attendanceTrendData,
    gradesBySubject,
    heatmapData,
    heatmapCoveredFrom,
  } = useActivityData()

  const comparative = useActivityComparative(attendance, grades, participation)
  const hasAvailableActivitySection = Object.values(availability).some(Boolean)

  const reduce = useMediaQuery("(prefers-reduced-motion: reduce)")
  // Range syntax with `width <`, like the messenger: a `max-width` bound also
  // matched exactly 640 and 768 px, where the `sm:` and `md:` layouts (and the
  // bottom nav's `md:hidden`) have already switched.
  const isSm = useMediaQuery(`(width < ${breakpoints.small})`)
  const isMd = useMediaQuery(`(width < ${breakpoints.mobile})`)
  const isXl = useMediaQuery(`(width >= ${breakpoints.desktop})`)
  const isLgCompact = useMediaQuery(`(${breakpoints.tablet} <= width < 1200px)`)
  const ringSize = isSm ? 68 : isMd ? 84 : isLgCompact ? 72 : isXl ? 104 : 96

  const contentRef = useRef<HTMLDivElement>(null)

  // Wave 124 SW1 — replaces framer-motion layoutId="activity-period-indicator"
  // (requires domMax). Single absolutely-positioned indicator slides between
  // active period buttons via CSS transform transition. ResizeObserver-driven
  // re-measurement handles i18n length changes.
  const periodSelectorRef = useRef<HTMLDivElement>(null)
  const periodRect = useSlidingIndicator(periodSelectorRef, period)

  const handlePeriodKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    let nextIndex: number | null = null
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % periodOptions.length
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + periodOptions.length) % periodOptions.length
    } else if (event.key === "Home") {
      nextIndex = 0
    } else if (event.key === "End") {
      nextIndex = periodOptions.length - 1
    }
    if (nextIndex === null) return
    event.preventDefault()
    const nextOption = periodOptions[nextIndex]!
    setPeriod(nextOption.value)
    const radios = periodSelectorRef.current!.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    radios[nextIndex]!.focus()
  }

  return (
    <div className="activity-theme relative w-full overflow-x-clip py-6 sm:py-8 md:py-10 px-4 sm:px-6 md:px-10 lg:px-14">
      <div ref={contentRef} className="relative">
        {/* ── Header ──────────────────────────────── */}
        <PageHeader
          icon={TimelineIcon}
          title={t("activity:title")}
          badge={t("activity:hero.badge")}
          className="mb-4"
          actions={<ActivityExportButton contentRef={contentRef} />}
        />

        {/* ── Motivation ──────────────────────────── */}
        {!isError && hasAnyData && (
          <ActivityMotivation
            attendance={attendance}
            grades={grades}
            participation={participation}
            hasInitiallyLoaded={hasInitiallyLoaded}
          />
        )}

        {/* ── Period Selector ────────────────────────
            Wave 124 SW1 — refactored from framer-motion layoutId to CSS
            sliding indicator. Same UX, no domMax features. */}
        <FadeSection delay="100ms">
          <div
            ref={periodSelectorRef}
            className="relative isolate mb-6 flex w-fit max-w-full items-center gap-1 overflow-x-auto rounded-full border border-border-subtle bg-surface p-1 print:hidden"
            role="radiogroup"
            aria-label={t("activity:a11y.periodSelector")}
          >
            {periodRect && (
              <span
                aria-hidden="true"
                className="absolute left-0 top-0 rounded-full bg-brand-solid z-negative"
                style={{
                  transform: `translate3d(${periodRect.left}px, ${periodRect.top}px, 0)`,
                  width: periodRect.width,
                  height: periodRect.height,
                  transition: reduce
                    ? "none"
                    : "transform 280ms cubic-bezier(0.34, 1.3, 0.64, 1), width 280ms cubic-bezier(0.34, 1.3, 0.64, 1), height 280ms cubic-bezier(0.34, 1.3, 0.64, 1)",
                }}
              />
            )}
            {periodOptions.map((option, index) => (
              <button
                key={option.value}
                data-tab-key={option.value}
                type="button"
                role="radio"
                aria-checked={period === option.value}
                tabIndex={period === option.value ? 0 : -1}
                onClick={() => setPeriod(option.value)}
                onKeyDown={(event) => handlePeriodKeyDown(index, event)}
                className={cn(
                  "relative min-h-[44px] rounded-full border-0 px-4 py-1.5 text-sm font-medium transition-colors duration-rapid",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand",
                  period === option.value
                    ? cn("text-on-brand", !periodRect && "bg-brand-solid")
                    : "bg-transparent text-text-primary hover:text-brand"
                )}
              >
                <span className="relative z-base">{option.label}</span>
              </button>
            ))}
          </div>
        </FadeSection>

        {isError && (
          <Card role="alert" padding="none" className="mb-8 items-center gap-3 p-6 text-center">
            <h2 className="text-lg font-semibold text-text-primary">{t("activity:error.title")}</h2>
            <p className="text-sm text-text-secondary">{t("activity:error.description")}</p>
            <button type="button" onClick={() => void refetch()} className={RETRY_BUTTON_CLASS}>
              {t("activity:error.retry")}
            </button>
          </Card>
        )}

        {!isError && hasInitiallyLoaded && !hasAnyData && !isPartial && (
          <Card as="section" padding="none" className="mb-8 p-8 text-center" aria-live="polite">
            <h2 className="text-lg font-semibold text-text-primary">{t("activity:empty.title")}</h2>
            <p className="mt-2 text-sm text-text-secondary">{t("activity:empty.description")}</p>
          </Card>
        )}

        {!isError && isPartial && (
          <Card
            role="status"
            padding="none"
            className="mb-6 gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <p className="font-medium text-text-primary">{t("activity:partial.title")}</p>
              <p className="text-sm text-text-secondary">{t("activity:partial.description")}</p>
            </div>
            <button
              type="button"
              onClick={() => void refetch()}
              className={cn(RETRY_BUTTON_CLASS, "shrink-0")}
            >
              {t("activity:partial.retry")}
            </button>
          </Card>
        )}

        {/* ── Stat Cards ──────────────────────────── */}
        {!isError &&
          (!hasInitiallyLoaded || hasAnyData || isPartial || hasAvailableActivitySection) && (
            <section aria-label={t("activity:title")} className="mb-8 md:mb-10">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 md:gap-6">
                <div
                  className="activity-card-container activity-stagger-item"
                  style={{ "--stagger-index": 0 } as CSSProperties}
                >
                  {!hasInitiallyLoaded || availability.attendance ? (
                    <AttendanceCard
                      attendance={attendance}
                      hasInitiallyLoaded={hasInitiallyLoaded}
                      ringSize={ringSize}
                    />
                  ) : (
                    <ActivityUnavailableCard title={t("activity:sections.attendance.title")} />
                  )}
                </div>
                <div
                  className="activity-card-container activity-stagger-item"
                  style={{ "--stagger-index": 1 } as CSSProperties}
                >
                  {!hasInitiallyLoaded || availability.grades ? (
                    <GradesCard
                      grades={grades}
                      hasInitiallyLoaded={hasInitiallyLoaded}
                      ringSize={ringSize}
                    />
                  ) : (
                    <ActivityUnavailableCard title={t("activity:sections.grades.title")} />
                  )}
                </div>
                <div
                  className="activity-card-container activity-stagger-item"
                  style={{ "--stagger-index": 2 } as CSSProperties}
                >
                  {!hasInitiallyLoaded || availability.participation ? (
                    <ParticipationCard
                      participation={participation}
                      hasInitiallyLoaded={hasInitiallyLoaded}
                      separator={separator}
                      ringSize={ringSize}
                    />
                  ) : (
                    <ActivityUnavailableCard title={t("activity:sections.participation.title")} />
                  )}
                </div>
              </div>
            </section>
          )}

        {/* ── Charts ──────────────────────────────── */}
        {hasInitiallyLoaded && hasAnyData && !isError && (
          <FadeSection delay="140ms">
            <section aria-label={t("activity:charts.title")} className="mb-8 md:mb-10">
              <h2 className="mb-4 text-lg font-semibold text-text-primary">
                {t("activity:charts.title")}
              </h2>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-6">
                <div
                  className="activity-stagger-item"
                  style={{ "--stagger-index": 3 } as CSSProperties}
                >
                  {availability.attendance ? (
                    <ActivityTrendChart
                      data={attendanceTrendData}
                      colorVar="var(--activity-present-accent)"
                      ariaLabel={t("activity:a11y.attendanceTrend")}
                      formatDate={formatDate}
                      valueDomain={PERCENT_DOMAIN}
                    />
                  ) : (
                    <ActivityUnavailableCard title={t("activity:charts.attendanceTrend")} />
                  )}
                </div>
                <div
                  className="activity-stagger-item"
                  style={{ "--stagger-index": 4 } as CSSProperties}
                >
                  {availability.grades ? (
                    <ActivityBarChart
                      data={gradesBySubject}
                      colorVar="var(--activity-grade-accent)"
                      ariaLabel={t("activity:a11y.gradesBySubject")}
                    />
                  ) : (
                    <ActivityUnavailableCard title={t("activity:charts.gradesBySubject")} />
                  )}
                </div>
              </div>
            </section>
          </FadeSection>
        )}

        {/* ── Heatmap Calendar ────────────────────── */}
        {hasInitiallyLoaded && hasAnyData && !isError && (
          <FadeSection delay="180ms">
            <section className="mb-8 md:mb-10">
              <ActivityHeatmap
                data={heatmapData}
                period={period}
                ariaLabel={t("activity:a11y.heatmapCalendar")}
                coveredFrom={heatmapCoveredFrom}
              />
            </section>
          </FadeSection>
        )}

        {/* ── Comparative Analytics ────────────────── */}
        {hasInitiallyLoaded && hasAnyData && !isError && comparative.hasData && (
          <FadeSection delay="200ms">
            <section aria-label={t("activity:comparative.title")} className="mb-8 md:mb-10">
              <h2 className="mb-4 text-lg font-semibold text-text-primary">
                {t("activity:comparative.title")}
              </h2>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 md:gap-6">
                <div
                  className="activity-stagger-item"
                  style={{ "--stagger-index": 5 } as CSSProperties}
                >
                  {availability.attendance && (
                    <ActivityComparativeCard
                      label={t("activity:comparative.attendanceLabel")}
                      current={comparative.attendance.current}
                      previous={comparative.attendance.previous}
                      delta={comparative.attendance.delta}
                      format="percent"
                      colorVar="var(--activity-present-accent)"
                    />
                  )}
                </div>
                <div
                  className="activity-stagger-item"
                  style={{ "--stagger-index": 6 } as CSSProperties}
                >
                  {availability.grades && (
                    <ActivityComparativeCard
                      label={t("activity:comparative.gradesLabel")}
                      current={comparative.grades.current}
                      previous={comparative.grades.previous}
                      delta={comparative.grades.delta}
                      format="decimal"
                      colorVar="var(--activity-grade-accent)"
                    />
                  )}
                </div>
                <div
                  className="activity-stagger-item"
                  style={{ "--stagger-index": 7 } as CSSProperties}
                >
                  {availability.participation && (
                    <ActivityComparativeCard
                      label={t("activity:comparative.participationLabel")}
                      current={comparative.participation.current}
                      previous={comparative.participation.previous}
                      delta={comparative.participation.delta}
                      format="count"
                      colorVar="var(--activity-participation-accent)"
                    />
                  )}
                </div>
              </div>
            </section>
          </FadeSection>
        )}

        {/* ── Timeline ────────────────────────────── */}
        {!isError && hasAnyData && (
          <ActivityTimeline
            attendance={attendance}
            grades={grades}
            participation={participation}
            hasInitiallyLoaded={hasInitiallyLoaded}
            attendanceStatusLabel={attendanceStatusLabel}
            formatDate={formatDate}
          />
        )}
      </div>
    </div>
  )
}
