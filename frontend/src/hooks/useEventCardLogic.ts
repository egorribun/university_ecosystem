import { useState, useMemo, useEffect, useCallback, useRef } from "react"
import { useTranslation } from "react-i18next"
import { formatRelativeTime } from "@/utils/date"

import api from "@/api/client"
import { useAuth } from "@/contexts/AuthContext"
import { canManageEvent } from "@/features/events/permissions"
import { useEventRegistration } from "@/hooks/useEventRegistration"
import { useEditConflict } from "@/hooks/useEditConflict"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import type { Event, EventEditDraft } from "@/types/Event"
import { ifMatch, isEditConflict, rebaseOnto } from "@/utils/editConflict"
import { draftAsShown, eventFormDraft, type EventFormDraft } from "@/utils/eventDraft"
import { captureActiveTelemetryContext } from "@/utils/telemetryContext"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { eventDateErrorTranslationKey, resolveCampusEventDateRange } from "@/utils/eventDateTime"
import { useMinuteClock } from "@/hooks/useMinuteClock"
import { changedFields } from "@/utils/changedFields"
import { awaitUpload, createUploadedImageCache } from "@/utils/awaitUpload"

// dayjs extensions removed

const parseDate = (d?: string | null) => {
  if (!d) return new Date(NaN)
  return new Date(d.includes("T") ? d : d.replace(" ", "T"))
}

interface UseEventCardLogicProps extends Partial<Event> {
  id: string
  // Optional callbacks or initial states if needed
  onChange?: () => void
}

export function useEventCardLogic({
  id,
  title = "",
  title_en = "",
  description = "",
  description_en = "",
  event_type = "",
  event_type_en = "",
  location = "",
  location_en = "",
  starts_at = "",
  ends_at = "",
  participant_count = 0,
  is_registered,
  speaker = "",
  image_url = "",
  version,
  created_by,
  onChange,
}: UseEventCardLogicProps) {
  const { user } = useAuth()
  const canManage = canManageEvent(user, created_by)
  const managerOwner = user ? user.id : null
  const [sessionEpoch, sessionGeneration, sessionCurrent] = useSessionIdentity()
  const sessionKey = JSON.stringify([sessionEpoch, sessionGeneration, sessionCurrent])
  const campusTimezone = useCampusTimezone()
  const { t, i18n } = useTranslation(["events", "common"])

  // -- UI State --
  const [snackbar, setSnackbar] = useState<string>("")
  const [loading, setLoading] = useState(false)
  const [menuAnchor, setMenuAnchor] = useState<null | HTMLElement>(null)
  const [editOpen, setEditOpen] = useState(false)
  const editSessionRef = useRef(0)
  const mountedRef = useRef(false)
  const activeSaveSessionRef = useRef<number | null>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const prevOwnerRef = useRef({ canManage, managerOwner, sessionKey })
  const ownerVersionRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      editSessionRef.current += 1
    }
  }, [])
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)

  // -- Image Upload State --
  const [newImage, setNewImage] = useState<File | null>(null)
  const [imageLoading, setImageLoading] = useState(false)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [uploadedImageCache] = useState(createUploadedImageCache)

  // -- Edit Form State --
  // The form stays null until the user edits it, so it always reflects the card's
  // current props. Opening the dialog clears it (see setEditOpenFresh). `opened`
  // keeps what the first edit started from: a save sends only what differs.
  const [edit, setEdit] = useState<{ draft: EventFormDraft; opened: EventFormDraft } | null>(null)
  const [ownerScope, setOwnerScope] = useState({ canManage, managerOwner })
  if (ownerScope.canManage !== canManage || ownerScope.managerOwner !== managerOwner) {
    setOwnerScope({ canManage, managerOwner })
    setEditOpen(false)
    setConfirmDeleteOpen(false)
    setNewImage(null)
    setPreviewUrl(null)
    setEdit(null)
    setLoading(false)
    setImageLoading(false)
  }
  const [sessionScope, setSessionScope] = useState(sessionKey)
  if (sessionScope !== sessionKey) {
    setSessionScope(sessionKey)
    setLoading(false)
    setImageLoading(false)
  }
  const propsDraft = useMemo(
    () =>
      eventFormDraft({
        title,
        title_en,
        description,
        description_en,
        event_type,
        event_type_en,
        location,
        location_en,
        starts_at,
        ends_at,
        speaker,
        image_url,
        version,
      }),
    [
      title,
      title_en,
      description,
      description_en,
      event_type,
      event_type_en,
      location,
      location_en,
      starts_at,
      ends_at,
      speaker,
      image_url,
      version,
    ]
  )
  const editData = edit?.draft ?? propsDraft
  const openedData = edit?.opened ?? propsDraft
  const setEditData = useCallback(
    (next: EventEditDraft) =>
      setEdit((current) => ({ draft: next, opened: current?.opened ?? propsDraft })),
    [propsDraft]
  )
  // The saved event as the form shows it, read after a refused save.
  const activeLocale = i18n?.language || "en-US"
  const language = activeLocale.startsWith("en") ? "en" : "ru"
  const loadLatest = useCallback(async () => {
    const { data } = await api.get<Event>(`/events/${id}`, { params: { lang: language } })
    return eventFormDraft(data)
  }, [id, language])
  const conflict = useEditConflict(loadLatest)
  const clearConflict = conflict.clear

  useIsomorphicLayoutEffect(() => {
    const prev = prevOwnerRef.current
    if (
      prev.canManage === canManage &&
      prev.managerOwner === managerOwner &&
      prev.sessionKey === sessionKey
    ) {
      return
    }
    prevOwnerRef.current = { canManage, managerOwner, sessionKey }
    ownerVersionRef.current += 1
    editSessionRef.current += 1
    activeSaveSessionRef.current = null
    uploadAbortRef.current?.abort()
    uploadAbortRef.current = null
    clearConflict()
  }, [canManage, managerOwner, sessionKey, clearConflict])

  const setEditOpenFresh = useCallback(
    (open: boolean) => {
      editSessionRef.current += 1
      clearConflict()
      // Closing a draft does not cancel its already-dispatched server writes.
      // Keep busy until the entire earlier upload/PATCH chain settles.
      if (open) setEdit(null)
      else setNewImage(null) // Discard cancelled uploads and release their preview through the effect.
      setEditOpen(open)
    },
    [clearConflict]
  )

  const menuId = useMemo(() => `event-card-menu-${id}`, [id])

  // -- Event Registration Hook --
  const registration = useEventRegistration({
    eventId: id,
    user,
    initialRegistered: is_registered ?? undefined,
    initialParticipantCount: participant_count,
    onNotify: setSnackbar,
  })

  // -- Computed Properties --
  // Live/soon/ended depend on the current time, so the memos re-run on a minute tick.
  const clock = useMinuteClock()

  const timeStatus = useMemo(() => {
    const now = new Date(clock)
    const start = parseDate(starts_at)
    const end = parseDate(ends_at)

    if (now > start && now < end) return { status: "live" as const }

    const diffMs = start.getTime() - now.getTime()
    if (diffMs > 0 && diffMs < 24 * 60 * 60 * 1000) {
      return { status: "soon" as const, timeText: formatRelativeTime(start, activeLocale) }
    }
    return { status: "none" as const }
  }, [starts_at, ends_at, clock, activeLocale])

  const eventEnded = useMemo(() => {
    const end = parseDate(ends_at)
    return !isNaN(end.getTime()) && end.getTime() <= clock
  }, [ends_at, clock])

  const cardImageUrl = useMemo(
    () => (canManage && previewUrl) || image_url || undefined,
    [canManage, image_url, previewUrl]
  )

  // -- Side Effects --
  useEffect(() => {
    if (newImage) {
      const url = URL.createObjectURL(newImage)
      setPreviewUrl(url)
      return () => URL.revokeObjectURL(url)
    }
    setPreviewUrl(null)
  }, [newImage])

  // -- Handlers --
  const save = async (
    values: EventFormDraft,
    opened: EventFormDraft,
    uploadSignal?: AbortSignal
  ) => {
    const session = editSessionRef.current
    const startOwnerVersion = ownerVersionRef.current
    if (!mountedRef.current || activeSaveSessionRef.current !== null) return
    const ownsSession = captureSessionEpoch()
    const isSameOwner = () => ownerVersionRef.current === startOwnerVersion && ownsSession()
    const isCurrentEdit = () => mountedRef.current && editSessionRef.current === session
    const dateRange = resolveCampusEventDateRange(
      values.starts_at ?? "",
      values.ends_at ?? "",
      campusTimezone,
      { startsAt: opened.starts_at, endsAt: opened.ends_at }
    )
    if (!dateRange.valid || !dateRange.startsAt || !dateRange.endsAt) {
      const field = dateRange.startError ? "start" : "end"
      const error = dateRange.startError ?? dateRange.endError ?? "invalid"
      setSnackbar(t(eventDateErrorTranslationKey(error, field)))
      return
    }

    const telemetryContext = captureActiveTelemetryContext()
    activeSaveSessionRef.current = session
    setLoading(true)
    try {
      let imgUrl = values.image_url
      const image = newImage
      if (image) {
        const cachedImageUrl = uploadedImageCache.get(image)
        if (cachedImageUrl !== undefined) {
          imgUrl = cachedImageUrl
        } else {
          setImageLoading(true)
          const data = new FormData()
          data.append("file", image)
          data.append("event_id", id)
          const uploadController = new AbortController()
          uploadAbortRef.current = uploadController
          const signal = uploadSignal
            ? AbortSignal.any([uploadSignal, uploadController.signal])
            : uploadController.signal
          const uploadPromise = telemetryContext.run(() =>
            api.post<{ url: string }>(`/events/upload_image`, data, { signal })
          )
          let uploadedUrl = ""
          try {
            await awaitUpload(uploadPromise, signal, (uploadRes) => {
              uploadedUrl = uploadRes.data.url
            })
          } finally {
            if (uploadAbortRef.current === uploadController) uploadAbortRef.current = null
          }
          if (signal.aborted || !isSameOwner()) return
          imgUrl = uploadedUrl
          uploadedImageCache.set(image, uploadedUrl)
          setImageLoading(false)
        }
      }
      const next = {
        ...values,
        starts_at: dateRange.startsAt,
        ends_at: dateRange.endsAt,
        image_url: imgUrl,
      }
      const payload = changedFields(next, opened)
      // The server accepts the two instants only as a pair.
      if ("starts_at" in payload || "ends_at" in payload) {
        payload.starts_at = next.starts_at
        payload.ends_at = next.ends_at
      }
      await telemetryContext.run(() =>
        api.patch(`/events/${id}`, payload, { headers: ifMatch(opened.version) })
      )
      if (!isSameOwner()) return
      // Refresh mounted consumers even when this particular editor was closed.
      if (mountedRef.current) telemetryContext.run(() => onChange?.())
      if (isCurrentEdit()) {
        setEditOpen(false)
        setNewImage(null)
        clearConflict()
        setSnackbar(t("events:card.messages.saveSuccess"))
      }
    } catch (error) {
      if (!isSameOwner() || !mountedRef.current) return
      if (isCurrentEdit() && isEditConflict(error)) conflict.report(opened.version)
      else setSnackbar(t("events:card.messages.saveFailure"))
    } finally {
      // Only clear the active slot if no owner switch already released it.
      if (activeSaveSessionRef.current === session) activeSaveSessionRef.current = null
      if (isSameOwner()) {
        setImageLoading(false)
        setLoading(false)
      }
    }
  }

  const handleEdit = (uploadSignal?: AbortSignal) => save(editData, openedData, uploadSignal)

  const takeLatest = (latest: EventFormDraft) => {
    setEdit({ draft: latest, opened: latest })
    setNewImage(null)
    conflict.accept()
  }

  const saveOverLatest = (latest: EventFormDraft, uploadSignal?: AbortSignal) => {
    const rebased = rebaseOnto<EventFormDraft>(editData, openedData, latest, (draft) =>
      draftAsShown(draft, campusTimezone)
    )
    setEdit({ draft: rebased, opened: latest })
    conflict.clear()
    void save(rebased, latest, uploadSignal)
  }

  const handleDelete = async () => {
    if (!mountedRef.current) return
    const startOwnerVersion = ownerVersionRef.current
    const ownsSession = captureSessionEpoch()
    const isSameOwner = () => ownerVersionRef.current === startOwnerVersion && ownsSession()
    const telemetryContext = captureActiveTelemetryContext()
    setLoading(true)
    try {
      await telemetryContext.run(() => api.delete(`/events/${id}`))
      if (!mountedRef.current || !isSameOwner()) return
      telemetryContext.run(() => onChange?.())
      setSnackbar(t("events:card.messages.deleteSuccess"))
    } catch {
      if (!isSameOwner()) return
      setSnackbar(t("events:card.messages.deleteFailure"))
    } finally {
      if (isSameOwner()) {
        setConfirmDeleteOpen(false)
        setLoading(false)
      }
    }
  }

  return {
    // Objects/Values
    user,
    t,
    menuId,
    timeStatus,
    eventEnded,
    cardImageUrl,

    // State
    snackbar,
    setSnackbar,
    loading,
    menuAnchor,
    setMenuAnchor,
    editOpen,
    setEditOpen: setEditOpenFresh,
    confirmDeleteOpen,
    setConfirmDeleteOpen,
    editData,
    openedData,
    setEditData,
    newImage,
    setNewImage,
    imageLoading,
    previewUrl,
    editConflict: {
      state: conflict.state,
      onShow: () => void conflict.show(),
      onUseLatest: takeLatest,
      onSaveAnyway: saveOverLatest,
    },

    // Registration
    registration,

    // Methods
    handleEdit,
    handleDelete,
  }
}
