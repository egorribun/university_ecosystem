import { useCallback, useEffect, useEffectEvent, useState, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"
import { AnimatePresence, m } from "framer-motion"
import "@/styles/tokens/schedule.css"
import { PageLayout } from "@/components/layout/PageLayout"
import useMediaQuery from "@/hooks/useMediaQuery"
import { breakpoints } from "@/theme/tokens"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { useScheduleData } from "@/hooks/useScheduleData"
import { ScheduleSkeleton } from "@/components/schedule/ScheduleSkeleton"
import { SkeletonMorph } from "@/components/ui/SkeletonMorph"
import FadeSection from "@/components/motion/FadeSection"
import { SchedulePageProvider, useSchedulePage } from "@/contexts/SchedulePageContext"
import { ScheduleHeader } from "@/components/schedule/ScheduleHeader"
import { ScheduleDesktopTable } from "@/components/schedule/ScheduleDesktopTable"
import { ScheduleMobileView } from "@/components/schedule/ScheduleMobileView"
import { ScheduleDialogs } from "@/components/schedule/ScheduleDialogs"
import { ScheduleShortcutsOverlay } from "@/components/schedule/ScheduleShortcutsOverlay"
import { ScheduleMiniCalendar } from "@/components/schedule/ScheduleMiniCalendar"
import { ScheduleSettingsPanel } from "@/components/schedule/ScheduleSettingsPanel"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import { Alert, Snackbar } from "@/components/settings"
import { SEO } from "@/components/ui/SEO"
import { FeatureErrorBoundary } from "@/components/error/FeatureErrorBoundary"
import { useScheduleKeyboardNav } from "@/hooks/useScheduleKeyboardNav"
import { useScrollToElement } from "@/hooks/useScrollToElement"
import { useScheduleURLSync } from "@/hooks/useScheduleURLSync"
import {
  useWeekOffset,
  useScheduleDisplayPreferences,
  useScheduleUIActions,
  useHiddenWeekdays,
} from "@/stores/scheduleUIStore"
import api from "@/api/client"
import { canManageLesson } from "@/features/schedule/permissions"
import {
  buildTable,
  getEndTimeStr,
  getTimeStr,
  parseMinutes,
  resolveLessonTypeLabel,
  type Lesson,
  type LessonTypeLabelResolver,
} from "@/components/schedule/scheduleUtils"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { getCampusClockParts, getCampusToday } from "@/utils/campusTimezone"
import { calendarWeekStart, offsetWeekStart, weekOffsetOfDate } from "@/utils/scheduleUtils"
import { useAuth } from "@/contexts/AuthContext"
import { useAuthBootstrapPending } from "@/contexts/AuthBootstrapContext"
import { getConfirmedUserId } from "@/stores/authIdentity"
import {
  generateGoogleCalendarUrl,
  selectGoogleCalendarLesson,
} from "@/utils/scheduleCalendarExport"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

function toWeekdayIndex(date: Date): number {
  return (date.getDay() + 6) % 7
}

function restoreDeletedLesson(
  prev: Lesson[],
  removed: { lesson: Lesson; index: number }
): Lesson[] {
  if (prev.some((lesson) => lesson.id === removed.lesson.id)) return prev
  const next = [...prev]
  next.splice(Math.min(removed.index, next.length), 0, removed.lesson)
  return next
}

function ScheduleContent({ settingsReady }: { settingsReady: boolean }) {
  const { t } = useTranslation(["schedule", "common"])
  const isOnline = useOnlineStatus()
  const timeZone = useCampusTimezone()
  const isMobile = useMediaQuery(`(max-width: ${breakpoints.desktop})`)
  const weekOffset = useWeekOffset()
  const { showPastLessons } = useScheduleDisplayPreferences()
  const { resetPreferences, setWeekOffset } = useScheduleUIActions()
  const hiddenWeekdays = useHiddenWeekdays()

  const scheduleData = useScheduleData()
  const {
    isLoading,
    isIdentityUnconfirmed,
    isPrivateIdentityUnavailable,
    error: scheduleError,
    schedule,
    selectedGroup,
    weekdayConfigs,
    weekdayBackend,
    weekdayLabels,
    weekdayShort,
    hasToday,
    todayIdx,
    conflictedIds,
    user,
    rawSchedule,
    refresh,
    getDayLabel,
    getLessonTypeColor,
    applyScheduleUpdate,
    captureScheduleReceipt,
    currentLesson,
    nextLesson,
    nowTick,
    lessonDaysForMonth,
    lessonTypeLabels,
    todayLessons,
    showDateParity,
  } = scheduleData

  // Once available, keep the view mounted during later loads so day controls
  // retain focus when cache restoration or a group change starts a request.
  const [hasDisplayedSchedule, setHasDisplayedSchedule] = useState(!isLoading)
  if (!isLoading && !hasDisplayedSchedule) setHasDisplayedSchedule(true)
  const isSchedulePending = isLoading || Boolean(isIdentityUnconfirmed)

  // The mini-calendar navigates months on its own; its lesson dots follow the month it shows.
  // Before user selection it derives from nowTick so SSR epoch placeholders transition cleanly.
  const [selectedMiniCalendarMonth, setSelectedMiniCalendarMonth] = useState<Date | null>(null)
  // The hidden days are kept with the pick to tell whether they changed since.
  const [picked, setPicked] = useState<{ date: Date; hiddenWeekdays: number[] } | null>(null)
  const [scrollDayRequest, setScrollDayRequest] = useState<{
    dayIdx: number
    seq: number
  } | null>(null)
  // The picked day's column stands out only while its week is on screen.
  const selectedDayIdx =
    picked &&
    calendarWeekStart(picked.date) ===
      offsetWeekStart(getCampusToday(nowTick, timeZone), weekOffset)
      ? toWeekdayIndex(picked.date)
      : undefined
  // A picked day the person has hidden is shown for now; the saved choice stays,
  // and a later change of the hidden days wins.
  const revealedDayIdx = picked?.hiddenWeekdays === hiddenWeekdays ? selectedDayIdx : undefined
  const miniCalendarMonth = useMemo(
    () => selectedMiniCalendarMonth ?? getCampusToday(nowTick, timeZone),
    [selectedMiniCalendarMonth, nowTick, timeZone]
  )
  const miniCalendarLessonDays = useMemo(
    () => lessonDaysForMonth(miniCalendarMonth),
    [lessonDaysForMonth, miniCalendarMonth]
  )
  const handleMiniCalendarDayClick = useCallback(
    (date: Date) => {
      setPicked({ date, hiddenWeekdays })
      setWeekOffset(weekOffsetOfDate(date, getCampusToday(nowTick, timeZone)))
      showDateParity(date)
      const dayIdx = toWeekdayIndex(date)
      setScrollDayRequest((prev) => ({ dayIdx, seq: (prev?.seq ?? 0) + 1 }))
    },
    [nowTick, timeZone, setWeekOffset, showDateParity, hiddenWeekdays]
  )

  /* ── Day complete flag for confetti ── */
  const todayComplete = hasToday && !currentLesson && !nextLesson && todayLessons.length > 0

  const {
    snackbarMessage,
    snackbarSeverity,
    hideSnackbar,
    showSnackbar,
    openDialog,
    closeDialog,
    selectedLesson,
    activeDialog,
  } = useSchedulePage()

  // Keep URL `?w=` in sync with Zustand `weekOffset` so
  // refresh/share both preserve the selected week (mirror of Events/News), and
  // open a `?lesson=` from the search dialog. Every parity week is passed: the
  // requested lesson need not be in the shown one.
  const openLessonDetails = (lesson: Lesson) => openDialog("details", lesson)
  const reportMissingLesson = () => showSnackbar(t("schedule:snackbar.lessonMissing"), "error")
  const [interactionGroup, setInteractionGroup] = useState(selectedGroup)
  const groupChanged = interactionGroup !== selectedGroup
  useScheduleURLSync(
    // A group change closes the dialogs: a lesson opens only after it.
    groupChanged ? undefined : scheduleData.rawSchedule,
    openLessonDetails,
    scheduleData.isOwnScheduleSettled ? reportMissingLesson : undefined,
    {
      selected: selectedGroup,
      groups: scheduleData.groups,
      select: scheduleData.setSelectedGroup,
      isSettled: !groupChanged && scheduleData.isScheduleSettled,
      onMissing: reportMissingLesson,
    }
  )

  /* ── Confirm dialog + export state ─────────────────────── */
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null)
  const pendingDeleteIdRef = useRef<string | null>(null)
  const suppressScopedActions =
    Boolean(isIdentityUnconfirmed) || Boolean(isPrivateIdentityUnavailable) || groupChanged
  const [settingsOpen, setSettingsOpen] = useState(false)
  const gridRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!groupChanged) return
    closeDialog()
    pendingDeleteIdRef.current = null
    setPendingDeleteId(null)
    setInteractionGroup(selectedGroup)
  }, [closeDialog, groupChanged, selectedGroup])

  /* ── Past lessons filter ──────────────────────────────── */
  // Use primitive minutesNow instead of Date object to stabilize dependency
  const clock = getCampusClockParts(nowTick, timeZone)
  const minutesNow = clock
    ? clock.hour * 60 + clock.minute
    : nowTick.getHours() * 60 + nowTick.getMinutes()
  const displaySchedule = useMemo(() => {
    if (showPastLessons) {
      return schedule
    } else {
      const todayDay = hasToday ? weekdayBackend[todayIdx] : null
      return schedule.filter((lesson) => {
        if (lesson.weekday !== todayDay) {
          return true
        } else {
          const endMinutes = parseMinutes(lesson.end_time)
          if (endMinutes === null) {
            return true
          }
          return endMinutes > minutesNow
        }
      })
    }
  }, [schedule, showPastLessons, hasToday, todayIdx, weekdayBackend, minutesNow])

  const visibleWeekdayBackend = useMemo(
    () =>
      weekdayBackend.filter(
        (_, index) => index === revealedDayIdx || !hiddenWeekdays.includes(index)
      ),
    [weekdayBackend, hiddenWeekdays, revealedDayIdx]
  )

  const googleCalendarSelection = useMemo(
    () =>
      selectGoogleCalendarLesson({
        schedule: displaySchedule,
        selectedGroup,
        weekdayConfigs,
        visibleWeekdays: visibleWeekdayBackend,
        now: nowTick,
        weekOffset,
        timeZone,
        available: !isLoading && !scheduleError,
      }),
    [
      displaySchedule,
      selectedGroup,
      weekdayConfigs,
      visibleWeekdayBackend,
      nowTick,
      weekOffset,
      timeZone,
      isLoading,
      scheduleError,
    ]
  )
  const googleCalendarDisabledReason =
    googleCalendarSelection.status === "ready"
      ? undefined
      : googleCalendarSelection.status === "empty"
        ? t("schedule:export.googleCalendarEmpty")
        : googleCalendarSelection.status === "invalid-time"
          ? t("schedule:export.googleCalendarInvalidTime")
          : t("schedule:export.googleCalendarUnavailable")

  /* ── Keyboard navigation ──────────────────────────────── */
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [focusedCell, setFocusedCell] = useState<{ row: number; col: number } | null>(null)
  const keyboardContextKey = `${selectedGroup ?? ""}|${weekOffset}|${scheduleData.currentParity ?? ""}|${showPastLessons}|${visibleWeekdayBackend.join(",")}`
  const [prevKeyboardContextKey, setPrevKeyboardContextKey] = useState(keyboardContextKey)
  if (keyboardContextKey !== prevKeyboardContextKey) {
    setPrevKeyboardContextKey(keyboardContextKey)
    setFocusedCell(null)
  }

  const keyboardRows = useMemo(
    () => buildTable(displaySchedule, visibleWeekdayBackend),
    [displaySchedule, visibleWeekdayBackend]
  )
  const todayBackendDay = weekdayBackend[todayIdx]
  const todayVisibleColIdx =
    hasToday && todayBackendDay !== undefined ? visibleWeekdayBackend.indexOf(todayBackendDay) : -1

  const keyboardTargetLesson = focusedCell
    ? (keyboardRows[focusedCell.row]?.[focusedCell.col] ?? null)
    : selectedLesson

  const handleKbSelect = useCallback((row: number, col: number) => {
    setFocusedCell({ row, col })
  }, [])

  const handleKbClear = useCallback(() => {
    setFocusedCell(null)
  }, [])

  const handleKbOpen = useCallback(
    (row: number, col: number) => {
      const lesson = keyboardRows[row]?.[col]
      if (lesson) openDialog("details", lesson)
    },
    [keyboardRows, openDialog]
  )

  const handleKbEdit = useCallback(() => {
    if (keyboardTargetLesson && canManageLesson(user, keyboardTargetLesson.creator_id)) {
      openDialog("edit", keyboardTargetLesson)
    }
  }, [keyboardTargetLesson, user, openDialog])

  const handleToggleShortcuts = useCallback(() => setShortcutsOpen((v) => !v), [])

  /* ── Deletion with confirmation ────────────────────────── */
  const requestDeleteLesson = useCallback((id: string) => {
    pendingDeleteIdRef.current = id
    setPendingDeleteId(id)
  }, [])

  const handleKbDelete = useCallback(() => {
    if (keyboardTargetLesson && canManageLesson(user, keyboardTargetLesson.creator_id)) {
      requestDeleteLesson(keyboardTargetLesson.id)
    }
  }, [keyboardTargetLesson, user, requestDeleteLesson])

  useScheduleKeyboardNav({
    colCount: visibleWeekdayBackend.length,
    rowCount: keyboardRows.length,
    todayColIdx: todayVisibleColIdx,
    resetKey: keyboardContextKey,
    enabled:
      !suppressScopedActions &&
      !isMobile &&
      !shortcutsOpen &&
      activeDialog === null &&
      !settingsOpen &&
      pendingDeleteId === null,
    onSelect: handleKbSelect,
    onClear: handleKbClear,
    onEdit: handleKbEdit,
    onDelete: handleKbDelete,
    onOpen: handleKbOpen,
    onToggleShortcuts: handleToggleShortcuts,
  })

  const getLessonTypeLabel = useCallback<LessonTypeLabelResolver>(
    (value, display) => resolveLessonTypeLabel(lessonTypeLabels, value, display),
    [lessonTypeLabels]
  )
  const googleCalendarUrl = useMemo(
    () =>
      googleCalendarSelection.status === "ready"
        ? generateGoogleCalendarUrl(
            googleCalendarSelection.lesson,
            googleCalendarSelection.occurrence,
            {
              lessonFallback: t("schedule:export.lessonFallback"),
              typePrefix: t("schedule:export.typePrefix", {
                type: getLessonTypeLabel(
                  googleCalendarSelection.lesson.lesson_type,
                  googleCalendarSelection.lesson.lesson_type_display
                ),
              }),
            }
          )
        : null,
    [googleCalendarSelection, getLessonTypeLabel, t]
  )
  const prefersReduced = useMediaQuery("(prefers-reduced-motion: reduce)")

  const scrollToDayColumn = useEffectEvent((dayIdx: number) => {
    const el = document.getElementById(`sched-day-col-${dayIdx}`)
    if (!el) return
    el.scrollIntoView({
      behavior: prefersReduced ? "instant" : "smooth",
      block: "nearest",
      inline: "nearest",
    })
  })

  useEffect(() => {
    if (!scrollDayRequest) return
    scrollToDayColumn(scrollDayRequest.dayIdx)
  }, [scrollDayRequest])

  const confirmDeleteLesson = useCallback(async () => {
    const id = pendingDeleteIdRef.current
    if (!id) return
    pendingDeleteIdRef.current = null
    setPendingDeleteId(null)

    let removed: { lesson: Lesson; index: number } | undefined
    const receipt =
      applyScheduleUpdate((prev) => {
        const index = prev.findIndex((lesson) => lesson.id === id)
        if (index < 0) return prev
        removed = { lesson: prev[index]!, index }
        return prev.filter((lesson) => lesson.id !== id)
      }) ?? captureScheduleReceipt()
    const rollback = () => {
      if (receipt && !receipt.isCurrent()) {
        void receipt.invalidate()
      } else if (removed) {
        const target = removed
        applyScheduleUpdate((prev) => restoreDeletedLesson(prev, target))
      }
    }

    if (!isOnline) {
      showSnackbar(t("schedule:snackbar.deleteError"), "error")
      rollback()
      return
    }
    try {
      await api.delete(`/schedule/${id}`)
      showSnackbar(t("schedule:snackbar.deleted"))
      if (receipt && !receipt.isCurrent()) {
        void receipt.invalidate()
      } else {
        refresh()
      }
    } catch {
      showSnackbar(t("schedule:snackbar.deleteError"), "error")
      rollback()
    }
  }, [applyScheduleUpdate, captureScheduleReceipt, isOnline, showSnackbar, t, refresh])

  // A failed request with nothing to show must not read as a week without
  // classes: the error banner replaces the lesson views and the "no more
  // lessons today" status. Offline, the views keep their own offline fallback.
  const scheduleUnavailable =
    Boolean(scheduleError) && !isLoading && isOnline && rawSchedule.length === 0

  /* ── "All lessons filtered" detection ──── */
  const allFilteredOut = displaySchedule.length === 0 && schedule.length > 0

  const shownCurrentLesson = hasToday ? currentLesson : null
  const shownCurrentProgress = hasToday ? scheduleData.currentProgress : 0

  const currentScrollTargetId =
    !isLoading && shownCurrentLesson ? `lesson-card-${shownCurrentLesson.id}` : null
  const [scrollTargetId, setScrollTargetId] = useState<string | null>(currentScrollTargetId)
  if (currentScrollTargetId !== null && currentScrollTargetId !== scrollTargetId) {
    setScrollTargetId(currentScrollTargetId)
  }

  /* ── Scroll to current lesson on initial load ── */
  useScrollToElement(scrollTargetId, {
    behavior: prefersReduced ? "instant" : "smooth",
    block: "center",
  })

  const sharedViewProps = {
    schedule: displaySchedule,
    weekdayBackend,
    weekdayLabels,
    hasToday,
    todayIdx,
    rawSchedule,
    refresh,
    user,
    conflictedIds,
    isOnline,
    onDeleteLesson: requestDeleteLesson,
    getLessonTypeColor,
    currentLesson: shownCurrentLesson,
    currentProgress: shownCurrentProgress,
    todayComplete,
  }

  const pendingDeleteLesson = pendingDeleteId
    ? (rawSchedule.find((lesson) => lesson.id === pendingDeleteId) ??
      schedule.find((lesson) => lesson.id === pendingDeleteId) ??
      null)
    : null
  const pendingDeleteTimeRange = pendingDeleteLesson
    ? [getTimeStr(pendingDeleteLesson), getEndTimeStr(pendingDeleteLesson)]
        .filter(Boolean)
        .join("–")
    : ""
  const deleteConfirmMessage =
    pendingDeleteLesson?.subject && pendingDeleteTimeRange
      ? t("schedule:confirm.deleteLessonMessage", {
          subject: pendingDeleteLesson.subject,
          time: pendingDeleteTimeRange,
        })
      : t("schedule:confirm.deleteMessage")

  return (
    <PageLayout variant="full">
      <SEO title={t("schedule:title.default")} />
      <div className="schedule-theme relative w-full py-6 sm:py-8 md:py-10 px-4 sm:px-6 md:px-10 lg:px-14 text-text-primary">
        <ScheduleHeader
          {...scheduleData}
          nowTick={nowTick}
          scheduleUnavailable={
            scheduleUnavailable ||
            selectedGroup === null ||
            isSchedulePending ||
            timeZone === null ||
            (!isOnline && rawSchedule.length === 0)
          }
          onOpenSettings={settingsReady ? () => setSettingsOpen(true) : undefined}
        />

        <div className="flex gap-4 lg:gap-6">
          {/* ── Main content ──────────────────────────────── */}
          <section
            ref={gridRef}
            aria-label={t("schedule:title.default")}
            className="min-w-0 flex-1"
          >
            <p role="status" className="sr-only">
              {isSchedulePending && hasDisplayedSchedule ? t("common:loading") : null}
            </p>
            <SkeletonMorph
              loaded={!isLoading || hasDisplayedSchedule}
              skeleton={<ScheduleSkeleton />}
            >
              <FadeSection aria-busy={isSchedulePending}>
                {/* ── All lessons filtered out — show reset action ── */}
                {allFilteredOut && (
                  <div className="mb-4 flex items-center gap-3 rounded-lg border border-border-subtle bg-warning-bg px-4 py-3 text-sm text-warning-text">
                    <span>{t("schedule:empty.allFiltered")}</span>
                    <button
                      type="button"
                      onClick={resetPreferences}
                      className="ml-auto min-h-11 shrink-0 rounded-lg bg-brand-solid px-3 py-1 text-xs font-medium text-on-brand transition-colors hover:bg-brand-solid-hover focus-visible:ring-2 focus-visible:ring-brand"
                    >
                      {t("schedule:empty.resetFilters")}
                    </button>
                  </div>
                )}
                {/* Error banner */}
                {scheduleError && !isLoading && (
                  <div
                    role="alert"
                    className="mb-4 flex items-center gap-3 rounded-lg border border-border-subtle bg-error-bg px-4 py-3 text-sm text-error-text"
                  >
                    <span>{t("schedule:error.loadFailed")}</span>
                    <button
                      type="button"
                      onClick={refresh}
                      className="ml-auto min-h-11 shrink-0 rounded-lg bg-brand-solid px-3 py-1 text-xs font-medium text-on-brand transition-colors hover:bg-brand-solid-hover focus-visible:ring-2 focus-visible:ring-brand"
                    >
                      {t("schedule:error.retry")}
                    </button>
                  </div>
                )}
                {/* Replaced AnimatePresence key-swap with animate prop
                   avoids full unmount/remount of all cards on week navigation.
                   removed filter:blur — GPU-expensive, imperceptible at 200ms. */}
                {/* Animated view transition between desktop ↔ mobile */}
                <AnimatePresence mode="wait" initial={false}>
                  {scheduleUnavailable ? null : (
                    <m.div
                      key={isMobile ? "mobile" : "desktop"}
                      initial={reducedMotionInitial(prefersReduced, { opacity: 0, scale: 0.98 })}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={reducedMotionExit(prefersReduced, { opacity: 0, scale: 0.98 })}
                      transition={reducedMotionTransition(prefersReduced, {
                        duration: 0.2,
                        ease: [0.25, 0.1, 0.25, 1],
                      })}
                    >
                      {isMobile ? (
                        <ScheduleMobileView
                          {...sharedViewProps}
                          weekdayShort={weekdayShort}
                          getDayLabel={getDayLabel}
                          getLessonTypeLabel={getLessonTypeLabel}
                        />
                      ) : (
                        <ScheduleDesktopTable
                          {...sharedViewProps}
                          hasSelectedGroup={selectedGroup != null}
                          getLessonTypeLabel={getLessonTypeLabel}
                          selectedDayIdx={selectedDayIdx}
                          revealedDayIdx={revealedDayIdx}
                        />
                      )}
                    </m.div>
                  )}
                </AnimatePresence>
              </FadeSection>
            </SkeletonMorph>
          </section>

          {/* ── Mini-calendar sidebar (desktop only) ──────── */}
          {/* Adaptive width — w-48 on tablet, w-[21rem] on large screens so seven 44px day cells fit */}
          {!isMobile && (
            <aside className="hidden w-48 shrink-0 md:block lg:w-[21rem]">
              <FadeSection>
                <ScheduleMiniCalendar
                  className="sticky top-20"
                  lessonDays={miniCalendarLessonDays}
                  month={miniCalendarMonth}
                  nowTick={nowTick}
                  selectedDate={picked?.date}
                  onMonthChange={setSelectedMiniCalendarMonth}
                  onDayClick={handleMiniCalendarDayClick}
                  isLoading={isLoading}
                />
              </FadeSection>
            </aside>
          )}
        </div>

        {!suppressScopedActions && (
          <ScheduleDialogs {...scheduleData} getLessonTypeLabel={getLessonTypeLabel} />
        )}
        <ScheduleShortcutsOverlay open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

        {/* ── Settings panel ─────────────────────────────── */}
        <ScheduleSettingsPanel
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          weekdayLabels={weekdayLabels}
          currentParity={scheduleData.currentParity}
          setCurrentParity={scheduleData.setCurrentParity}
          gridRef={gridRef}
          googleCalendarUrl={googleCalendarUrl}
          googleCalendarDisabledReason={googleCalendarDisabledReason}
        />

        {/* ── Confirm deletion dialog ────────────────────── */}
        {!suppressScopedActions && (
          <ConfirmDialog
            open={pendingDeleteId !== null}
            title={t("schedule:confirm.deleteTitle")}
            message={deleteConfirmMessage}
            confirmText={t("schedule:confirm.deleteConfirm")}
            cancelText={t("common:buttons.cancel")}
            variant="danger"
            onConfirm={confirmDeleteLesson}
            onCancel={() => {
              pendingDeleteIdRef.current = null
              setPendingDeleteId(null)
            }}
          />
        )}

        {/* ── Week/parity announcement (a11y) ── */}
        <div className="sr-only" role="status" aria-live="polite">
          {weekOffset > 0
            ? t("schedule:toolbar.weekOffset", { offset: `+${weekOffset}` })
            : weekOffset < 0
              ? t("schedule:toolbar.weekOffset", { offset: String(weekOffset) })
              : t("schedule:toolbar.thisWeek")}
          .{" "}
          {scheduleData.currentParity === null
            ? t("schedule:parity.all")
            : t(`schedule:parity.${scheduleData.currentParity}`, {
                defaultValue: scheduleData.currentParity,
              })}
        </div>

        <Snackbar
          open={!!snackbarMessage}
          message={snackbarMessage ?? ""}
          severity={snackbarSeverity}
          autoHideDuration={4000}
          onClose={hideSnackbar}
          anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
          className="bottom-[calc(var(--bottom-nav-h)+var(--safe-area-bottom)+1rem)] md:bottom-8"
        >
          <Alert severity={snackbarSeverity} onClose={hideSnackbar}>
            {snackbarMessage}
          </Alert>
        </Snackbar>
      </div>
    </PageLayout>
  )
}

export default function Schedule() {
  const { user, loading } = useAuth()
  const bootstrapPending = useAuthBootstrapPending()
  const confirmedOwner = getConfirmedUserId({ user, loading })
  const [scopeOwner, setScopeOwner] = useState(confirmedOwner)
  if (confirmedOwner !== null && confirmedOwner !== scopeOwner) setScopeOwner(confirmedOwner)
  if (!loading && user === null && scopeOwner !== null) setScopeOwner(null)
  // A first confirmed owner rekeys the whole page. Do not offer a focusable
  // dialog trigger until the initial identity attempt settles.
  const settingsReady =
    import.meta.env.VITE_LHCI === "true" || scopeOwner !== null || (!bootstrapPending && !loading)

  return (
    <SchedulePageProvider key={scopeOwner === null ? "unowned" : `owner:${scopeOwner}`}>
      <FeatureErrorBoundary featureName="schedule">
        <ScheduleContent settingsReady={settingsReady} />
      </FeatureErrorBoundary>
    </SchedulePageProvider>
  )
}
