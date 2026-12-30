/**
 * Unified event form dialog — wraps EventCreateDialog for now.
 * Full create/edit unification will come in Phase 2 when card decomposition
 * brings the edit flow into the feature layer.
 */
import { useEffect, useRef } from "react"
import {
  EventCreateDialog,
  EventImageAttachError,
  EventUploadCancelledError,
  type EventCreateSubmitOptions,
} from "@/components/events/EventCreateDialog"
import { logError } from "@/app/logger"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { captureActiveTelemetryContext } from "@/utils/telemetryContext"
import { awaitUpload } from "@/utils/awaitUpload"

interface EventFormDialogProps {
  open: boolean
  onClose: () => void
  onSuccess: () => void
  language: "ru" | "en"
}

export const EventFormDialog = ({ open, onClose, onSuccess, language }: EventFormDialogProps) => {
  const publishAttemptedIdsRef = useRef<Set<string>>(new Set())
  const [sessionEpoch, sessionGeneration, sessionCurrent] = useSessionIdentity()
  useEffect(() => {
    publishAttemptedIdsRef.current.clear()
  }, [sessionEpoch, sessionGeneration, sessionCurrent])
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
  const probePublishedEvent = async (
    targetEventId: string,
    telemetryContext: ReturnType<typeof captureActiveTelemetryContext>,
    logPrefix: string,
    isCurrent: () => boolean
  ): Promise<"draft" | "published" | "unknown"> => {
    const { isAxiosError } = await import("axios")
    try {
      const { default: api } = await import("@/api/client")
      await telemetryContext.run(() => api.get(`/events/${targetEventId}`))
      if (isCurrent()) {
        publishAttemptedIdsRef.current.delete(targetEventId)
      }
      return "published"
    } catch (probeErr) {
      if (isAxiosError(probeErr) && probeErr.response?.status === 404) {
        if (isCurrent()) {
          publishAttemptedIdsRef.current.delete(targetEventId)
        }
        return "draft"
      }
      if (isCurrent()) {
        logError(logPrefix, probeErr)
      }
      return "unknown"
    }
  }

  return (
    <EventCreateDialog
      open={open}
      onClose={onClose}
      onCreated={async (draft, options?: EventCreateSubmitOptions) => {
        const telemetryContext = captureActiveTelemetryContext()
        const ownsSession = captureSessionEpoch()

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

        if (!ownsSession()) {
          throw new EventUploadCancelledError()
        }

        const handleCancelledUpload = async (targetEventId: string): Promise<never> => {
          if (createdInThisSubmit) {
            try {
              const { deleteEventApiV1EventsEventIdDelete } = await import("@/api/generated")
              if (!ownsSession()) {
                throw new EventUploadCancelledError()
              }
              await telemetryContext.run(() =>
                deleteEventApiV1EventsEventIdDelete({
                  path: { event_id: targetEventId },
                  throwOnError: true,
                })
              )
            } catch (deleteErr) {
              if (!ownsSession()) {
                throw new EventUploadCancelledError()
              }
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
            if (signal) {
              await awaitUpload(uploadPromise, signal, (url) => {
                uploadedUrl = url
              })
            } else {
              uploadedUrl = await uploadPromise
            }
          } catch (err) {
            uploadFailed = { error: err }
          } finally {
            options?.onUploadPhaseChange?.(false)
          }

          if (!ownsSession()) {
            throw new EventUploadCancelledError()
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
            if (!ownsSession()) {
              throw new EventUploadCancelledError()
            }
            publishAttemptedIdsRef.current.delete(eventId)
          } catch (err) {
            if (!ownsSession()) {
              throw new EventUploadCancelledError()
            }
            if (signal?.aborted) {
              const probeState = await probePublishedEvent(
                eventId,
                telemetryContext,
                "[EventFormDialog] publish probe failed:",
                ownsSession
              )
              if (!ownsSession()) {
                throw new EventUploadCancelledError()
              }
              if (probeState === "draft") {
                return await handleCancelledUpload(eventId)
              }
              if (probeState === "published") {
                await refreshAfterCreate(telemetryContext)
                return
              }
              throw new EventImageAttachError(eventId, err)
            }
            logError("[EventFormDialog] event image attach failed:", err)
            throw new EventImageAttachError(eventId, err)
          }
        } else if (!createdInThisSubmit && eventId) {
          try {
            const { default: api } = await import("@/api/client")
            publishAttemptedIdsRef.current.add(eventId)
            await telemetryContext.run(() => api.patch(`/events/${eventId}`, { is_active: true }))
            if (!ownsSession()) {
              throw new EventUploadCancelledError()
            }
            publishAttemptedIdsRef.current.delete(eventId)
          } catch (err) {
            if (!ownsSession()) {
              throw new EventUploadCancelledError()
            }
            logError("[EventFormDialog] publish event failed:", err)
            throw err
          }
        }

        await refreshAfterCreate(telemetryContext)
      }}
      onDiscardCreatedEvent={async (targetEventId) => {
        const telemetryContext = captureActiveTelemetryContext()
        const ownsSession = captureSessionEpoch()
        if (publishAttemptedIdsRef.current.has(targetEventId)) {
          const probeState = await probePublishedEvent(
            targetEventId,
            telemetryContext,
            "[EventFormDialog] discard probe failed:",
            ownsSession
          )
          if (!ownsSession() || probeState === "unknown") return
          if (probeState === "published") {
            await refreshAfterCreate(telemetryContext)
            return
          }
        }
        try {
          const { deleteEventApiV1EventsEventIdDelete } = await import("@/api/generated")
          if (!ownsSession()) return
          await telemetryContext.run(() =>
            deleteEventApiV1EventsEventIdDelete({
              path: { event_id: targetEventId },
              throwOnError: true,
            })
          )
        } catch (deleteErr) {
          if (!ownsSession()) return
          logError("[EventFormDialog] discard delete failed:", deleteErr)
        }
      }}
      language={language}
    />
  )
}
