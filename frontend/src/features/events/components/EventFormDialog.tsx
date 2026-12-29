/**
 * Unified event form dialog — wraps EventCreateDialog for now.
 * Full create/edit unification will come in Phase 2 when card decomposition
 * brings the edit flow into the feature layer.
 */
import { useRef } from "react"
import {
  EventCreateDialog,
  EventImageAttachError,
  EventUploadCancelledError,
  type EventCreateSubmitOptions,
} from "@/components/events/EventCreateDialog"
import { logError } from "@/app/logger"
import { captureActiveTelemetryContext } from "@/utils/telemetryContext"

function raceUpload<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Upload aborted", "AbortError"))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Upload aborted", "AbortError"))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

interface EventFormDialogProps {
  open: boolean
  onClose: () => void
  onSuccess: () => void
  language: "ru" | "en"
}

export const EventFormDialog = ({ open, onClose, onSuccess, language }: EventFormDialogProps) => {
  const publishAttemptedIdsRef = useRef<Set<string>>(new Set())
  const refreshAfterCreate = async (
    telemetryContext: ReturnType<typeof captureActiveTelemetryContext>
  ) => {
    try {
      await telemetryContext.run(onSuccess)
    } catch (err) {
      // The create already committed. Refresh failures must not keep the
      // form open as though the create request itself had failed.
      logError("[EventFormDialog] refresh after create failed:", err)
    }
  }

  return (
    <EventCreateDialog
      open={open}
      onClose={onClose}
      onCreated={async (draft, options?: EventCreateSubmitOptions) => {
        const telemetryContext = captureActiveTelemetryContext()

        const imageFile = options?.imageFile
        const createdInThisSubmit = !options?.createdEventId
        let eventId = options?.createdEventId ?? null
        if (!eventId) {
          try {
            const { createEvent } = await import("@/api/events")
            const created = await telemetryContext.run(() =>
              createEvent(imageFile ? { ...draft, is_active: false } : draft)
            )
            eventId = created.id
          } catch (err) {
            logError("[EventFormDialog] createEvent failed:", err)
            throw err
          }
        }

        const handleCancelledUpload = async (targetEventId: string): Promise<never> => {
          if (createdInThisSubmit) {
            try {
              const { deleteEventApiV1EventsEventIdDelete } = await import("@/api/generated")
              await telemetryContext.run(() =>
                deleteEventApiV1EventsEventIdDelete({
                  path: { event_id: targetEventId },
                  throwOnError: true,
                })
              )
            } catch (deleteErr) {
              logError("[EventFormDialog] rollback delete after cancel failed:", deleteErr)
              throw new EventImageAttachError(targetEventId, deleteErr)
            }
          }
          throw new EventUploadCancelledError()
        }

        if (imageFile) {
          const signal = options?.signal
          if (signal?.aborted) {
            return await handleCancelledUpload(eventId)
          }
          let uploadedUrl = ""
          let uploadFailed: { error: unknown } | null = null
          options?.onUploadPhaseChange?.(true)
          try {
            const { uploadEventImage } = await import("@/api/events")
            const uploadPromise = telemetryContext.run(() =>
              signal
                ? uploadEventImage(imageFile, eventId, signal)
                : uploadEventImage(imageFile, eventId)
            )
            uploadedUrl = signal ? await raceUpload(uploadPromise, signal) : await uploadPromise
          } catch (err) {
            uploadFailed = { error: err }
          } finally {
            options?.onUploadPhaseChange?.(false)
          }

          if (signal?.aborted) {
            return await handleCancelledUpload(eventId)
          }
          if (uploadFailed !== null) {
            logError("[EventFormDialog] event image attach failed:", uploadFailed.error)
            throw new EventImageAttachError(eventId, uploadFailed.error)
          }

          try {
            const { default: api } = await import("@/api/client")
            const normalizedImageUrl = uploadedUrl.trim()
            if (!normalizedImageUrl) {
              throw new Error("Image upload returned an empty URL")
            }
            const patchBody = { image_url: normalizedImageUrl, is_active: true }
            publishAttemptedIdsRef.current.add(eventId)
            await telemetryContext.run(() =>
              signal
                ? api.patch(`/events/${eventId}`, patchBody, { signal })
                : api.patch(`/events/${eventId}`, patchBody)
            )
            publishAttemptedIdsRef.current.delete(eventId)
          } catch (err) {
            logError("[EventFormDialog] event image attach failed:", err)
            throw new EventImageAttachError(eventId, err)
          }
        } else if (!createdInThisSubmit && eventId) {
          try {
            const { default: api } = await import("@/api/client")
            publishAttemptedIdsRef.current.add(eventId)
            await telemetryContext.run(() => api.patch(`/events/${eventId}`, { is_active: true }))
            publishAttemptedIdsRef.current.delete(eventId)
          } catch (err) {
            logError("[EventFormDialog] publish event failed:", err)
            throw err
          }
        }

        await refreshAfterCreate(telemetryContext)
      }}
      onDiscardCreatedEvent={async (targetEventId) => {
        const telemetryContext = captureActiveTelemetryContext()
        if (publishAttemptedIdsRef.current.has(targetEventId)) {
          const { isAxiosError } = await import("axios")
          let confirmedDraft = false
          try {
            const { default: api } = await import("@/api/client")
            await telemetryContext.run(() => api.get(`/events/${targetEventId}`))
          } catch (probeErr) {
            if (isAxiosError(probeErr) && probeErr.response?.status === 404) {
              confirmedDraft = true
              publishAttemptedIdsRef.current.delete(targetEventId)
            } else {
              logError("[EventFormDialog] discard probe failed:", probeErr)
              return
            }
          }
          if (!confirmedDraft) {
            publishAttemptedIdsRef.current.delete(targetEventId)
            await refreshAfterCreate(telemetryContext)
            return
          }
        }
        try {
          const { deleteEventApiV1EventsEventIdDelete } = await import("@/api/generated")
          await telemetryContext.run(() =>
            deleteEventApiV1EventsEventIdDelete({
              path: { event_id: targetEventId },
              throwOnError: true,
            })
          )
        } catch (deleteErr) {
          logError("[EventFormDialog] discard delete failed:", deleteErr)
        }
      }}
      language={language}
    />
  )
}
