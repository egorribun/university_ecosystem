import { useState, useMemo, useEffect, useCallback, useRef } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate } from "@tanstack/react-router"
import { formatRelativeTime } from "@/utils/date"

import api from "@/api/client"
import { useAuth } from "@/contexts/AuthContext"
import { useEventRegistration, type EventQrStorageMode } from "@/hooks/useEventRegistration"
import type { Event, EventEditDraft } from "@/types/Event"
import { captureActiveTelemetryContext } from "@/utils/telemetryContext"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { eventDateErrorTranslationKey, resolveCampusEventDateRange } from "@/utils/eventDateTime"
import { useMinuteClock } from "@/hooks/useMinuteClock"
import { changedFields } from "@/utils/changedFields"

// dayjs extensions removed

const parseDate = (d?: string | null) => {
  if (!d) return new Date(NaN)
  return new Date(d.includes("T") ? d : d.replace(" ", "T"))
}

const awaitUpload = <T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onValue: (value: T) => void
): Promise<void> =>
  new Promise<void>((resolve, reject) => {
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

interface UseEventCardLogicProps extends Partial<Event> {
  id: string
  // Optional callbacks or initial states if needed
  onChange?: () => void
  qrStorage?: EventQrStorageMode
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
  my_qr_token,
  speaker = "",
  image_url = "",
  onChange,
  qrStorage,
}: UseEventCardLogicProps) {
  const { user } = useAuth()
  const campusTimezone = useCampusTimezone()
  const navigate = useNavigate()
  const { t, i18n } = useTranslation(["events", "common"])

  // -- UI State --
  const [snackbar, setSnackbar] = useState<string>("")
  const [loading, setLoading] = useState(false)
  const [menuAnchor, setMenuAnchor] = useState<null | HTMLElement>(null)
  const [editOpen, setEditOpen] = useState(false)
  const editSessionRef = useRef(0)
  const mountedRef = useRef(false)
  const activeSaveSessionRef = useRef<number | null>(null)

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
  const [cardImageReady, setCardImageReady] = useState(() => !image_url)

  // -- Edit Form State --
  // The form stays null until the user edits it, so it always reflects the card's
  // current props. Opening the dialog clears it (see setEditOpenFresh). `opened`
  // keeps what the first edit started from: a save sends only what differs.
  const [edit, setEdit] = useState<{ draft: EventEditDraft; opened: EventEditDraft } | null>(null)
  const propsDraft = useMemo<EventEditDraft>(
    () => ({
      title: title || "",
      title_en: title_en || "",
      description: description || "",
      description_en: description_en || "",
      event_type: event_type || "",
      event_type_en: event_type_en || "",
      location: location || "",
      location_en: location_en || "",
      starts_at: starts_at || "",
      ends_at: ends_at || "",
      speaker: speaker || "",
      image_url: image_url || "",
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
    ]
  )
  const editData = edit?.draft ?? propsDraft
  const openedData = edit?.opened ?? propsDraft
  const setEditData = useCallback(
    (next: EventEditDraft) =>
      setEdit((current) => ({ draft: next, opened: current?.opened ?? propsDraft })),
    [propsDraft]
  )
  const setEditOpenFresh = useCallback((open: boolean) => {
    editSessionRef.current += 1
    // Closing a draft does not cancel its already-dispatched server writes.
    // Keep busy until the entire earlier upload/PATCH chain settles.
    if (open) setEdit(null)
    else setNewImage(null) // Discard cancelled uploads and release their preview through the effect.
    setEditOpen(open)
  }, [])

  const menuId = useMemo(() => `event-card-menu-${id}`, [id])

  // -- Event Registration Hook --
  const registration = useEventRegistration({
    eventId: id,
    user,
    initialRegistered: is_registered ?? undefined,
    initialParticipantCount: participant_count,
    initialQrToken: my_qr_token ?? undefined,
    qrStorage,
    onNotify: setSnackbar,
  })

  // -- Computed Properties --
  // Live/soon/ended depend on the current time, so the memos re-run on a minute tick.
  const clock = useMinuteClock()

  const activeLocale = i18n?.language || "en-US"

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
    return !isNaN(end.getTime()) && end < new Date(clock)
  }, [ends_at, clock])

  const cardImageUrl = useMemo(() => previewUrl || image_url || undefined, [image_url, previewUrl])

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
  const handleEdit = async (uploadSignal?: AbortSignal) => {
    const session = editSessionRef.current
    if (!mountedRef.current || activeSaveSessionRef.current !== null) return
    const isCurrentEdit = () => mountedRef.current && editSessionRef.current === session
    const dateRange = resolveCampusEventDateRange(
      editData.starts_at ?? "",
      editData.ends_at ?? "",
      campusTimezone,
      { startsAt: openedData.starts_at, endsAt: openedData.ends_at }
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
      let imgUrl = editData.image_url
      const image = newImage
      if (image) {
        setImageLoading(true)
        const data = new FormData()
        data.append("file", image)
        data.append("event_id", id)
        const uploadPromise = telemetryContext.run(() =>
          uploadSignal
            ? api.post<{ url: string }>(`/events/upload_image`, data, { signal: uploadSignal })
            : api.post<{ url: string }>(`/events/upload_image`, data)
        )
        if (uploadSignal) {
          await awaitUpload(uploadPromise, uploadSignal, (uploadRes) => {
            imgUrl = uploadRes.data.url
          })
          if (uploadSignal.aborted) return
        } else {
          const uploadRes = await uploadPromise
          imgUrl = uploadRes.data.url
        }
        setImageLoading(false)
      }
      const next = {
        ...editData,
        starts_at: dateRange.startsAt,
        ends_at: dateRange.endsAt,
        image_url: imgUrl,
      }
      const payload = changedFields(next, openedData)
      // The server accepts the two instants only as a pair.
      if ("starts_at" in payload || "ends_at" in payload) {
        payload.starts_at = next.starts_at
        payload.ends_at = next.ends_at
      }
      await telemetryContext.run(() => api.patch(`/events/${id}`, payload))
      // Refresh mounted consumers even when this particular editor was closed.
      if (mountedRef.current) telemetryContext.run(() => onChange?.())
      if (isCurrentEdit()) {
        setEditOpen(false)
        setNewImage(null)
        setSnackbar(t("events:card.messages.saveSuccess"))
      }
    } catch {
      if (isCurrentEdit()) setSnackbar(t("events:card.messages.saveFailure"))
    } finally {
      // Only this save could claim the slot: every other save returns while it is held.
      activeSaveSessionRef.current = null
      setImageLoading(false)
      setLoading(false)
    }
  }

  const handleDelete = async () => {
    if (!mountedRef.current) return
    const telemetryContext = captureActiveTelemetryContext()
    setLoading(true)
    try {
      await telemetryContext.run(() => api.delete(`/events/${id}`))
      if (!mountedRef.current) return
      setConfirmDeleteOpen(false)
      telemetryContext.run(() => onChange?.())
      setSnackbar(t("events:card.messages.deleteSuccess"))
    } catch {
      setSnackbar(t("events:card.messages.deleteFailure"))
    } finally {
      setLoading(false)
    }
  }

  const navigateToDetails = useCallback(
    () => navigate({ to: "/events/$id", params: { id: String(id) } }),
    [id, navigate]
  )

  const handleCardClick = (e: React.MouseEvent) => {
    if (editOpen) return
    const target = e.target as HTMLElement
    // Prevent navigation if clicking interactive elements
    if (target.closest("button") || target.closest("a") || target.closest('[role="menu"]')) return
    navigateToDetails()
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
    cardImageReady,
    setCardImageReady,
    previewUrl,

    // Registration
    registration,

    // Methods
    handleEdit,
    handleDelete,
    navigate: navigateToDetails,
    onCardClick: handleCardClick,
  }
}
