import { useState, useEffect, useId, type ChangeEvent, type FormEvent } from "react"
import { useTranslation } from "react-i18next"
import { isAxiosError } from "axios"
import api from "@/api/client"
import type { ScheduleCreate } from "@/api/generated"
import { logError } from "@/app/logger"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { Select } from "@/components/ui/Select"
import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
import {
  type LessonParity,
  type AddLessonFields,
  type LessonTypeConfig,
} from "@/components/schedule/scheduleUtils"
import { TeacherAccountField } from "@/components/schedule/dialogs/TeacherAccountField"
import { useSchedulePage } from "@/contexts/SchedulePageContext"
import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"
import type { ScheduleUpdateReceipt } from "@/hooks/useScheduleData"
import { changedFields } from "@/utils/changedFields"

interface AddLessonDialogProps {
  selectedGroupId: string | null
  defaultLessonType: string
  lessonTypeOptions: { value: string; label: string }[]
  lessonTypeConfigs: LessonTypeConfig[]
  refresh: () => void
  captureScheduleReceipt?: () => Pick<ScheduleUpdateReceipt, "isCurrent" | "invalidate"> | undefined
}

/** Recurring lessons use the reference week 1970-01-05..11 in campus wall time.
 * Example accepted by ScheduleCreate: monday -> 1970-01-05T09:00:00.
 * No UTC conversion: weekday/time, not a dated occurrence, define the lesson.
 */
const SCHEDULE_WEEKDAYS: readonly ScheduleCreate["weekday"][] = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]

function resolveScheduleWeekday(weekday: string): ScheduleCreate["weekday"] {
  const index = SCHEDULE_WEEKDAYS.indexOf(weekday as ScheduleCreate["weekday"])
  if (index < 0) {
    throw new Error("Invalid recurring lesson time")
  }
  return SCHEDULE_WEEKDAYS[index]!
}

export function recurringLessonDateTime(weekday: string, time: string): string {
  const resolved = resolveScheduleWeekday(weekday)
  const index = SCHEDULE_WEEKDAYS.indexOf(resolved)
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error("Invalid recurring lesson time")
  }
  return `1970-01-${String(5 + index).padStart(2, "0")}T${time}:00`
}

const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/

export function isAddLessonFormValid(
  fields: Pick<AddLessonFields, "subject" | "startTime" | "endTime">
): boolean {
  return (
    fields.subject.trim() !== "" &&
    TIME_PATTERN.test(fields.startTime) &&
    TIME_PATTERN.test(fields.endTime) &&
    fields.startTime < fields.endTime
  )
}

export function resolveBackendLessonType(
  lessonType: string,
  lessonTypeConfigs: LessonTypeConfig[]
): string {
  const match = lessonTypeConfigs.find((config) => config.id === lessonType)
  return match ? (match.backend[0] ?? lessonType) : lessonType
}

export type AddLessonTextField = "subject" | "teacher" | "room" | "startTime" | "endTime"

export function updateAddLessonField(
  fields: AddLessonFields,
  field: AddLessonTextField,
  value: string
): AddLessonFields {
  return { ...fields, [field]: value }
}

export function createAddLessonFieldUpdater(
  field: AddLessonTextField,
  value: string
): (fields: AddLessonFields) => AddLessonFields {
  return function updateField(fields: AddLessonFields): AddLessonFields {
    return updateAddLessonField(fields, field, value)
  }
}

export function updateAddLessonChoice(
  fields: AddLessonFields,
  field: "lessonType" | "parity",
  value: string
): AddLessonFields {
  return { ...fields, [field]: value }
}

export function createAddLessonChoiceUpdater(
  field: "lessonType" | "parity",
  value: string
): (fields: AddLessonFields) => AddLessonFields {
  return function updateChoice(fields: AddLessonFields): AddLessonFields {
    return updateAddLessonChoice(fields, field, value)
  }
}

export function resetAddLessonTextFields(fields: AddLessonFields): AddLessonFields {
  return { ...fields, subject: "", teacher: "", teacherId: null, room: "" }
}

function createEmptyAddFields(lessonType: string): AddLessonFields {
  return {
    subject: "",
    teacher: "",
    teacherId: null,
    room: "",
    lessonType,
    startTime: "",
    endTime: "",
    parity: "both",
  }
}

export function AddLessonDialog({
  selectedGroupId,
  defaultLessonType,
  lessonTypeOptions,
  lessonTypeConfigs,
  refresh,
  captureScheduleReceipt,
}: AddLessonDialogProps) {
  const { t } = useTranslation(["schedule", "common"])
  const dialogTitleId = useId()
  const dialogDescriptionId = useId()
  const {
    activeDialog,
    dialogSessionId,
    isDialogSessionCurrent,
    closeDialog,
    showSnackbar,
    addDay,
  } = useSchedulePage()

  const isOpen = activeDialog === "add"

  const [addFields, setAddFields] = useState<AddLessonFields>(() =>
    createEmptyAddFields(defaultLessonType)
  )
  // The values before the first edit; null while the form is as it was offered.
  const [openedFields, setOpenedFields] = useState<AddLessonFields | null>(null)
  const editFields = (update: (fields: AddLessonFields) => AddLessonFields) => {
    setOpenedFields((opened) => opened ?? addFields)
    setAddFields(update)
  }
  const [lastAddDay, setLastAddDay] = useState<string | null>(addDay)
  if (addDay !== null && addDay !== lastAddDay) {
    setLastAddDay(addDay)
    if (lastAddDay !== null) {
      setAddFields(createEmptyAddFields(defaultLessonType))
      setOpenedFields(null)
    }
  }

  const [addingSessionId, setAddingSessionId] = useState<number | null>(null)
  const isAdding = addingSessionId === dialogSessionId

  const isFormValid = isAddLessonFormValid(addFields)
  const isTimeRangeInvalid =
    TIME_PATTERN.test(addFields.startTime) &&
    TIME_PATTERN.test(addFields.endTime) &&
    addFields.startTime >= addFields.endTime

  const handleClose = () => {
    setAddFields(createEmptyAddFields(defaultLessonType))
    setOpenedFields(null)
    closeDialog()
  }

  const { requestClose, confirmation } = useDiscardConfirmation({
    open: isOpen,
    dirty: openedFields !== null && Object.keys(changedFields(addFields, openedFields)).length > 0,
    saving: isAdding,
    onClose: handleClose,
  })

  // Sync default lesson type
  useEffect(() => {
    if (!defaultLessonType) return
    setAddFields((prev) => {
      // If current type is valid, keep it, else reset
      if (lessonTypeOptions.some((option) => option.value === prev.lessonType)) return prev
      return { ...prev, lessonType: defaultLessonType }
    })
  }, [defaultLessonType, lessonTypeOptions])

  const handleAddLesson = async (sessionId: number) => {
    if (!selectedGroupId || !addDay) return

    // Resolve backend lesson type
    const backendType = resolveBackendLessonType(addFields.lessonType, lessonTypeConfigs)
    const weekday = resolveScheduleWeekday(addDay)

    // Typed by the backend create schema, so no field outside it can be posted.
    const payload: ScheduleCreate = {
      subject: addFields.subject,
      teacher: addFields.teacher,
      ...(addFields.teacherId ? { teacher_id: addFields.teacherId } : {}),
      room: addFields.room,
      lesson_type: backendType,
      start_time: recurringLessonDateTime(weekday, addFields.startTime),
      end_time: recurringLessonDateTime(weekday, addFields.endTime),
      weekday,
      parity: addFields.parity,
      group_id: selectedGroupId,
    }

    const receipt = captureScheduleReceipt?.()
    try {
      setAddingSessionId(sessionId)
      await api.post("/schedule", payload)
      showSnackbar(t("schedule:snackbar.added"))
      if (receipt && !receipt.isCurrent()) {
        void receipt.invalidate()
      } else {
        refresh()
      }
      if (isDialogSessionCurrent(sessionId)) {
        closeDialog()
        setAddFields(resetAddLessonTextFields)
        setOpenedFields(null)
      }
    } catch (e) {
      logError("Failed to add lesson", e)
      if (isDialogSessionCurrent(sessionId)) {
        showSnackbar(
          isAxiosError(e) && e.response?.status === 409
            ? t("schedule:lesson.conflict")
            : t("schedule:snackbar.addError"),
          "error"
        )
      }
    } finally {
      setAddingSessionId((current) => (current === sessionId ? null : current))
    }
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (isFormValid && !isAdding) {
      void handleAddLesson(dialogSessionId)
    }
  }

  function handleSubjectChange(event: ChangeEvent<HTMLInputElement>) {
    editFields(createAddLessonFieldUpdater("subject", event.target.value))
  }

  function handleTeacherChange(event: ChangeEvent<HTMLInputElement>) {
    editFields(createAddLessonFieldUpdater("teacher", event.target.value))
  }

  function handleTeacherAccountChange(teacherId: string | null, fullName?: string) {
    editFields((fields) => ({ ...fields, teacherId, teacher: fullName || fields.teacher }))
  }

  function handleRoomChange(event: ChangeEvent<HTMLInputElement>) {
    editFields(createAddLessonFieldUpdater("room", event.target.value))
  }

  function handleStartTimeChange(event: ChangeEvent<HTMLInputElement>) {
    editFields(createAddLessonFieldUpdater("startTime", event.target.value))
  }

  function handleEndTimeChange(event: ChangeEvent<HTMLInputElement>) {
    editFields(createAddLessonFieldUpdater("endTime", event.target.value))
  }

  function handleLessonTypeChange(value: string) {
    editFields(createAddLessonChoiceUpdater("lessonType", value))
  }

  function handleParityChange(value: string) {
    editFields(createAddLessonChoiceUpdater("parity", value as LessonParity))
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
        fullWidth
        ariaLabelledBy={dialogTitleId}
        ariaDescribedBy={dialogDescriptionId}
      >
        <DialogTitle id={dialogTitleId}>{t("schedule:dialog.addTitle")}</DialogTitle>
        <p id={dialogDescriptionId} className="sr-only">
          {t("schedule:dialog.addDescription")}
        </p>
        <form onSubmit={handleSubmit}>
          <DialogContent className="space-y-5 pt-4">
            {/* What is typed during the save would be lost when the form closes. */}
            <fieldset className="min-w-0 space-y-5" disabled={isAdding}>
              <div>
                <label
                  htmlFor="add-lesson-subject"
                  className="mb-2 block text-sm font-medium text-text-primary"
                >
                  {t("schedule:form.subject")}
                </label>
                <Input
                  id="add-lesson-subject"
                  value={addFields.subject}
                  onChange={handleSubjectChange}
                  fullWidth
                />
              </div>
              <div>
                <label
                  htmlFor="add-lesson-teacher"
                  className="mb-2 block text-sm font-medium text-text-primary"
                >
                  {t("schedule:form.teacher")}
                </label>
                <Input
                  id="add-lesson-teacher"
                  value={addFields.teacher}
                  onChange={handleTeacherChange}
                  fullWidth
                />
              </div>
              <TeacherAccountField
                id="add-lesson-teacher-account"
                active={isOpen}
                value={addFields.teacherId}
                onChange={handleTeacherAccountChange}
              />
              <div>
                <label
                  htmlFor="add-lesson-room"
                  className="mb-2 block text-sm font-medium text-text-primary"
                >
                  {t("schedule:form.room")}
                </label>
                <Input
                  id="add-lesson-room"
                  value={addFields.room}
                  onChange={handleRoomChange}
                  fullWidth
                />
              </div>
              <div>
                <label
                  id="add-lesson-type-label"
                  htmlFor="add-lesson-type-trigger"
                  className="mb-2 block text-sm font-medium text-text-primary"
                >
                  {t("schedule:form.lessonType")}
                </label>
                <Select
                  id="add-lesson-type"
                  aria-labelledby="add-lesson-type-label"
                  value={addFields.lessonType}
                  onValueChange={handleLessonTypeChange}
                  options={lessonTypeOptions}
                  placeholder={t("schedule:form.lessonType")}
                />
              </div>
              <div className="flex gap-4">
                <div className="flex-1">
                  <label
                    htmlFor="add-lesson-start-time"
                    className="mb-2 block text-sm font-medium text-text-primary"
                  >
                    {t("schedule:form.startTime")}
                  </label>
                  <Input
                    id="add-lesson-start-time"
                    type="time"
                    value={addFields.startTime}
                    onChange={handleStartTimeChange}
                    fullWidth
                  />
                </div>
                <div className="flex-1">
                  <label
                    htmlFor="add-lesson-end-time"
                    className="mb-2 block text-sm font-medium text-text-primary"
                  >
                    {t("schedule:form.endTime")}
                  </label>
                  <Input
                    id="add-lesson-end-time"
                    type="time"
                    value={addFields.endTime}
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
              <div>
                <label
                  id="add-lesson-parity-label"
                  htmlFor="add-lesson-parity-trigger"
                  className="mb-2 block text-sm font-medium text-text-primary"
                >
                  {t("schedule:form.week")}
                </label>
                <Select
                  id="add-lesson-parity"
                  aria-labelledby="add-lesson-parity-label"
                  value={addFields.parity}
                  onValueChange={handleParityChange}
                  options={[
                    { value: "both", label: t("schedule:week.both") },
                    { value: "odd", label: t("schedule:week.odd") },
                    { value: "even", label: t("schedule:week.even") },
                  ]}
                />
              </div>
            </fieldset>
          </DialogContent>
          <DialogActions>
            {isAdding && (
              <p role="status" className="mr-auto text-sm text-text-secondary">
                {t("common:statuses.saving")}
              </p>
            )}
            <Button
              id="add-lesson-cancel"
              variant="ghost"
              type="button"
              onClick={requestClose}
              disabled={isAdding}
            >
              {t("common:buttons.cancel")}
            </Button>
            <Button
              id="add-lesson-submit"
              variant="solid"
              type="submit"
              loading={isAdding}
              disabled={!isFormValid}
            >
              {t("schedule:buttons.add")}
            </Button>
          </DialogActions>
        </form>
      </Dialog>
    </>
  )
}
