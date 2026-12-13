import { useCallback, useRef, useState, useEffect } from "react"
import { useTranslation } from "react-i18next"
import { DndContext, closestCenter, type DragEndEvent } from "@dnd-kit/core"
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable"
import { Plus as AddIcon, CalendarOff as EmptyDayIcon } from "lucide-react"
import { cn } from "@/utils/cn"
import { Badge } from "@/components/ui/Badge"
import { EmptyState } from "@/components/ui/EmptyState"
import { OfflineFallback } from "@/components/feedback/OfflineFallback"

import { type Lesson, type LessonTypeLabelResolver, minutesDiff } from "./scheduleUtils"
import { canAddLesson, canManageLesson } from "@/features/schedule/permissions"
import { LessonCard } from "./LessonCard"
import { DraggableLessonCard } from "./DraggableLessonCard"

/** Heatmap thresholds for day load intensity (lesson count) */
const HEAT_THRESHOLDS = { heavy: 5, medium: 3, light: 1 } as const

export function getDayHeatClass(lessonCount: number): string {
  if (lessonCount >= HEAT_THRESHOLDS.heavy) return "sched-heat-heavy"
  if (lessonCount >= HEAT_THRESHOLDS.medium) return "sched-heat-medium"
  if (lessonCount >= HEAT_THRESHOLDS.light) return "sched-heat-light"
  return ""
}

export function shouldCelebrateDay(
  dayComplete: boolean,
  isToday: boolean,
  lessonCount: number,
  alreadyCelebrated: boolean
): boolean {
  return dayComplete && isToday && !alreadyCelebrated && lessonCount > 0
}

/** PERF-70-06: extracted so DndContext only mounts when a lesson is editable */
function LessonList({
  lessons,
  canEditLesson,
  compact,
  conflictedIds,
  currentLessonId,
  currentProgress,
  notesMap,
  onLessonDelete,
  onOpenLesson,
  getLessonTypeColor,
  getLessonTypeLabel,
  handleDragEnd,
  lessonIds,
}: {
  lessons: Lesson[]
  canEditLesson: (lesson: Lesson) => boolean
  compact: boolean
  conflictedIds: Set<string>
  currentLessonId?: string
  /** FIX-71-02: current lesson progress 0-100 for glow urgency */
  currentProgress?: number
  notesMap: Map<string, boolean>
  onLessonDelete: (id: string) => void
  onOpenLesson?: (lesson: Lesson) => void
  getLessonTypeColor: (val?: string | null) => string
  getLessonTypeLabel: LessonTypeLabelResolver
  handleDragEnd: (event: DragEndEvent) => void
  lessonIds: string[]
}) {
  // CQ-71-03: useTranslation directly instead of accepting unstable `t` prop
  const { t } = useTranslation(["schedule"])
  const cardElements = lessons.map((lesson, idx) => {
    const prev = lessons[idx - 1]
    const gap = prev ? minutesDiff(prev.end_time, lesson.start_time) : 0
    const isConflict = conflictedIds.has(lesson.id)
    const isCurrent = lesson.id === currentLessonId
    const canEdit = canEditLesson(lesson)
    const sharedProps = {
      lesson,
      isConflict,
      isCurrent,
      currentProgress: isCurrent ? (currentProgress ?? 0) : 0, // FIX-71-02
      index: idx,
      compact,
      hasNote: notesMap.get(lesson.id) ?? false,
      onDelete: () => onLessonDelete(lesson.id),
      canEdit,
      getLessonTypeColor,
      getLessonTypeLabel,
    }

    return (
      <div key={lesson.id}>
        {idx > 0 && gap > 0 && (
          <div className="mb-2.5 flex items-center gap-2 px-1">
            <div className="h-1.5 w-1.5 shrink-0 rounded-full bg-border-strong" />
            <div className="h-px flex-1 bg-border-subtle" />
            <span className="sched-break-pill">{t("schedule:break", { minutes: gap })}</span>
            <div className="h-px flex-1 bg-border-subtle" />
            <div className="h-1.5 w-1.5 shrink-0 rounded-full bg-border-strong" />
          </div>
        )}
        {canEdit ? (
          <DraggableLessonCard dragId={lesson.id} dragEnabled {...sharedProps} />
        ) : (
          <LessonCard {...sharedProps} />
        )}
        {onOpenLesson && (
          <button
            type="button"
            className="mt-1 inline-flex min-h-[44px] min-w-[44px] items-center rounded-lg px-3 py-2 text-sm font-medium text-brand hover:underline focus-visible:ring-2 focus-visible:ring-brand"
            aria-label={`${t("schedule:lesson.details")}: ${lesson.subject || t("schedule:dialog.detailsFallback")}`}
            onClick={() => onOpenLesson(lesson)}
          >
            {t("schedule:lesson.details")}
          </button>
        )}
      </div>
    )
  })

  if (!lessons.some(canEditLesson)) {
    return <div className="flex flex-col gap-3.5">{cardElements}</div>
  }

  return (
    <DndContext collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
      <SortableContext items={lessonIds} strategy={verticalListSortingStrategy}>
        <div className="flex flex-col gap-3.5">{cardElements}</div>
      </SortableContext>
    </DndContext>
  )
}

/**
 * DayColumn — Single-day vertical card stack for mobile schedule view.
 *
 * Renders lesson cards with @dnd-kit drag-to-reorder support, timeline
 * connectors between lessons showing break duration, heatmap background
 * based on lesson count, and a confetti burst when all lessons are past.
 * Wraps each lesson in DraggableLessonCard for drag handle support.
 */
interface DayColumnProps {
  day: string
  label: string
  lessons: Lesson[]
  isToday: boolean
  isOnline: boolean
  hasSchedule: boolean
  userRole?: string
  userId?: string
  conflictedIds: Set<string>
  compact?: boolean
  currentLessonId?: string
  /** FIX-71-02: current lesson progress 0-100 for glow urgency */
  currentProgress?: number
  /** All today's lessons are past — triggers celebration (FIX-68-23) */
  dayComplete?: boolean
  /** Map of lessonId → hasNote for note indicators (FIX-67-02) */
  notesMap: Map<string, boolean>
  /** Called when a lesson is reordered via drag-drop (FIX-67-DND) */
  onLessonReorder?: (lessonId: string, newIndex: number) => void
  onAdd: () => void
  onLessonDelete: (id: string) => void
  onOpenLesson?: (lesson: Lesson) => void
  onRetry: () => void
  getLessonTypeColor: (val?: string | null) => string
  getLessonTypeLabel: LessonTypeLabelResolver
  /** CQ-71-02: React 19 ref-as-prop (forwardRef is legacy) */
  ref?: React.Ref<HTMLDivElement>
}

// CQ-71-02: React 19 supports ref as regular prop — forwardRef is legacy
export function DayColumn({
  day,
  label,
  lessons,
  isToday,
  isOnline,
  hasSchedule,
  userRole,
  userId,
  conflictedIds,
  compact = false,
  currentLessonId,
  currentProgress,
  dayComplete = false,
  notesMap,
  onLessonReorder,
  onAdd,
  onLessonDelete,
  onOpenLesson,
  onRetry,
  getLessonTypeColor,
  getLessonTypeLabel,
  ref,
}: DayColumnProps) {
  const { t } = useTranslation(["schedule", "common"])

  const viewer = { id: userId, role: userRole }
  const canEditLesson = (lesson: Lesson) => canManageLesson(viewer, lesson.creator_id)
  // The list is tiny (one day only); deriving IDs directly avoids retaining a
  // stale memo when a schedule update replaces the lesson array in place.
  const lessonIds = lessons.filter(canEditLesson).map((lesson) => lesson.id)

  // Celebration: show confetti once when today's lessons are all done (FIX-68-23)
  const celebratedRef = useRef(false)
  const [showConfetti, setShowConfetti] = useState(false)
  useEffect(() => {
    if (shouldCelebrateDay(dayComplete, isToday, lessons.length, celebratedRef.current)) {
      celebratedRef.current = true
      setShowConfetti(true)
    }
  }, [dayComplete, isToday, lessons.length])

  useEffect(() => {
    if (!showConfetti) return
    const timer = setTimeout(() => setShowConfetti(false), 2000)
    return () => clearTimeout(timer)
  }, [showConfetti])

  // FIX-70-01: useCallback (not useMemo) — correct hook for function identity
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (!onLessonReorder) return
      const { active, over } = event
      if (!over || active.id === over.id) return
      const newIdx = lessons.findIndex((l) => l.id === over.id)
      if (newIdx >= 0) onLessonReorder(String(active.id), newIdx)
    },
    [lessons, onLessonReorder]
  )

  // Heatmap: color intensity based on lesson count
  const heatClass = getDayHeatClass(lessons.length)

  return (
    <div
      ref={ref}
      id={`day-panel-${day}`}
      role="tabpanel"
      aria-labelledby={`day-tab-${day}`}
      className={cn(
        "sched-day-column-container group relative isolate mb-3 rounded-xl border border-border-subtle bg-surface",
        compact ? "p-4 sm:p-5" : "p-5 sm:p-6",
        isToday && "sched-today-col ring-1 ring-brand",
        !isToday && heatClass
      )}
    >
      {/* ── Day header ──────────────────────────────────── */}
      <div className="mb-4 flex items-center gap-2">
        {/* Confetti burst (FIX-68-23) */}
        {showConfetti && (
          <>
            <div
              className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
              aria-hidden="true"
            >
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <span
                  key={i}
                  className="sched-confetti-dot"
                  style={{ "--_i": i } as React.CSSProperties}
                />
              ))}
            </div>
            {/* A11Y-71-03: screen reader announcement for day completion */}
            <div className="sr-only" role="status" aria-live="assertive">
              {t("schedule:dayComplete")}
            </div>
          </>
        )}
        {/* Wave 116 polish — h2 under the page <h1> (Schedule) keeps
            heading-order sequential for WCAG 2.4.6. Lighthouse a11y caught
            this on /schedule full-sweep: an `<h3>` day title skipped h2
            under the page title h1. */}
        <h2
          className={cn(
            "text-lg font-semibold tracking-tight text-text-primary transition-colors duration-fast",
            isToday && "text-brand"
          )}
        >
          {label}
        </h2>
        {lessons.length > 0 && (
          <Badge size="xs" variant="outline" className="font-medium opacity-70">
            {lessons.length}
          </Badge>
        )}
        {canAddLesson(viewer) && (
          <button
            type="button"
            id={`add-lesson-${day}`}
            className="ml-auto flex h-11 w-11 min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-border-subtle bg-surface text-brand transition-colors duration-fast hover:border-border-strong hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1"
            onClick={(e) => {
              e.stopPropagation()
              onAdd()
            }}
            aria-label={t("schedule:aria.addLesson", { day: label })}
          >
            <AddIcon size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      {/* ── Lessons list or empty state ──────────────── */}
      {lessons.length === 0 ? (
        <div className="flex justify-center py-6">
          {!isOnline && !hasSchedule ? (
            <OfflineFallback onRetry={onRetry} />
          ) : (
            <EmptyState
              icon={<EmptyDayIcon size={24} />}
              title={t("schedule:mobile.noLessons")}
              className="max-w-[20rem] border-none bg-transparent px-4 py-6"
            />
          )}
        </div>
      ) : (
        /* PERF-70-06: DndContext only rendered when canEdit — avoids pointer listeners + collision setup for viewers */
        <LessonList
          lessons={lessons}
          canEditLesson={canEditLesson}
          compact={compact}
          conflictedIds={conflictedIds}
          currentLessonId={currentLessonId}
          currentProgress={currentProgress}
          notesMap={notesMap}
          onLessonDelete={onLessonDelete}
          onOpenLesson={onOpenLesson}
          getLessonTypeColor={getLessonTypeColor}
          getLessonTypeLabel={getLessonTypeLabel}
          handleDragEnd={handleDragEnd}
          lessonIds={lessonIds}
        />
      )}
    </div>
  )
}
