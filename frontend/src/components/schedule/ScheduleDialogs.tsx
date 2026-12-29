import { useScheduleData } from "@/hooks/useScheduleData"
import type { LessonTypeLabelResolver } from "./scheduleUtils"
import { LessonDetailsDialog } from "./dialogs/LessonDetailsDialog"
import { AddLessonDialog } from "./dialogs/AddLessonDialog"
import { EditLessonDialog } from "./dialogs/EditLessonDialog"

type ScheduleDialogsProps = Pick<
  ReturnType<typeof useScheduleData>,
  | "user"
  | "selectedGroup"
  | "defaultLessonType"
  | "lessonTypeOptions"
  | "lessonTypeConfigs"
  | "refresh"
  | "rawSchedule"
  | "toBackendLessonType"
  | "applyScheduleUpdate"
  | "getLessonTypeColor"
> & {
  captureScheduleReceipt?: ReturnType<typeof useScheduleData>["captureScheduleReceipt"]
  // Add mapped helpers if needed
  getLessonTypeLabel: LessonTypeLabelResolver
}

export function ScheduleDialogs({
  user,
  selectedGroup,
  defaultLessonType,
  lessonTypeOptions,
  lessonTypeConfigs,
  refresh,
  rawSchedule,
  toBackendLessonType,
  applyScheduleUpdate,
  captureScheduleReceipt,
  getLessonTypeColor,
  getLessonTypeLabel,
}: ScheduleDialogsProps) {
  return (
    <>
      <LessonDetailsDialog
        userRole={user?.role}
        userId={user?.id}
        getLessonTypeColor={getLessonTypeColor}
        getLessonTypeLabel={getLessonTypeLabel}
      />
      <AddLessonDialog
        selectedGroupId={selectedGroup}
        defaultLessonType={defaultLessonType}
        lessonTypeOptions={lessonTypeOptions}
        lessonTypeConfigs={lessonTypeConfigs}
        refresh={refresh}
        captureScheduleReceipt={captureScheduleReceipt}
      />
      <EditLessonDialog
        schedule={rawSchedule}
        lessonTypeOptions={lessonTypeOptions}
        toBackendLessonType={toBackendLessonType}
        applyScheduleUpdate={applyScheduleUpdate}
        refresh={refresh}
      />
    </>
  )
}
