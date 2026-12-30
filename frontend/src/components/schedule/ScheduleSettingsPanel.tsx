import { useCallback, useState } from "react"
import useFocusTrap from "@/hooks/useFocusTrap"
import { useTranslation } from "react-i18next"
import { AnimatePresence, m } from "framer-motion"
import useMediaQuery from "@/hooks/useMediaQuery"
import {
  X as CloseIcon,
  Eye as VisibleIcon,
  EyeOff as HiddenIcon,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
} from "lucide-react"
import { BodyPortal } from "@/components/ui/BodyPortal"
import { ExportDropdown } from "@/components/schedule/ExportDropdown"
import { cn } from "@/utils/cn"
import {
  useWeekOffset,
  useHiddenWeekdays,
  useScheduleDisplayPreferences,
  useScheduleUIActions,
} from "@/stores/scheduleUIStore"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

interface ScheduleSettingsPanelProps {
  open: boolean
  onClose: () => void
  weekdayLabels: string[]
  /** Parity selector */
  currentParity: "odd" | "even" | null
  setCurrentParity: (p: "odd" | "even") => void
  /** Export grid ref */
  gridRef?: React.RefObject<HTMLElement | null>
  googleCalendarUrl?: string | null
  googleCalendarDisabledReason?: string
}

export function ScheduleSettingsPanel({
  open,
  onClose,
  weekdayLabels,
  currentParity,
  setCurrentParity,
  gridRef,
  googleCalendarUrl,
  googleCalendarDisabledReason,
}: ScheduleSettingsPanelProps) {
  const { t } = useTranslation(["schedule", "common"])
  const prefersReduced = useMediaQuery("(prefers-reduced-motion: reduce)")
  const [menuPortalRoot, setMenuPortalRoot] = useState<HTMLDivElement | null>(null)

  const weekOffset = useWeekOffset()
  const hiddenWeekdays = useHiddenWeekdays()
  const { showPastLessons, compactMode } = useScheduleDisplayPreferences()
  const {
    toggleWeekday,
    togglePastLessons,
    toggleCompactMode,
    nextWeek,
    previousWeek,
    goToCurrentWeek,
  } = useScheduleUIActions()

  const handleClose = useCallback(() => onClose(), [onClose])

  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open,
    onDeactivate: handleClose,
  })

  return (
    <BodyPortal>
      <AnimatePresence>
        {open && (
          <m.div
            key="schedule-settings"
            className="fixed inset-0 z-modal flex items-center justify-center p-4 print:hidden"
            initial={reducedMotionInitial(prefersReduced, { opacity: 0 })}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reducedMotionTransition(prefersReduced, { duration: 0.2 })}
          >
            {/* Scrim */}
            <div
              className="absolute inset-0 bg-drawer-overlay"
              onClick={handleClose}
              aria-hidden="true"
            />

            <div
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="settings-panel-title"
              aria-describedby="settings-panel-description"
              className="relative flex w-full max-w-[28rem] md:max-w-[32rem] max-h-[min(85vh,52rem)]"
            >
              {/* Dialog */}
              <m.div
                className="flex w-full max-h-full flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface shadow-xs"
                initial={reducedMotionInitial(prefersReduced, { scale: 0.95, y: 8, opacity: 0 })}
                animate={{ scale: 1, y: 0, opacity: 1 }}
                exit={reducedMotionExit(prefersReduced, { scale: 0.95, y: 8, opacity: 0 })}
                transition={reducedMotionTransition(prefersReduced, {
                  type: "spring",
                  stiffness: 400,
                  damping: 30,
                })}
              >
                <p id="settings-panel-description" className="sr-only">
                  {t("schedule:settings.title")}
                </p>
                {/* ── Header ──────────────────────────────────── */}
                <div className="relative z-surface px-6 pt-5 pb-4">
                  <div className="flex items-center justify-between">
                    <h2
                      id="settings-panel-title"
                      className="text-lg md:text-xl font-semibold text-text-primary tracking-tight"
                    >
                      {t("schedule:settings.title")}
                    </h2>
                    <button
                      type="button"
                      onClick={handleClose}
                      aria-label={t("common:buttons.close")}
                      className="flex h-8 w-8 min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-brand"
                    >
                      <CloseIcon size={16} aria-hidden="true" />
                    </button>
                  </div>
                  <div className="mt-4 h-px bg-border-subtle" aria-hidden="true" />
                </div>

                {/* ── Content ─────────────────────────────────── */}
                <div className="relative z-surface flex-1 min-h-0 overflow-y-auto px-6 pb-6 space-y-6">
                  {/* ── Week navigation ── */}
                  <section>
                    <h3 className="mb-3 text-sm font-medium text-text-secondary">
                      {t("schedule:toolbar.weekNavLabel")}
                    </h3>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={previousWeek}
                        aria-label={t("schedule:toolbar.prevWeek")}
                        className="flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-border-subtle bg-surface text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-brand"
                      >
                        <ChevronLeft size={16} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={goToCurrentWeek}
                        className={cn(
                          "relative min-h-11 flex-1 rounded-lg border px-4 py-2.5 text-center text-sm font-medium transition-colors",
                          weekOffset === 0
                            ? "border-transparent bg-brand-solid text-on-brand"
                            : "border-border-subtle bg-surface text-text-primary hover:bg-surface-hover"
                        )}
                      >
                        {weekOffset > 0
                          ? t("schedule:toolbar.weekOffset", { offset: `+${weekOffset}` })
                          : weekOffset < 0
                            ? t("schedule:toolbar.weekOffset", { offset: String(weekOffset) })
                            : t("schedule:toolbar.thisWeek")}
                      </button>
                      <button
                        type="button"
                        onClick={nextWeek}
                        aria-label={t("schedule:toolbar.nextWeek")}
                        className="flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-border-subtle bg-surface text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-brand"
                      >
                        <ChevronRight size={16} aria-hidden="true" />
                      </button>
                      {weekOffset !== 0 && (
                        <button
                          type="button"
                          onClick={goToCurrentWeek}
                          aria-label={t("schedule:toolbar.goToToday")}
                          className="flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-border-subtle bg-surface text-brand transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-brand"
                        >
                          <RotateCcw size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </section>

                  <div className="h-px bg-border-subtle" aria-hidden="true" />

                  {/* ── Parity selector ── */}
                  <section>
                    <h3 className="mb-3 text-sm font-medium text-text-secondary">
                      {t("schedule:parity.label")}
                    </h3>
                    {currentParity === null && (
                      <p role="status" className="mb-2 text-sm text-text-secondary">
                        {t("schedule:parity.all")}
                      </p>
                    )}
                    {/* The selected parity takes the primary fill of the current-week
                      button above and of FilterChip; the switch crossfades
                      through transition-colors. */}
                    <div className="flex gap-2">
                      {(["odd", "even"] as const).map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => setCurrentParity(p)}
                          aria-pressed={currentParity === p}
                          className={cn(
                            "min-h-11 flex-1 rounded-lg border px-4 py-2.5 text-sm font-medium transition-colors duration-fast",
                            currentParity === p
                              ? "border-transparent bg-brand-solid text-on-brand"
                              : "border-border-subtle bg-surface text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                          )}
                        >
                          {t(`schedule:parity.${p}`)}
                        </button>
                      ))}
                    </div>
                  </section>

                  <div className="h-px bg-border-subtle" aria-hidden="true" />

                  {/* ── Export ── */}
                  <section>
                    <h3 className="mb-3 text-sm font-medium text-text-secondary">
                      {t("schedule:toolbar.export")}
                    </h3>
                    <ExportDropdown
                      gridRef={gridRef}
                      className="w-full"
                      googleCalendarUrl={googleCalendarUrl}
                      googleCalendarDisabledReason={googleCalendarDisabledReason}
                      portalRoot={menuPortalRoot}
                    />
                  </section>

                  <div className="h-px bg-border-subtle" aria-hidden="true" />

                  {/* ── Visible days ── */}
                  <section>
                    <h3 className="mb-3 text-sm font-medium text-text-secondary">
                      {t("schedule:settings.hiddenDays")}
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {weekdayLabels.map((label, idx) => {
                        const isHidden = hiddenWeekdays.includes(idx)
                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => toggleWeekday(idx)}
                            className={cn(
                              "flex min-h-11 w-full items-center gap-3 rounded-lg border border-border-subtle px-4 py-3 text-left text-sm font-medium transition-colors duration-fast",
                              isHidden
                                ? "bg-transparent text-text-tertiary"
                                : "bg-surface text-text-primary hover:bg-surface-hover"
                            )}
                            aria-pressed={!isHidden}
                          >
                            {isHidden ? (
                              <HiddenIcon
                                size={16}
                                className="text-text-tertiary"
                                aria-hidden="true"
                              />
                            ) : (
                              <VisibleIcon size={16} className="text-brand" aria-hidden="true" />
                            )}
                            {label}
                          </button>
                        )
                      })}
                    </div>
                  </section>

                  <div className="h-px bg-border-subtle" aria-hidden="true" />

                  {/* ── Toggle options ── */}
                  <section>
                    <h3 className="mb-3 text-sm font-medium text-text-secondary">
                      {t("schedule:toolbar.settings")}
                    </h3>
                    <div className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border-subtle bg-surface">
                      {/* Compact mode */}
                      <label className="flex cursor-pointer items-center justify-between px-4 py-3.5 transition-colors hover:bg-surface-hover">
                        <span className="text-sm font-medium text-text-primary">
                          {t("schedule:settings.compactMode")}
                        </span>
                        <input
                          type="checkbox"
                          checked={compactMode}
                          onChange={toggleCompactMode}
                          className="sched-toggle-input h-5 w-10 appearance-none rounded-full bg-surface-hover transition-colors checked:bg-brand-solid focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1 cursor-pointer"
                        />
                      </label>
                      {/* Show past lessons */}
                      <label className="flex cursor-pointer items-center justify-between px-4 py-3.5 transition-colors hover:bg-surface-hover">
                        <span className="text-sm font-medium text-text-primary">
                          {t("schedule:settings.showPast")}
                        </span>
                        <input
                          type="checkbox"
                          checked={showPastLessons}
                          onChange={togglePastLessons}
                          className="sched-toggle-input h-5 w-10 appearance-none rounded-full bg-surface-hover transition-colors checked:bg-brand-solid focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1 cursor-pointer"
                        />
                      </label>
                    </div>
                  </section>
                </div>
              </m.div>
              <div ref={setMenuPortalRoot} />
            </div>
          </m.div>
        )}
      </AnimatePresence>
    </BodyPortal>
  )
}
