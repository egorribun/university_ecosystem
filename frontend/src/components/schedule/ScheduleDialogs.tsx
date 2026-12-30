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
  | "toBackendLessonType"
  | "applyScheduleUpdate"
  | "getLessonTypeColor"
> & {
  toLessonTypeId?: ReturnType<typeof useScheduleData>["toLessonTypeId"]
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
  toBackendLessonType,
  toLessonTypeId,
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
        lessonTypeOptions={lessonTypeOptions}
        toBackendLessonType={toBackendLessonType}
        toLessonTypeId={toLessonTypeId}
        applyScheduleUpdate={applyScheduleUpdate}
        captureScheduleReceipt={captureScheduleReceipt}
        refresh={refresh}
      />
    </>
  )
}
