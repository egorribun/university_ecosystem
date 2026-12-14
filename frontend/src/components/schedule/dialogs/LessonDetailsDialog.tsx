import { useId } from "react"
import { useTranslation } from "react-i18next"
import { Clock as AccessTimeIcon, MapPin as RoomIcon, User as TeacherIcon } from "lucide-react"
import { Badge } from "@/components/ui/Badge"
import { Button } from "@/components/ui/Button"
import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
import {
  getTimeStr,
  getEndTimeStr,
  type LessonTypeLabelResolver,
} from "@/components/schedule/scheduleUtils"
import { useSchedulePage } from "@/contexts/SchedulePageContext"
import { canManageLesson } from "@/features/schedule/permissions"

interface LessonDetailsDialogProps {
  userRole?: string
  userId?: string
  getLessonTypeColor: (type?: string | null) => string
  getLessonTypeLabel: LessonTypeLabelResolver
}

export function LessonDetailsDialog({
  userRole,
  userId,
  getLessonTypeColor,
  getLessonTypeLabel,
}: LessonDetailsDialogProps) {
  const { t } = useTranslation(["schedule", "common"])
  const dialogTitleId = useId()
  const dialogDescriptionId = useId()
  const { activeDialog, closeDialog, selectedLesson, openDialog } = useSchedulePage()

  const isOpen = activeDialog === "details"
  const lesson = selectedLesson

  if (!lesson) return null

  return (
    <Dialog
      open={isOpen}
      onClose={closeDialog}
      maxWidth="sm"
      fullWidth
      ariaLabelledBy={dialogTitleId}
      ariaDescribedBy={dialogDescriptionId}
    >
      <DialogTitle id={dialogTitleId}>
        {lesson.subject || t("schedule:dialog.detailsFallback")}
      </DialogTitle>
      <p id={dialogDescriptionId} className="sr-only">
        {`${getLessonTypeLabel(lesson.lesson_type, lesson.lesson_type_display)}, ${getTimeStr(lesson)}–${getEndTimeStr(lesson)}`}
      </p>
      <DialogContent className="space-y-4 pt-2">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-text-secondary">
              {t("schedule:dialog.typeLabel")}:
            </span>
            {/* The lesson's facts are the dialog's content, so their chips keep
                the body size instead of the small chip size under 14px labels. */}
            <Badge
              className="text-base"
              style={{
                background: getLessonTypeColor(lesson.lesson_type),
                color: "var(--sched-on-accent)",
              }}
            >
              {getLessonTypeLabel(lesson.lesson_type, lesson.lesson_type_display)}
            </Badge>
          </div>
          <div className="space-y-1.5">
            <span className="text-sm font-medium text-text-secondary">
              {t("schedule:dialog.timeLabel")}:
            </span>
            <div className="flex">
              <Badge
                variant="outline"
                leadingIcon={<AccessTimeIcon size={16} />}
                className="border-brand text-base text-brand"
              >
                {`${getTimeStr(lesson)}–${getEndTimeStr(lesson)}`}
              </Badge>
            </div>
          </div>
          <div className="space-y-1.5">
            <span className="text-sm font-medium text-text-secondary">
              {t("schedule:dialog.roomLabel")}:
            </span>
            <div className="flex">
              {/* Room and teacher are free-length timetable text, so these two
                  badges wrap on a narrow dialog instead of overflowing it. */}
              <Badge
                variant="outline"
                leadingIcon={<RoomIcon size={16} className="text-brand" />}
                className="border-border-subtle bg-surface-hover text-base leading-snug whitespace-normal text-text-primary"
              >
                {lesson.room || "—"}
              </Badge>
            </div>
          </div>
          <div className="space-y-1.5">
            <span className="text-sm font-medium text-text-secondary">
              {t("schedule:dialog.teacherLabel")}:
            </span>
            <div className="flex">
              <Badge
                variant="outline"
                leadingIcon={<TeacherIcon size={16} className="text-brand" />}
                className="border-border-subtle bg-surface-hover text-base leading-snug whitespace-normal text-text-primary"
              >
                {lesson.teacher || "—"}
              </Badge>
            </div>
          </div>
        </div>
      </DialogContent>
      <DialogActions>
        {canManageLesson({ id: userId, role: userRole }, lesson.creator_id) && (
          <Button
            type="button"
            id="lesson-details-edit"
            variant="outline"
            onClick={() => {
              openDialog("edit", lesson)
            }}
          >
            {t("common:buttons.edit")}
          </Button>
        )}
        <Button type="button" id="lesson-details-close" variant="ghost" onClick={closeDialog}>
          {t("common:buttons.close")}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
