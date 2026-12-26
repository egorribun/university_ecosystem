/**
 * EventDetailEditDialog — edit dialog for event detail page.
 * Wraps EventEditDialog with detail-page-specific state management.
 * Handles PATCH /events/{id} and image upload.
 */

import { useState, useCallback, useMemo, useEffect } from "react"
import { useTranslation } from "react-i18next"
import { useQueryClient } from "@tanstack/react-query"
import { EventEditDialog } from "./EventEditDialog"
import { uploadEventImage } from "@/api/events"
import api from "@/api/client"
import { logError } from "@/app/logger"
import type { Event, EventEditDraft } from "@/types/Event"
import { changedFields } from "@/utils/changedFields"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { resolveCampusEventDateRange } from "@/utils/eventDateTime"
import { invalidateDashboardEvents } from "@/hooks/useDashboardEvents"

interface EventDetailEditDialogProps {
  open: boolean
  onClose: () => void
  event: Event
  onSuccess: (msg: string) => void
  onError: (msg: string) => void
}

const EMPTY_EDIT_VALUE = ""
const EVENT_DIALOG_NAMESPACES = ["events", "common"] as const

/** Rejects immediately on abort even if the underlying upload ignores the signal. */
function awaitUpload<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onValue: (value: T) => void
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => resolve()
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        onValue(value)
        resolve()
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

export function EventDetailEditDialog({
  open,
  onClose,
  event,
  onSuccess,
  onError,
}: EventDetailEditDialogProps) {
  const { t } = useTranslation(EVENT_DIALOG_NAMESPACES)
  const queryClient = useQueryClient()
  const campusTimezone = useCampusTimezone()

  const initialDraft: EventEditDraft = useMemo(
    () => ({
      id: event.id,
      title: event.title ?? EMPTY_EDIT_VALUE,
      title_en: event.title_en ?? EMPTY_EDIT_VALUE,
      description: event.description ?? EMPTY_EDIT_VALUE,
      description_en: event.description_en ?? EMPTY_EDIT_VALUE,
      event_type: event.event_type ?? EMPTY_EDIT_VALUE,
      event_type_en: event.event_type_en ?? EMPTY_EDIT_VALUE,
      location: event.location ?? EMPTY_EDIT_VALUE,
      location_en: event.location_en ?? EMPTY_EDIT_VALUE,
      starts_at: event.starts_at ?? EMPTY_EDIT_VALUE,
      ends_at: event.ends_at ?? EMPTY_EDIT_VALUE,
      speaker: event.speaker ?? EMPTY_EDIT_VALUE,
      image_url: event.image_url ?? EMPTY_EDIT_VALUE,
    }),
    [event]
  )

  const [draft, setDraft] = useState<EventEditDraft>(initialDraft)
  // What the form was filled with: a save sends only what differs from it, so a
  // field nobody touched keeps the value the server has now.
  const [openedDraft, setOpenedDraft] = useState<EventEditDraft>(initialDraft)
  // Every opening starts from the event as it is now: the detail page keeps
  // this dialog mounted, so an inline About edit or a refetch while it is
  // closed must not leave a stale draft that a later save would write back.
  // Adjusted during render (not in an effect) so the first open frame is fresh.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    // Also on closing: a closed dialog shows nothing, so only the opening matters.
    setDraft(initialDraft)
    setOpenedDraft(initialDraft)
  }
  const [loading, setLoading] = useState(false)
  const [imageLoading, setImageLoading] = useState(false)
  const [newImage, setNewImage] = useState<File | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)

  // Create/revoke ObjectURL preview when user picks a new image
  useEffect(() => {
    if (newImage) {
      const url = URL.createObjectURL(newImage)
      setPreviewUrl(url)
      return () => URL.revokeObjectURL(url)
    }
    setPreviewUrl(null)
  }, [newImage])

  // Reset state when dialog closes
  const handleClose = useCallback(() => {
    setDraft(initialDraft)
    setNewImage(null) // triggers useEffect → revokes ObjectURL + clears previewUrl
    onClose()
  }, [initialDraft, onClose])
  const originalTimes = useMemo(
    () => ({ startsAt: openedDraft.starts_at, endsAt: openedDraft.ends_at }),
    [openedDraft.starts_at, openedDraft.ends_at]
  )

  const handleSave = useCallback(
    async (uploadSignal: AbortSignal) => {
      const dateRange = resolveCampusEventDateRange(
        draft.starts_at,
        draft.ends_at,
        campusTimezone,
        originalTimes
      )
      if (!dateRange.valid || !dateRange.startsAt || !dateRange.endsAt) return

      setLoading(true)
      try {
        // Upload image if changed
        let imageUrl = draft.image_url
        if (newImage) {
          setImageLoading(true)
          await awaitUpload(
            uploadEventImage(newImage, event.id, uploadSignal),
            uploadSignal,
            (url) => {
              imageUrl = url
            }
          )
          if (uploadSignal.aborted) return
          setImageLoading(false)
        }

        const next = {
          ...draft,
          starts_at: dateRange.startsAt,
          ends_at: dateRange.endsAt,
          image_url: imageUrl,
        }
        const update = changedFields(next, openedDraft)
        // The server accepts the two instants only as a pair.
        if ("starts_at" in update || "ends_at" in update) {
          update.starts_at = next.starts_at
          update.ends_at = next.ends_at
        }
        await api.patch(`/events/${event.id}`, update)
        await queryClient.invalidateQueries({ queryKey: ["events", "detail", event.id] })
        await queryClient.invalidateQueries({ queryKey: ["events", "list"] })
        void invalidateDashboardEvents(queryClient)

        onSuccess(t("events:card.messages.saveSuccess"))
        handleClose()
      } catch (err) {
        logError("[EventDetailEditDialog] Save failed:", err)
        onError(t("events:card.messages.saveFailure"))
      } finally {
        setLoading(false)
        setImageLoading(false)
      }
    },
    [
      campusTimezone,
      draft,
      openedDraft,
      originalTimes,
      newImage,
      event.id,
      queryClient,
      onSuccess,
      onError,
      handleClose,
      t,
    ]
  )

  return (
    <EventEditDialog
      open={open}
      onClose={handleClose}
      draft={draft}
      openedDraft={openedDraft}
      setDraft={setDraft}
      onSave={(signal) => void handleSave(signal)}
      loading={loading}
      imageLoading={imageLoading}
      originalTimes={originalTimes}
      newImage={newImage}
      setNewImage={setNewImage}
      previewUrl={previewUrl}
    />
  )
}
