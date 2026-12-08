import { useState, useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { ImagePlus } from "lucide-react"

import SmartImage from "@/components/media/SmartImage"
import { Button } from "@/components/ui/Button"
import { TextField } from "@/components/ui/TextField"
import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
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
  about: string
  about_en: string
}

export type EventCreateSubmitOptions = {
  imageFile: File | null
  createdEventId: string | null
}

export class EventImageAttachError extends Error {
  readonly eventId: string

  constructor(eventId: string, cause?: unknown) {
    super("Event image upload failed", { cause })
    this.name = "EventImageAttachError"
    this.eventId = eventId
  }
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
  dateError: boolean
}

export function canSubmitEventDraft(state: EventSubmitState): boolean {
  return (
    Boolean(state.normalizedTitle) &&
    Boolean(state.startsAt) &&
    Boolean(state.endsAt) &&
    Boolean(state.normalizedLocation) &&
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
  about: EMPTY_DRAFT_VALUE,
  about_en: EMPTY_DRAFT_VALUE,
}

type EventCreateDialogProps = {
  open: boolean
  onClose: () => void
  onCreated: (data: EventDraft, options?: EventCreateSubmitOptions) => void | Promise<void>
  language: "ru" | "en"
}

export function EventCreateDialog({ open, onClose, onCreated, language }: EventCreateDialogProps) {
  const { t } = useTranslation(TRANSLATION_NAMESPACES)
  const campusTimezone = useCampusTimezone()

  const [draft, setDraft] = useState<EventDraft>(INITIAL_DRAFT)
  const [selectedImage, setSelectedImage] = useState<File | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [createdEventId, setCreatedEventId] = useState<string | null>(null)
  const [imageUploadFailed, setImageUploadFailed] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  const [creationFailed, setCreationFailed] = useState(false)
  const [discardConfirmationOpen, setDiscardConfirmationOpen] = useState(false)
  const [dialogTrapVersion, setDialogTrapVersion] = useState(0)
  const submitGenerationRef = useRef(0)
  const createButtonRef = useRef<HTMLButtonElement>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (creationFailed || imageUploadFailed) createButtonRef.current?.focus()
  }, [creationFailed, imageUploadFailed])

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

  const handleImageSelect = (file: File) => {
    setSelectedImage(file)
    setImageUploadFailed(false)
  }

  const handleClearImage = () => {
    setSelectedImage(null)
    setImageUploadFailed(false)
  }

  // Create and revoke local preview Blob URL strictly in effect lifecycle
  useEffect(() => {
    if (!selectedImage) {
      setPreview(null)
      return
    }
    const localUrl = URL.createObjectURL(selectedImage)
    setPreview(localUrl)
    return () => URL.revokeObjectURL(localUrl)
  }, [selectedImage])

  // Cancel stale submit settlements when the parent hides or unmounts the dialog.
  useEffect(
    () =>
      createUploadGenerationCleanup(submitGenerationRef, () => {
        setIsCreating(false)
      }),
    [open]
  )

  const handleClose = () => {
    invalidateUploadGeneration(submitGenerationRef)
    setDraft(INITIAL_DRAFT)
    setSelectedImage(null)
    setPreview(null)
    setCreatedEventId(null)
    setImageUploadFailed(false)
    setCreationFailed(false)
    setIsCreating(false)
    onClose()
  }

  const requestClose = () => {
    if (isCreating) {
      // Escape deactivates the focus trap. Remounting the visible dialog restores
      // keyboard containment without changing the draft or pending request.
      setDialogTrapVersion((current) => current + 1)
      return
    }
    if (
      Object.values(draft).some(Boolean) ||
      selectedImage ||
      createdEventId ||
      imageUploadFailed
    ) {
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
    const submitGeneration = ++submitGenerationRef.current
    setIsCreating(true)
    setCreationFailed(false)
    setImageUploadFailed(false)
    const payload: EventDraft = {
      ...draft,
      title: normalizeLocalizedValue(draft.title, draft.title_en),
      description: normalizeLocalizedValue(draft.description, draft.description_en),
      event_type: normalizeLocalizedValue(draft.event_type, draft.event_type_en),
      location: normalizeLocalizedValue(draft.location, draft.location_en),
      about: normalizeLocalizedValue(draft.about, draft.about_en),
      starts_at: dateRange.startsAt,
      ends_at: dateRange.endsAt,
    }
    try {
      if (selectedImage || createdEventId) {
        await onCreated(payload, { imageFile: selectedImage, createdEventId })
      } else {
        await onCreated(payload)
      }
      if (submitGeneration !== submitGenerationRef.current) return
      setIsCreating(false)
      handleClose()
    } catch (error) {
      if (submitGeneration !== submitGenerationRef.current) return
      if (error instanceof EventImageAttachError) {
        setCreatedEventId(error.eventId)
        setImageUploadFailed(true)
      } else {
        setCreationFailed(true)
      }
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
  const fieldsDisabled = isCreating || Boolean(createdEventId)

  const canSubmit = canSubmitEventDraft({
    normalizedTitle,
    startsAt: draft.starts_at,
    endsAt: draft.ends_at,
    normalizedLocation,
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
                  disabled={fieldsDisabled}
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
                  disabled={fieldsDisabled}
                  multiline
                  rows={3}
                  fullWidth
                />
                <TextField
                  label={language === "en" ? t("events:form.type_en") : t("events:form.type")}
                  value={getLocalizedValue("event_type")}
                  onChange={(event) => updateLocalizedValue("event_type", event.target.value)}
                  disabled={fieldsDisabled}
                  fullWidth
                />
                <TextField
                  label={
                    language === "en" ? t("events:form.location_en") : t("events:form.location")
                  }
                  value={getLocalizedValue("location")}
                  onChange={(event) => updateLocalizedValue("location", event.target.value)}
                  disabled={fieldsDisabled}
                  fullWidth
                />
              </div>

              {/* Right column — speaker, image, dates */}
              <div className="space-y-4">
                <TextField
                  label={t("events:form.speaker")}
                  value={draft.speaker}
                  onChange={(event) => setDraft({ ...draft, speaker: event.target.value })}
                  disabled={fieldsDisabled}
                  fullWidth
                />
                <div className="space-y-3">
                  {/* Styled like the TextField labels around it; the button names itself. */}
                  <span className="mb-0.5 block px-1 text-sm font-medium text-text-primary">
                    {t("events:form.image")}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      onClick={() => imageInputRef.current?.click()}
                      variant="outline"
                      disabled={isCreating}
                      leadingIcon={<ImagePlus size={16} aria-hidden />}
                      className="flex-1 justify-start gap-2"
                    >
                      {selectedImage
                        ? t("events:form.imageSelected")
                        : t("events:form.uploadImage")}
                    </Button>
                    {selectedImage && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleClearImage}
                        disabled={isCreating}
                      >
                        {t("common:buttons.clear")}
                      </Button>
                    )}
                  </div>
                  <input
                    type="file"
                    ref={imageInputRef}
                    hidden
                    accept="image/*"
                    value=""
                    disabled={isCreating}
                    onChange={(event) => {
                      const file = firstSelectedFile(event.currentTarget.files)
                      if (file) handleImageSelect(file)
                    }}
                  />
                  {imageUploadFailed && (
                    <p role="alert" className="mt-2 text-xs text-error-text">
                      {t("events:detail.upload.errors.failed")}
                    </p>
                  )}
                  {preview && (
                    <div className="mt-3 overflow-hidden rounded-lg border border-border-subtle">
                      <SmartImage
                        srcRaw={preview}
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
                    disabled={fieldsDisabled}
                    error={Boolean(startDateErrorText)}
                    helperText={startDateErrorText}
                    fullWidth
                  />
                  <TextField
                    label={t("events:form.end")}
                    type="datetime-local"
                    value={draft.ends_at}
                    onChange={(event) => setDraft({ ...draft, ends_at: event.target.value })}
                    disabled={fieldsDisabled}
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
