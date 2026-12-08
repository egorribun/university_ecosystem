/**
 * Unified event form dialog — wraps EventCreateDialog for now.
 * Full create/edit unification will come in Phase 2 when card decomposition
 * brings the edit flow into the feature layer.
 */
import {
  EventCreateDialog,
  EventImageAttachError,
  type EventCreateSubmitOptions,
} from "@/components/events/EventCreateDialog"
import { logError } from "@/app/logger"
import { captureActiveTelemetryContext } from "@/utils/telemetryContext"

interface EventFormDialogProps {
  open: boolean
  onClose: () => void
  onSuccess: () => void
  language: "ru" | "en"
}

export const EventFormDialog = ({ open, onClose, onSuccess, language }: EventFormDialogProps) => {
  return (
    <EventCreateDialog
      open={open}
      onClose={onClose}
      onCreated={async (draft, options?: EventCreateSubmitOptions) => {
        const telemetryContext = captureActiveTelemetryContext()
        const refreshAfterCreate = async () => {
          try {
            await telemetryContext.run(onSuccess)
          } catch (err) {
            // The create already committed. Refresh failures must not keep the
            // form open as though the create request itself had failed.
            logError("[EventFormDialog] refresh after create failed:", err)
          }
        }

        let eventId = options?.createdEventId ?? null
        if (!eventId) {
          try {
            const { createEvent } = await import("@/api/events")
            const created = await telemetryContext.run(() => createEvent(draft))
            eventId = created.id
          } catch (err) {
            logError("[EventFormDialog] createEvent failed:", err)
            throw err
          }
        }

        const imageFile = options?.imageFile
        if (imageFile) {
          try {
            const [{ uploadEventImage }, { default: api }] = await Promise.all([
              import("@/api/events"),
              import("@/api/client"),
            ])
            const uploadedUrl = await telemetryContext.run(() =>
              uploadEventImage(imageFile, eventId)
            )
            const normalizedImageUrl = uploadedUrl.trim()
            if (!normalizedImageUrl) {
              throw new Error("Image upload returned an empty URL")
            }
            await telemetryContext.run(() =>
              api.patch(`/events/${eventId}`, { image_url: normalizedImageUrl })
            )
          } catch (err) {
            logError("[EventFormDialog] event image attach failed:", err)
            await refreshAfterCreate()
            throw new EventImageAttachError(eventId, err)
          }
        }

        await refreshAfterCreate()
      }}
      language={language}
    />
  )
}
