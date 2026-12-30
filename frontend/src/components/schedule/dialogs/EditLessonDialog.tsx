import { useState, useEffect, useId, type ChangeEvent, type FormEvent } from "react"
import { isAxiosError } from "axios"
import { useTranslation } from "react-i18next"
import api from "@/api/client"
import type { ScheduleUpdate } from "@/api/generated"
import { logError } from "@/app/logger"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { Select } from "@/components/ui/Select"
import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
import {
  type Lesson,
  type LessonParity,
  getTimeStr,
  getEndTimeStr,
} from "@/components/schedule/scheduleUtils"
import { TeacherAccountField } from "@/components/schedule/dialogs/TeacherAccountField"
import type { ScheduleUpdateReceipt } from "@/hooks/useScheduleData"
import { useSchedulePage } from "@/contexts/SchedulePageContext"
import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"

interface EditLessonDialogProps {
  lessonTypeOptions: { value: string; label: string }[]
  toBackendLessonType: (val?: string | null) => string
  toLessonTypeId?: (val?: string | null) => string
  applyScheduleUpdate: (
    updater: (prev: Lesson[]) => Lesson[]
  ) => ScheduleUpdateReceipt | Lesson[] | undefined | void
  captureScheduleReceipt?: () => Pick<ScheduleUpdateReceipt, "isCurrent" | "invalidate"> | undefined
  refresh: () => void
}

const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/

const hasWellFormedTimes = (lesson: Pick<Lesson, "start_time" | "end_time">): boolean =>
  TIME_PATTERN.test(getTimeStr(lesson)) && TIME_PATTERN.test(getEndTimeStr(lesson))

export function isEditLessonFormValid(
  lesson: Pick<Lesson, "subject" | "start_time" | "end_time"> | null
): boolean {
  if (!lesson?.subject?.trim()) return false
  return hasWellFormedTimes(lesson) && getTimeStr(lesson) < getEndTimeStr(lesson)
}

export function getLessonDatePart(value: string | null | undefined, now: Date): string {
  return value?.includes("T") ? value.split("T")[0]! : now.toISOString().split("T")[0]!
}

const TIME_ZONE_SUFFIX_PATTERN = /(?:Z|[+-]\d{2}:\d{2})$/

/**
 * GET /schedule returns aware times ("...T09:00:00Z"). ScheduleUpdate rejects a
 * PATCH that mixes aware and naive times, so an edited time keeps the zone suffix
 * of the value it replaces, matching the untouched time in the same payload.
 */
export function getLessonTimeZoneSuffix(value: string | null | undefined): string {
  if (!value?.includes("T")) return ""
  return TIME_ZONE_SUFFIX_PATTERN.exec(value)?.[0] ?? ""
}

export type EditableLessonField = "subject" | "teacher" | "room"
export type EditableLessonTimeField = "start_time" | "end_time"

export function updateLessonField(
  lesson: Lesson,
  field: EditableLessonField,
  value: string
): Lesson {
  return { ...lesson, [field]: value }
}

export function updateLessonTimeField(
  lesson: Lesson,
  field: EditableLessonTimeField,
  value: string,
  now: Date
): Lesson {
  const datePart = getLessonDatePart(lesson[field], now)
  const zoneSuffix = getLessonTimeZoneSuffix(lesson[field])
  return { ...lesson, [field]: `${datePart}T${value}:00${zoneSuffix}` }
}

function updateLessonChoice(lesson: Lesson, value: string): Lesson {
  return { ...lesson, lesson_type: value }
}

export function updateLessonParity(lesson: Lesson, value: string): Lesson {
  return { ...lesson, parity: value as LessonParity }
}

/**
 * The PATCH body holds only fields this form edits. The selected lesson is the
 * GET /schedule row, whose read-only id, created_at and lesson_type_display fields
 * the backend ScheduleUpdate schema rejects as extra input.
 * A field that still shows what the form opened with is left out (JSON drops an
 * undefined key): the server keeps its value, which may be newer than the form.
 * Without the opening lesson every field is sent. The teacher's account is sent
 * only when it was changed: a lesson restored without it (offline copy) must not
 * lose its link.
 */
export function buildLessonUpdatePayload(
  lesson: Lesson,
  lessonType: string,
  original?: Lesson | null,
  normalizeLessonType?: (val?: string | null) => string
): ScheduleUpdate {
  const teacherId = lesson.teacher_id ?? null
  const edited = (read: (from: Lesson) => unknown) => !original || read(lesson) !== read(original)
  const normalizeType = (from: Lesson) =>
    normalizeLessonType ? normalizeLessonType(from.lesson_type) : from.lesson_type
  return {
    ...(original && teacherId !== (original.teacher_id ?? null) ? { teacher_id: teacherId } : {}),
    subject: edited((from) => from.subject) ? lesson.subject : undefined,
    teacher: edited((from) => from.teacher ?? "") ? lesson.teacher : undefined,
    room: edited((from) => from.room ?? "") ? lesson.room : undefined,
    lesson_type: edited(normalizeType) ? lessonType : undefined,
    start_time: edited(getTimeStr) ? lesson.start_time : undefined,
    end_time: edited(getEndTimeStr) ? lesson.end_time : undefined,
    parity: edited((from) => from.parity) ? lesson.parity : undefined,
  }
}

export function replaceLessonById(
  lessons: Lesson[],
  lessonId: string,
  updatedLesson: Lesson
): Lesson[] {
  return lessons.map((lesson) => (lesson.id === lessonId ? updatedLesson : lesson))
}

export function createLessonFieldUpdater(
  field: EditableLessonField,
  value: string
): (lesson: Lesson | null) => Lesson | null {
  return function updateField(lesson: Lesson | null): Lesson | null {
    return lesson ? updateLessonField(lesson, field, value) : lesson
  }
}

export function createLessonTimeUpdater(
  field: EditableLessonTimeField,
  value: string,
  now: Date
): (lesson: Lesson | null) => Lesson | null {
  return function updateTime(lesson: Lesson | null): Lesson | null {
    return lesson ? updateLessonTimeField(lesson, field, value, now) : lesson
  }
}

export function createLessonChoiceUpdater(value: string): (lesson: Lesson | null) => Lesson | null {
  return function updateChoice(lesson: Lesson | null): Lesson | null {
    return lesson ? updateLessonChoice(lesson, value) : lesson
  }
}

export function createLessonParityUpdater(value: string): (lesson: Lesson | null) => Lesson | null {
  return function updateParity(lesson: Lesson | null): Lesson | null {
    return lesson ? updateLessonParity(lesson, value) : lesson
  }
}

/** Choosing an account also fills the teacher's name; removing it keeps the name. */
export function createTeacherAccountUpdater(
  teacherId: string | null,
  fullName?: string
): (lesson: Lesson | null) => Lesson | null {
  return function updateTeacherAccount(lesson: Lesson | null): Lesson | null {
    return lesson
      ? { ...lesson, teacher_id: teacherId, teacher: fullName || lesson.teacher }
      : lesson
  }
}

export function createOptimisticLessonUpdater(
  lessonId: string,
  updatedLesson: Lesson
): (lessons: Lesson[]) => Lesson[] {
  return function updateOptimistically(lessons: Lesson[]): Lesson[] {
    return replaceLessonById(lessons, lessonId, updatedLesson)
  }
}

export function createRollbackUpdater(
  optimisticLesson: Lesson,
  previousLesson: Lesson
): (lessons: Lesson[]) => Lesson[] {
  return function rollback(lessons: Lesson[]): Lesson[] {
    const optimisticIndex = lessons.indexOf(optimisticLesson)
    if (optimisticIndex < 0) return lessons

    const rolledBack = [...lessons]
    rolledBack[optimisticIndex] = previousLesson
    return rolledBack
  }
}

export function EditLessonDialog({
  lessonTypeOptions,
  toBackendLessonType,
  toLessonTypeId,
  applyScheduleUpdate,
  captureScheduleReceipt,
  refresh,
}: EditLessonDialogProps) {
  const { t } = useTranslation(["schedule", "common"])
  const dialogTitleId = useId()
  const dialogDescriptionId = useId()
  const {
    activeDialog,
    dialogSessionId,
    isDialogSessionCurrent,
    closeDialog,
    selectedLesson,
    showSnackbar,
  } = useSchedulePage()

  const isOpen = activeDialog === "edit"
  const [editLesson, setEditLesson] = useState<Lesson | null>(null)
  // Lessons with a save still on its way. A second save of one of them would take
  // the first one's unconfirmed values as what to roll back to.
  const [savingIds, setSavingIds] = useState<ReadonlySet<Lesson["id"] | undefined>>(new Set())
  const isSaving = savingIds.has(editLesson?.id)
  // The dialog session whose save is running: only that form waits for it. A form
  // opened again meanwhile holds text of its own.
  const [savingSessionId, setSavingSessionId] = useState<number | null>(null)
  const savingHere = savingSessionId === dialogSessionId
  const [saveError, setSaveError] = useState<string | null>(null)

  const isFormValid = isEditLessonFormValid(editLesson)
  const isTimeRangeInvalid =
    editLesson !== null &&
    hasWellFormedTimes(editLesson) &&
    getTimeStr(editLesson) >= getEndTimeStr(editLesson)

  // The form starts afresh from the selected lesson when another one is selected and
  // whenever the form opens or closes: "Edit" in a lesson's details keeps the same
  // lesson object, so the selection alone would not show that.
  useEffect(() => {
    setEditLesson(selectedLesson)
    setSaveError(null)
  }, [isOpen, selectedLesson])

  const { requestClose, confirmation } = useDiscardConfirmation({
    open: isOpen,
    dirty:
      editLesson !== null &&
      Object.values(
        buildLessonUpdatePayload(
          editLesson,
          toBackendLessonType(editLesson.lesson_type),
          selectedLesson,
          toLessonTypeId
        )
      ).some((value) => value !== undefined),
    saving: savingHere,
    onClose: closeDialog,
  })

  // A save can settle after its form was left. It then still reports its outcome in
  // a toast, but must not mark or close whatever dialog has been opened since.
  const handleSave = async (lesson: Lesson, sessionId: number) => {
    const optimisticId = lesson.id
    let previousLesson: Lesson | undefined
    const backendLessonType = toBackendLessonType(lesson.lesson_type)
    const updatedLesson = { ...lesson, lesson_type: backendLessonType }

    // Capture the rollback base from the same cache updater that performs the
    // optimistic write, then use the actual post-normalization/post-sharing row
    // as the operation token.
    const updateResult = applyScheduleUpdate((previous) => {
      previousLesson = previous.find((current) => current.id === optimisticId)
      return createOptimisticLessonUpdater(optimisticId, updatedLesson)(previous)
    })
    const updateReceipt = updateResult && !Array.isArray(updateResult) ? updateResult : undefined
    const receipt = updateReceipt ?? captureScheduleReceipt?.()
    const optimisticSchedule = Array.isArray(updateResult) ? updateResult : updateReceipt?.schedule
    const optimisticCacheLesson = Array.isArray(optimisticSchedule)
      ? optimisticSchedule.find((current) => current.id === optimisticId)
      : undefined

    try {
      setSaveError(null)
      setSavingIds((ids) => new Set(ids).add(optimisticId))
      setSavingSessionId(sessionId)
      await api.patch(
        `/schedule/${optimisticId}`,
        buildLessonUpdatePayload(lesson, backendLessonType, selectedLesson, toLessonTypeId)
      )
      showSnackbar(t("schedule:snackbar.updated"))
      if (receipt && !receipt.isCurrent()) {
        void receipt.invalidate()
      } else {
        refresh()
      }
      if (isDialogSessionCurrent(sessionId)) closeDialog()
    } catch (err) {
      logError("Failed to update lesson", err)
      const errorMessage =
        isAxiosError(err) && err.response?.status === 409
          ? t("schedule:lesson.conflict")
          : t("schedule:snackbar.updateError")
      if (isDialogSessionCurrent(sessionId)) setSaveError(errorMessage)
      showSnackbar(errorMessage, "error")
      // Revert optimistic update
      if (receipt && !receipt.isCurrent()) {
        void receipt.invalidate()
      } else if (optimisticCacheLesson && previousLesson) {
        applyScheduleUpdate(createRollbackUpdater(optimisticCacheLesson, previousLesson))
      }
    } finally {
      setSavingIds((ids) => {
        const rest = new Set(ids)
        rest.delete(optimisticId)
        return rest
      })
      setSavingSessionId((current) => (current === sessionId ? null : current))
    }
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (editLesson && isFormValid && !isSaving) {
      void handleSave(editLesson, dialogSessionId)
    }
  }

  function handleSubjectChange(event: ChangeEvent<HTMLInputElement>) {
    setEditLesson(createLessonFieldUpdater("subject", event.target.value))
  }

  function handleTeacherChange(event: ChangeEvent<HTMLInputElement>) {
    setEditLesson(createLessonFieldUpdater("teacher", event.target.value))
  }

  function handleTeacherAccountChange(teacherId: string | null, fullName?: string) {
    setEditLesson(createTeacherAccountUpdater(teacherId, fullName))
  }

  function handleRoomChange(event: ChangeEvent<HTMLInputElement>) {
    setEditLesson(createLessonFieldUpdater("room", event.target.value))
  }

  function handleLessonTypeChange(value: string) {
    setEditLesson(createLessonChoiceUpdater(value))
  }

  function handleStartTimeChange(event: ChangeEvent<HTMLInputElement>) {
    setEditLesson(createLessonTimeUpdater("start_time", event.target.value, new Date()))
  }

  function handleEndTimeChange(event: ChangeEvent<HTMLInputElement>) {
    setEditLesson(createLessonTimeUpdater("end_time", event.target.value, new Date()))
  }

  function handleParityChange(value: string) {
    setEditLesson(createLessonParityUpdater(value))
  }

  return (
    <>
      {/* Before the dialog: should the form close with the question up, its focus
          trap is released last, so the focus returns to the button that opened it. */}
      {confirmation}
      <Dialog
        open={isOpen}
        onClose={requestClose}
        keepTrapOnEscape
        maxWidth="sm"
        ariaLabelledBy={dialogTitleId}
        ariaDescribedBy={dialogDescriptionId}
      >
        <DialogTitle id={dialogTitleId}>{t("schedule:dialog.editTitle")}</DialogTitle>
        <p id={dialogDescriptionId} className="sr-only">
          {t("schedule:dialog.editDescription")}
        </p>
        <form onSubmit={handleSubmit}>
          <DialogContent className="space-y-5 pt-4">
            {editLesson && (
              // What is typed during the save would be lost when the form closes.
              <fieldset className="min-w-0 space-y-5" disabled={savingHere}>
                <div>
                  <label
                    htmlFor="edit-lesson-subject"
                    className="mb-2 block text-sm font-medium text-text-primary"
                  >
                    {t("schedule:form.subject")}
                  </label>
                  <Input
                    id="edit-lesson-subject"
                    type="text"
                    value={editLesson.subject || ""}
                    onChange={handleSubjectChange}
                    fullWidth
                  />
                </div>
                <div>
                  <label
                    htmlFor="edit-lesson-teacher"
                    className="mb-2 block text-sm font-medium text-text-primary"
                  >
                    {t("schedule:form.teacher")}
                  </label>
                  <Input
                    id="edit-lesson-teacher"
                    type="text"
                    value={editLesson.teacher || ""}
                    onChange={handleTeacherChange}
                    fullWidth
                  />
                </div>
                <TeacherAccountField
                  id="edit-lesson-teacher-account"
                  active={isOpen}
                  value={editLesson.teacher_id}
                  onChange={handleTeacherAccountChange}
                />
                <div>
                  <label
                    htmlFor="edit-lesson-room"
                    className="mb-2 block text-sm font-medium text-text-primary"
                  >
                    {t("schedule:form.room")}
                  </label>
                  <Input
                    id="edit-lesson-room"
                    type="text"
                    value={editLesson.room || ""}
                    onChange={handleRoomChange}
                    fullWidth
                  />
                </div>
                <div>
                  <label
                    id="edit-lesson-type-label"
                    htmlFor="edit-lesson-type-trigger"
                    className="mb-2 block text-sm font-medium text-text-primary"
                  >
                    {t("schedule:form.lessonType")}
                  </label>
                  <Select
                    id="edit-lesson-type"
                    aria-labelledby="edit-lesson-type-label"
                    value={
                      toLessonTypeId
                        ? toLessonTypeId(editLesson.lesson_type)
                        : editLesson.lesson_type || ""
                    }
                    onValueChange={handleLessonTypeChange}
                    options={lessonTypeOptions}
                    placeholder={t("schedule:form.lessonType")}
                  />
                </div>
                <div className="flex gap-4">
                  <div className="flex-1">
                    <label
                      htmlFor="edit-lesson-start-time"
                      className="mb-2 block text-sm font-medium text-text-primary"
                    >
                      {t("schedule:form.startTime")}
                    </label>
                    <Input
                      id="edit-lesson-start-time"
                      type="time"
                      value={getTimeStr(editLesson)}
                      onChange={handleStartTimeChange}
                      fullWidth
                    />
                  </div>
                  <div className="flex-1">
                    <label
                      htmlFor="edit-lesson-end-time"
                      className="mb-2 block text-sm font-medium text-text-primary"
                    >
                      {t("schedule:form.endTime")}
                    </label>
                    <Input
                      id="edit-lesson-end-time"
                      type="time"
                      value={getEndTimeStr(editLesson)}
                      onChange={handleEndTimeChange}
                      fullWidth
                    />
                  </div>
                </div>
                {isTimeRangeInvalid && (
                  <p role="alert" className="text-sm text-error-text">
                    {t("schedule:form.invalidTimeRange")}
                  </p>
                )}
                {saveError && <p className="text-sm text-error-text">{saveError}</p>}
                <div>
                  <label
                    id="edit-lesson-parity-label"
                    htmlFor="edit-lesson-parity-trigger"
                    className="mb-2 block text-sm font-medium text-text-primary"
                  >
                    {t("schedule:form.week")}
                  </label>
                  <Select
                    id="edit-lesson-parity"
                    aria-labelledby="edit-lesson-parity-label"
                    value={editLesson.parity}
                    onValueChange={handleParityChange}
                    options={[
                      { value: "both", label: t("schedule:week.both") },
                      { value: "odd", label: t("schedule:week.odd") },
                      { value: "even", label: t("schedule:week.even") },
                    ]}
                    placeholder={t("schedule:form.week")}
                  />
                </div>
              </fieldset>
            )}
          </DialogContent>
          <DialogActions>
            {savingHere && (
              <p role="status" className="mr-auto text-sm text-text-secondary">
                {t("common:statuses.saving")}
              </p>
            )}
            <Button
              id="edit-lesson-cancel"
              variant="ghost"
              type="button"
              onClick={requestClose}
              disabled={savingHere}
            >
              {t("common:buttons.cancel")}
            </Button>
            <Button
              id="edit-lesson-submit"
              variant="solid"
              type="submit"
              loading={isSaving}
              disabled={!isFormValid}
            >
              {t("common:buttons.save")}
            </Button>
          </DialogActions>
        </form>
      </Dialog>
    </>
  )
}
