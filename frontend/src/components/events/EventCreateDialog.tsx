import { useState, useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { ImagePlus } from "lucide-react"

import SmartImage from "@/components/media/SmartImage"
import { Button } from "@/components/ui/Button"
import { TextField } from "@/components/ui/TextField"
import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
import { uploadEventImage } from "@/api/events"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { eventDateErrorTranslationKey, resolveCampusEventDateRange } from "@/utils/eventDateTime"

type EventDraft = {
  title: string
  title_en: string
  description: string
  description_en: string
  event_type: string
  event_type_en: string
  location: string
  location_en: string
  starts_at: string
  ends_at: string
  speaker: string
  image_url: string
  about: string
  about_en: string
}

const EMPTY_DRAFT_VALUE = ""
const TRANSLATION_NAMESPACES = ["events", "common"] as const

/** Resolve a localized required value without accepting whitespace-only input. */
export function normalizeLocalizedValue(primary: string, fallback: string): string {
  const normalizedPrimary = primary.trim()
  return normalizedPrimary || fallback.trim()
}

/** Date validation is only applicable once both endpoints have been supplied. */
export function hasInvalidEventDates(startsAt: string, endsAt: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(startsAt)) return false
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(endsAt)) return false
  return endsAt <= startsAt
}

export type EventSubmitState = {
  normalizedTitle: string
  startsAt: string
  endsAt: string
  normalizedLocation: string
  imageUploading: boolean
  imageUploadFailed: boolean
  dateError: boolean
}

export function canSubmitEventDraft(state: EventSubmitState): boolean {
  return (
    Boolean(state.normalizedTitle) &&
    Boolean(state.startsAt) &&
    Boolean(state.endsAt) &&
    Boolean(state.normalizedLocation) &&
    !state.imageUploading &&
    !state.imageUploadFailed &&
    !state.dateError
  )
}

/** File inputs can emit null/empty FileLists; never manufacture a file. */
export function firstSelectedFile(files: FileList | null | undefined): File | undefined {
  return files?.[0]
}

export function invalidateUploadGeneration(ref: { current: number }): void {
  ref.current += 1
}

/** Keep the unmount cancellation callback directly testable and side-effect free. */
export function createUploadGenerationCleanup(
  ref: { current: number },
  onCleanup?: () => void
): () => void {
  return () => {
    invalidateUploadGeneration(ref)
    onCleanup?.()
  }
}

const INITIAL_DRAFT: EventDraft = {
  title: EMPTY_DRAFT_VALUE,
  title_en: EMPTY_DRAFT_VALUE,
  description: EMPTY_DRAFT_VALUE,
  description_en: EMPTY_DRAFT_VALUE,
  event_type: EMPTY_DRAFT_VALUE,
  event_type_en: EMPTY_DRAFT_VALUE,
  location: EMPTY_DRAFT_VALUE,
  location_en: EMPTY_DRAFT_VALUE,
  starts_at: EMPTY_DRAFT_VALUE,
  ends_at: EMPTY_DRAFT_VALUE,
  speaker: EMPTY_DRAFT_VALUE,
  image_url: EMPTY_DRAFT_VALUE,
  about: EMPTY_DRAFT_VALUE,
  about_en: EMPTY_DRAFT_VALUE,
}

type EventCreateDialogProps = {
  open: boolean
  onClose: () => void
  onCreated: (data: EventDraft) => void | Promise<void>
  language: "ru" | "en"
}

export function EventCreateDialog({ open, onClose, onCreated, language }: EventCreateDialogProps) {
  const { t } = useTranslation(TRANSLATION_NAMESPACES)
  const campusTimezone = useCampusTimezone()

  const [draft, setDraft] = useState<EventDraft>(INITIAL_DRAFT)
  const [imageUploading, setImageUploading] = useState(false)
  const [imageUploadFailed, setImageUploadFailed] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  const [creationFailed, setCreationFailed] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const [discardConfirmationOpen, setDiscardConfirmationOpen] = useState(false)
  const [dialogTrapVersion, setDialogTrapVersion] = useState(0)
  const uploadGenerationRef = useRef(0)
  const imageUploadingRef = useRef(false)
  const hasUploadedImageRef = useRef(false)
  const createButtonRef = useRef<HTMLButtonElement>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (creationFailed) createButtonRef.current?.focus()
  }, [creationFailed])

  const getLocalizedValue = (
    field: "title" | "description" | "event_type" | "location" | "about"
  ) => {
    const key = (language === "en" ? `${field}_en` : field) as keyof EventDraft
    return draft[key]
  }

  const updateLocalizedValue = (
    field: "title" | "description" | "event_type" | "location" | "about",
    value: string
  ) => {
    const key = (language === "en" ? `${field}_en` : field) as keyof EventDraft
    setDraft((previous) => ({ ...previous, [key]: value }))
  }

  const handleImageUpload = async (file: File) => {
    const uploadGeneration = ++uploadGenerationRef.current
    imageUploadingRef.current = true
    setImageUploading(true)
    try {
      const localUrl = URL.createObjectURL(file)
      setPreview(localUrl)
      const imageUrl = await uploadEventImage(file)
      if (uploadGeneration !== uploadGenerationRef.current) return
      const normalizedImageUrl = imageUrl.trim()
      if (!normalizedImageUrl) throw new Error("Image upload returned an empty URL")

      setDraft((previous) => ({ ...previous, image_url: normalizedImageUrl }))
      hasUploadedImageRef.current = true
      setImageUploadFailed(false)
      // The server URL is canonical after upload; releasing the temporary Blob
      // also keeps the rendered preview aligned with the value that is submitted.
      setPreview(null)
    } catch {
      if (uploadGeneration === uploadGenerationRef.current) {
        setPreview(null)
        if (!hasUploadedImageRef.current) setImageUploadFailed(true)
      }
    } finally {
      if (uploadGeneration === uploadGenerationRef.current) {
        imageUploadingRef.current = false
        setImageUploading(false)
      }
    }
  }

  // Cleanup preview Blob URL on unmount or preview update
  useEffect(() => {
    return () => {
      if (preview) URL.revokeObjectURL(preview)
    }
  }, [preview])

  // Cancel an in-flight upload when the dialog visibility changes or the owner
  // unmounts. This also covers parents that close the dialog without invoking
  // the local close button, preventing stale results from updating hidden UI.
  useEffect(
    () =>
      createUploadGenerationCleanup(uploadGenerationRef, () => {
        if (imageUploadingRef.current && !hasUploadedImageRef.current) {
          setImageUploadFailed(true)
        }
        imageUploadingRef.current = false
        setImageUploading(false)
        setPreview(null)
      }),
    [open]
  )

  const handleClose = () => {
    invalidateUploadGeneration(uploadGenerationRef)
    imageUploadingRef.current = false
    hasUploadedImageRef.current = false
    setDraft(INITIAL_DRAFT)
    setImageUploading(false)
    setPreview(null)
    setImageUploadFailed(false)
    setCreationFailed(false)
    onClose()
  }

  const requestClose = () => {
    if (isCreating) {
      // Escape deactivates the focus trap. Remounting the visible dialog restores
      // keyboard containment without changing the draft or pending request.
      setDialogTrapVersion((current) => current + 1)
      return
    }
    if (Object.values(draft).some(Boolean) || preview || imageUploading || imageUploadFailed) {
      setDiscardConfirmationOpen(true)
      return
    }
    handleClose()
  }

  const keepEditing = () => setDiscardConfirmationOpen(false)

  const discardAndClose = () => {
    setDiscardConfirmationOpen(false)
    handleClose()
  }

  const handleSubmit = async () => {
    const dateRange = resolveCampusEventDateRange(draft.starts_at, draft.ends_at, campusTimezone)
    if (!dateRange.valid || !dateRange.startsAt || !dateRange.endsAt) return
    setIsCreating(true)
    setCreationFailed(false)
    try {
      await onCreated({ ...draft, starts_at: dateRange.startsAt, ends_at: dateRange.endsAt })
      setIsCreating(false)
      handleClose()
    } catch {
      setCreationFailed(true)
      setIsCreating(false)
    }
  }

  const normalizedTitle = normalizeLocalizedValue(draft.title, draft.title_en)
  const normalizedLocation = normalizeLocalizedValue(draft.location, draft.location_en)
  const dateRange = resolveCampusEventDateRange(draft.starts_at, draft.ends_at, campusTimezone)
  const dateError = !dateRange.valid
  const startDateErrorText =
    dateRange.startError && dateRange.startError !== "required"
      ? t(eventDateErrorTranslationKey(dateRange.startError, "start"))
      : undefined
  const endDateErrorText =
    dateRange.endError && dateRange.endError !== "required"
      ? t(eventDateErrorTranslationKey(dateRange.endError, "end"))
      : undefined

  const canSubmit = canSubmitEventDraft({
    normalizedTitle,
    startsAt: draft.starts_at,
    endsAt: draft.ends_at,
    normalizedLocation,
    imageUploading,
    imageUploadFailed: imageUploadFailed && !draft.image_url,
    dateError,
  })

  return (
    <Dialog
      key={`${discardConfirmationOpen ? "discard-confirmation" : "event-create"}-${dialogTrapVersion}`}
      open={open}
      onClose={discardConfirmationOpen ? keepEditing : requestClose}
      maxWidth="lg"
      fullWidth
      ariaLabelledBy="event-create-dialog-title"
      ariaDescribedBy={
        discardConfirmationOpen
          ? "event-discard-confirmation-description"
          : "event-create-dialog-description"
      }
    >
      {discardConfirmationOpen ? (
        <>
          <DialogTitle id="event-create-dialog-title">
            {t("common:dialogs.unsavedChanges.title")}
          </DialogTitle>
          <DialogContent id="event-discard-confirmation-description">
            {t("common:dialogs.unsavedChanges.description")}
          </DialogContent>
          <DialogActions className="flex-col-reverse gap-3 sm:flex-row p-6">
            <Button variant="ghost" onClick={keepEditing} className="w-full sm:w-auto">
              {t("common:buttons.keepEditing")}
            </Button>
            <Button variant="solid" onClick={discardAndClose} className="w-full sm:w-auto">
              {t("common:buttons.discardChanges")}
            </Button>
          </DialogActions>
        </>
      ) : (
        <>
          <DialogTitle id="event-create-dialog-title">
            {t("events:dialogs.create.title")}
          </DialogTitle>
          <DialogContent className="space-y-6 pt-4">
            <p id="event-create-dialog-description" className="sr-only">
              {t("events:dialogs.create.description")}
            </p>
            {creationFailed && (
              <p role="alert" className="text-error-text">
                {t("common:errors.generic")}
              </p>
            )}
            {isCreating && (
              <p role="status" className="sr-only">
                {t("common:statuses.saving")}
              </p>
            )}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {/* Left column — localized fields */}
              <div className="space-y-4">
                <TextField
                  label={language === "en" ? t("events:form.title_en") : t("events:form.title")}
                  value={getLocalizedValue("title")}
                  onChange={(event) => updateLocalizedValue("title", event.target.value)}
                  disabled={isCreating}
                  fullWidth
                />
                <TextField
                  label={
                    language === "en"
                      ? t("events:form.description_en")
                      : t("events:form.description")
                  }
                  value={getLocalizedValue("description")}
                  onChange={(event) => updateLocalizedValue("description", event.target.value)}
                  disabled={isCreating}
                  multiline
                  rows={3}
                  fullWidth
                />
                <TextField
                  label={language === "en" ? t("events:form.type_en") : t("events:form.type")}
                  value={getLocalizedValue("event_type")}
                  onChange={(event) => updateLocalizedValue("event_type", event.target.value)}
                  disabled={isCreating}
                  fullWidth
                />
                <TextField
                  label={
                    language === "en" ? t("events:form.location_en") : t("events:form.location")
                  }
                  value={getLocalizedValue("location")}
                  onChange={(event) => updateLocalizedValue("location", event.target.value)}
                  disabled={isCreating}
                  fullWidth
                />
              </div>

              {/* Right column — speaker, image, dates */}
              <div className="space-y-4">
                <TextField
                  label={t("events:form.speaker")}
                  value={draft.speaker}
                  onChange={(event) => setDraft({ ...draft, speaker: event.target.value })}
                  disabled={isCreating}
                  fullWidth
                />
                <div className="space-y-3">
                  {/* Styled like the TextField labels around it; the button names itself. */}
                  <span className="mb-0.5 block px-1 text-sm font-medium text-text-primary">
                    {t("events:form.image")}
                  </span>
                  <Button
                    type="button"
                    onClick={() => imageInputRef.current?.click()}
                    variant="outline"
                    disabled={imageUploading || isCreating}
                    leadingIcon={imageUploading ? undefined : <ImagePlus size={16} aria-hidden />}
                    className="w-full justify-start gap-2"
                  >
                    {imageUploading
                      ? t("common:statuses.uploading")
                      : draft.image_url
                        ? t("events:form.imageSelected")
                        : t("events:form.uploadImage")}
                  </Button>
                  <input
                    type="file"
                    ref={imageInputRef}
                    hidden
                    accept="image/*"
                    disabled={imageUploading || isCreating}
                    onChange={(event) => {
                      const file = firstSelectedFile(event.currentTarget.files)
                      if (file) void handleImageUpload(file)
                    }}
                  />
                  {imageUploadFailed && (
                    <p role="alert" className="mt-2 text-xs text-error-text">
                      {t("events:detail.upload.errors.failed")}
                    </p>
                  )}
                  {(preview || draft.image_url) && (
                    <div className="mt-3 overflow-hidden rounded-lg border border-border-subtle">
                      <SmartImage
                        srcRaw={preview || draft.image_url}
                        alt={t("events:alt.preview")}
                        className="aspect-video w-full object-cover"
                      />
                    </div>
                  )}
                </div>
                {/* Stacked: a side-by-side pair clips the date-time value in this column. */}
                <div className="grid grid-cols-1 gap-4">
                  <TextField
                    label={t("events:form.start")}
                    type="datetime-local"
                    value={draft.starts_at}
                    onChange={(event) => setDraft({ ...draft, starts_at: event.target.value })}
                    disabled={isCreating}
                    error={Boolean(startDateErrorText)}
                    helperText={startDateErrorText}
                    fullWidth
                  />
                  <TextField
                    label={t("events:form.end")}
                    type="datetime-local"
                    value={draft.ends_at}
                    onChange={(event) => setDraft({ ...draft, ends_at: event.target.value })}
                    disabled={isCreating}
                    error={Boolean(endDateErrorText)}
                    helperText={endDateErrorText}
                    fullWidth
                  />
                </div>
              </div>
            </div>
          </DialogContent>
          <DialogActions className="flex-col-reverse gap-3 sm:flex-row p-6">
            <Button
              variant="ghost"
              onClick={requestClose}
              disabled={isCreating}
              className="w-full sm:w-auto"
            >
              {t("common:buttons.cancel")}
            </Button>
            <Button
              ref={createButtonRef}
              variant="solid"
              onClick={handleSubmit}
              disabled={!canSubmit || isCreating}
              loading={isCreating}
              className="w-full sm:w-auto min-w-(--min-w-btn)"
            >
              {t("common:buttons.create")}
            </Button>
          </DialogActions>
        </>
      )}
    </Dialog>
  )
}
