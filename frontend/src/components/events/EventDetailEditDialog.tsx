/**
 * EventDetailEditDialog — edit dialog for event detail page.
 * Wraps EventEditDialog with detail-page-specific state management.
 * Handles PATCH /events/{id} and image upload.
 */

import { useState, useCallback, useMemo, useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { useQueryClient } from "@tanstack/react-query"
import { EventEditDialog } from "./EventEditDialog"
import { useEditConflict } from "@/hooks/useEditConflict"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { ifMatch, isEditConflict, rebaseOnto } from "@/utils/editConflict"
import { draftAsShown, eventFormDraft, type EventFormDraft } from "@/utils/eventDraft"
import { uploadEventImage } from "@/api/events"
import api from "@/api/client"
import { logError } from "@/app/logger"
import type { Event } from "@/types/Event"
import { changedFields } from "@/utils/changedFields"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { resolveCampusEventDateRange } from "@/utils/eventDateTime"
import { invalidateDashboardEvents } from "@/hooks/useDashboardEvents"
import { awaitUpload, createUploadedImageCache } from "@/utils/awaitUpload"
import { captureSessionEpoch } from "@/stores/sessionEpoch"

interface EventDetailEditDialogProps {
  open: boolean
  onClose: () => void
  event: Event
  onSuccess: (msg: string) => void
  onError: (msg: string) => void
}

const EVENT_DIALOG_NAMESPACES = ["events", "common"] as const

export function EventDetailEditDialog({
  open,
  onClose,
  event,
  onSuccess,
  onError,
}: EventDetailEditDialogProps) {
  const { t, i18n } = useTranslation(EVENT_DIALOG_NAMESPACES)
  const queryClient = useQueryClient()
  const campusTimezone = useCampusTimezone()

  const initialDraft = useMemo(() => eventFormDraft(event), [event])

  const [draft, setDraft] = useState<EventFormDraft>(initialDraft)
  // What the form was filled with: a save sends only what differs from it, so a
  // field nobody touched keeps the value the server has now.
  const [openedDraft, setOpenedDraft] = useState<EventFormDraft>(initialDraft)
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
  const [uploadedImageCache] = useState(createUploadedImageCache)

  // Create/revoke ObjectURL preview when user picks a new image
  useEffect(() => {
    if (newImage) {
      const url = URL.createObjectURL(newImage)
      setPreviewUrl(url)
      return () => URL.revokeObjectURL(url)
    }
    setPreviewUrl(null)
  }, [newImage])

  // The saved event as this form shows it, read after a refused save.
  const language = i18n.language.startsWith("en") ? "en" : "ru"
  const loadLatest = useCallback(async () => {
    const { data } = await api.get<Event>(`/events/${event.id}`, { params: { lang: language } })
    return eventFormDraft(data)
  }, [event.id, language])
  const conflict = useEditConflict(loadLatest)
  const clearConflict = conflict.clear
  const openingRef = useRef(0)
  const savingRef = useRef(false)

  useIsomorphicLayoutEffect(() => {
    openingRef.current += 1
    savingRef.current = false
    setLoading(false)
    setImageLoading(false)
    clearConflict()
    setNewImage(null)
  }, [open, clearConflict])

  useEffect(
    () => () => {
      openingRef.current += 1
      savingRef.current = false
    },
    []
  )

  // Reset state when dialog closes
  const handleClose = useCallback(() => {
    setDraft(initialDraft)
    setOpenedDraft(initialDraft)
    setNewImage(null) // triggers useEffect → revokes ObjectURL + clears previewUrl
    clearConflict()
    onClose()
  }, [initialDraft, clearConflict, onClose])
  const originalTimes = useMemo(
    () => ({ startsAt: openedDraft.starts_at, endsAt: openedDraft.ends_at }),
    [openedDraft.starts_at, openedDraft.ends_at]
  )

  const save = async (
    values: EventFormDraft,
    opened: EventFormDraft,
    uploadSignal: AbortSignal
  ) => {
    const dateRange = resolveCampusEventDateRange(
      values.starts_at,
      values.ends_at,
      campusTimezone,
      { startsAt: opened.starts_at, endsAt: opened.ends_at }
    )
    if (!dateRange.valid || !dateRange.startsAt || !dateRange.endsAt) return

    if (savingRef.current) return
    const opening = openingRef.current
    const ownsSession = captureSessionEpoch()
    savingRef.current = true
    setLoading(true)
    let inUpload = false
    try {
      // Upload image if changed
      let imageUrl = values.image_url
      if (newImage) {
        const cachedImageUrl = uploadedImageCache.get(newImage)
        if (cachedImageUrl !== undefined) {
          imageUrl = cachedImageUrl
        } else {
          setImageLoading(true)
          let uploadedUrl = ""
          inUpload = true
          await awaitUpload(
            uploadEventImage(newImage, event.id, uploadSignal),
            uploadSignal,
            (url) => {
              uploadedUrl = url
            }
          )
          inUpload = false
          if (uploadSignal.aborted || !ownsSession() || openingRef.current !== opening) return
          imageUrl = uploadedUrl
          uploadedImageCache.set(newImage, uploadedUrl)
          setImageLoading(false)
        }
      }

      const next = {
        ...values,
        starts_at: dateRange.startsAt,
        ends_at: dateRange.endsAt,
        image_url: imageUrl,
      }
      const update = changedFields(next, opened)
      // The server accepts the two instants only as a pair.
      if ("starts_at" in update || "ends_at" in update) {
        update.starts_at = next.starts_at
        update.ends_at = next.ends_at
      }
      const { data: saved } = await api.patch<Event>(`/events/${event.id}`, update, {
        headers: ifMatch(opened.version),
        params: { lang: language },
      })
      if (!ownsSession()) return
      // The page takes the server's answer at once: the next edit starts from it
      // and sends its version. The answer says nothing about the own registration.
      queryClient.setQueryData<Event>(
        ["events", "detail", event.id, language],
        (previous) =>
          previous && {
            ...saved,
            is_registered: previous.is_registered,
            my_qr_token: previous.my_qr_token,
          }
      )
      // Not awaited: saved is saved, and a refetch may wait for the connection.
      void queryClient.invalidateQueries({ queryKey: ["events", "detail", event.id] })
      void queryClient.invalidateQueries({ queryKey: ["events", "list"] })
      void invalidateDashboardEvents(queryClient)

      onSuccess(t("events:card.messages.saveSuccess"))
      if (openingRef.current === opening) handleClose()
    } catch (err) {
      if (!ownsSession() || (inUpload && openingRef.current !== opening)) return
      logError("[EventDetailEditDialog] Save failed:", err)
      // A form opened again meanwhile holds another version than the refused one.
      if (isEditConflict(err) && openingRef.current === opening) conflict.report(opened.version)
      else onError(t("events:card.messages.saveFailure"))
    } finally {
      if (openingRef.current === opening) {
        savingRef.current = false
        setLoading(false)
        setImageLoading(false)
      }
    }
  }

  const takeLatest = (latest: EventFormDraft) => {
    setDraft(latest)
    setOpenedDraft(latest)
    setNewImage(null)
    conflict.accept()
  }

  const saveOverLatest = (latest: EventFormDraft, uploadSignal: AbortSignal) => {
    const rebased = rebaseOnto(draft, openedDraft, latest, (values) =>
      draftAsShown(values, campusTimezone)
    )
    setDraft(rebased)
    setOpenedDraft(latest)
    conflict.clear()
    void save(rebased, latest, uploadSignal)
  }

  return (
    <EventEditDialog
      open={open}
      onClose={handleClose}
      draft={draft}
      openedDraft={openedDraft}
      setDraft={setDraft}
      onSave={(signal) => void save(draft, openedDraft, signal)}
      loading={loading}
      imageLoading={imageLoading}
      originalTimes={originalTimes}
      newImage={newImage}
      setNewImage={setNewImage}
      previewUrl={previewUrl}
      conflict={{
        state: conflict.state,
        onShow: () => void conflict.show(),
        onUseLatest: takeLatest,
        onSaveAnyway: saveOverLatest,
      }}
    />
  )
}
