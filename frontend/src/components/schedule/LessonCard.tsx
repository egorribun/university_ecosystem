import { memo, useId } from "react"
import {
  Trash2 as DeleteIcon,
  Clock as AccessTimeIcon,
  MapPin as RoomIcon,
  User as TeacherIcon,
  AlertTriangle as ConflictIcon,
  StickyNote as NoteIcon,
} from "lucide-react"
import { useTranslation } from "react-i18next"
import { cn } from "@/utils/cn"
import {
  type Lesson,
  type LessonTypeLabelResolver,
  getTimeStr,
  getEndTimeStr,
} from "./scheduleUtils"
import { parseBuildingRoom } from "@/utils/buildingIcons"

/* ── Lesson-type → CSS accent class mapping (: Map for O(1) direct lookup) ── */
const ACCENT_MAP = new Map<string, string>([
  ["lecture", "sched-accent-lecture"],
  ["practice", "sched-accent-practice"],
  ["lab", "sched-accent-lab"],
  ["project", "sched-accent-project"],
])

export function getLessonAccentClass(lessonType?: string | null): string {
  if (!lessonType) return "sched-accent-default"
  const key = lessonType.toLowerCase()
  const direct = ACCENT_MAP.get(key)
  if (direct) return direct
  for (const [k, cls] of ACCENT_MAP) {
    if (key.includes(k)) return cls
  }
  return "sched-accent-default"
}

/** Subjects come from the Russian timetable whatever the UI language is. */
const CYRILLIC = /\p{Script=Cyrillic}/u

function subjectLang(subject?: string | null): "ru" | undefined {
  return subject && CYRILLIC.test(subject) ? "ru" : undefined
}

export interface LessonCardProps {
  lesson: Lesson
  isConflict: boolean
  isCurrent?: boolean
  /** Current lesson progress 0-100, used for glow urgency */
  currentProgress?: number
  index?: number
  compact?: boolean
  onDelete: () => void
  onOpen?: () => void
  hasBreakBefore?: boolean
  getLessonTypeColor: (value?: string | null) => string
  getLessonTypeLabel: LessonTypeLabelResolver
  canEdit?: boolean
  /** Whether this lesson has a note attached (for indicator icon) */
  hasNote?: boolean
}

export const LessonCard = memo(function LessonCard({
  lesson,
  isConflict,
  isCurrent = false,
  currentProgress = 0,
  index = 0,
  compact = false,
  onDelete,
  onOpen,
  hasBreakBefore = false,
  getLessonTypeColor,
  getLessonTypeLabel,
  canEdit = false,
  hasNote = false,
}: LessonCardProps) {
  const { t } = useTranslation(["schedule"])
  const labelPrefix = useId()
  const typeId = `${labelPrefix}-type`
  const subjectId = `${labelPrefix}-subject`
  const detailsId = `${labelPrefix}-details`
  const conflictId = `${labelPrefix}-conflict`

  // The open button covers the card, so no other tooltip can appear: its own
  // carries the clamped subject, the conflict and the note indicator.
  const openTitle = [
    lesson.subject,
    isConflict ? t("schedule:lesson.conflict") : null,
    !compact && hasNote ? t("schedule:notes.hasNote") : null,
  ]
    .filter(Boolean)
    .join(" · ")

  const accentClass = isConflict ? "sched-conflict" : getLessonAccentClass(lesson.lesson_type)
  const buildingInfo = parseBuildingRoom(lesson.room)

  return (
    <div
      id={`lesson-card-${lesson.id}`}
      aria-current={!onOpen && isCurrent ? "time" : undefined}
      aria-label={
        onOpen
          ? undefined
          : [
              lesson.subject,
              `${getTimeStr(lesson)}–${getEndTimeStr(lesson)}`,
              lesson.room,
              isConflict ? t("schedule:lesson.conflict") : null,
            ]
              .filter(Boolean)
              .join(", ")
      }
      className={cn(
        "sched-card-item sched-lesson-card group relative flex min-w-0 flex-col rounded-lg border border-border-subtle bg-surface transition-colors duration-fast hover:border-border-strong print:break-inside-avoid",
        onOpen && "cursor-pointer",
        accentClass,
        compact ? "gap-1 p-2.5" : "gap-1.5 p-3",
        hasBreakBefore && "mt-5",
        // The running lesson is marked by a solid brand border (and
        // aria-current), not by a glow.
        isCurrent && "border-brand hover:border-brand",
        // Clear the sticky navbar and, below md, the phone bottom bar when the
        // current lesson is scrolled into view. Keyboard focus keeps the global
        // :focus-visible scroll margin.
        "not-focus-visible:scroll-mt-(--navbar-height) max-md:scroll-mb-[calc(var(--bottom-nav-h)+var(--safe-area-bottom))]"
      )}
      style={
        {
          "--sched-stagger-i": index,
          "--sched-progress": isCurrent ? currentProgress : 0,
        } as React.CSSProperties
      }
      title={isConflict ? t("schedule:lesson.conflict") : undefined}
    >
      {onOpen && (
        <button
          type="button"
          onClick={onOpen}
          aria-current={isCurrent ? "time" : undefined}
          aria-labelledby={[
            typeId,
            subjectId,
            !compact ? detailsId : null,
            isConflict ? conflictId : null,
          ]
            .filter(Boolean)
            .join(" ")}
          title={openTitle || undefined}
          // z-1: above the icons with opacity and the animating badge, which
          // paint above an unlayered sibling. -inset-px covers the border too.
          className="absolute -inset-px z-1 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-page"
        />
      )}

      {/* ── Type badge ─────────────────────────────────── */}
      {/* Wraps instead of clipping: long labels ("Лабораторная", "Project work")
          and narrow columns cannot fit the type and time badges on one row.
          justify-between keeps the time at the end of a single row and at the
          start of its own row once wrapped. */}
      <div id={typeId} className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
        <span
          className="sched-type-badge shrink-0"
          style={{ background: getLessonTypeColor(lesson.lesson_type) }}
        >
          {getLessonTypeLabel(lesson.lesson_type, lesson.lesson_type_display)}
        </span>
        <span className="sched-time-badge shrink-0">
          <AccessTimeIcon size={10} aria-hidden="true" className="opacity-50" />
          {`${getTimeStr(lesson)}–${getEndTimeStr(lesson)}`}
        </span>
      </div>

      {/* ── Subject ─────────────────────────────────────── */}
      {/* The title wraps only between words; the line clamp ends a long
          title with an ellipsis and the tooltip keeps the full subject. lang
          marks Russian subjects, which also appear in the English UI. */}
      <h3
        id={subjectId}
        lang={subjectLang(lesson.subject)}
        title={lesson.subject ?? undefined}
        className={cn(
          "sched-card-title min-w-0 font-semibold text-text-primary tracking-tight",
          compact ? "text-xs line-clamp-1" : "text-sm line-clamp-2",
          // After the size: tailwind-merge drops a leading-* that precedes it.
          "leading-snug"
        )}
      >
        {lesson.subject}
      </h3>

      {/* ── Details row (hidden in compact mode) ────────── */}
      {!compact && (
        <div
          id={detailsId}
          className="mt-auto flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.6875rem] text-text-secondary"
        >
          {lesson.teacher && (
            <span className="inline-flex min-w-0 items-center gap-1">
              <TeacherIcon
                size={10}
                className="shrink-0 text-brand opacity-60"
                aria-hidden="true"
              />
              <span className="truncate">{lesson.teacher}</span>
            </span>
          )}
          {lesson.room && (
            <span className="sched-grid-room inline-flex items-center gap-1">
              {buildingInfo ? (
                <>
                  <span
                    className="sched-building-badge"
                    style={{ background: buildingInfo.badgeVar }}
                    aria-hidden="true"
                  >
                    {buildingInfo.building}
                  </span>
                  <span>{buildingInfo.room}</span>
                </>
              ) : (
                <>
                  <RoomIcon
                    size={10}
                    className="shrink-0 text-brand opacity-60"
                    aria-hidden="true"
                  />
                  <span>{lesson.room}</span>
                </>
              )}
            </span>
          )}
          {/* Note indicator */}
          {hasNote && (
            <span title={t("schedule:notes.hasNote")}>
              <NoteIcon
                size={10}
                className="shrink-0 text-[var(--lt-lab-accent)] opacity-60"
                aria-hidden="true"
              />
            </span>
          )}
        </div>
      )}

      {/* ── Conflict indicator ──────────────────────────── */}
      {isConflict && (
        <div
          id={conflictId}
          className="flex items-center gap-1 text-[0.625rem] font-medium text-error-text"
        >
          <ConflictIcon size={10} aria-hidden="true" />
          <span>{t("schedule:lesson.conflict")}</span>
        </div>
      )}

      {/* ── Delete button (hover reveal, always visible on touch devices) ── */}
      {canEdit && (
        <button
          type="button"
          id={`delete-lesson-${lesson.id}`}
          aria-label={t("schedule:aria.deleteLesson")}
          onClick={(e) => {
            e.stopPropagation()
            onDelete()
          }}
          className="group/delete absolute -right-1.5 -top-1.5 z-2 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-text-secondary opacity-0 transition-opacity duration-fast [@media(hover:none)]:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
        >
          <span className="flex h-6 w-6 items-center justify-center rounded border border-border-subtle bg-surface transition-colors duration-fast group-hover/delete:border-error-text group-hover/delete:bg-error-text group-hover/delete:text-inverse-text">
            <DeleteIcon size={12} aria-hidden="true" />
          </span>
        </button>
      )}
    </div>
  )
})
