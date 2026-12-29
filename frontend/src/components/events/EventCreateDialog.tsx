import { useCallback, useState, useEffect, useRef, type FormEvent } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/Button"
import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { useLeaveGuard } from "@/hooks/useLeaveGuard"
import { EventFormFields, type EventFormField } from "./EventFormFields"
import { normalizeLocalizedValue, validateEventForm } from "./eventFormValidation"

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
}

export type EventCreateSubmitOptions = {
  imageFile: File | null
  createdEventId: string | null
  signal?: AbortSignal
  onUploadPhaseChange?: (uploading: boolean) => void
}

export class EventUploadCancelledError extends Error {
  constructor() {
    super("Event image upload cancelled")
    this.name = "EventUploadCancelledError"
  }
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
}

type EventCreateDialogProps = {
  open: boolean
  onClose: () => void
  onCreated: (data: EventDraft, options?: EventCreateSubmitOptions) => void | Promise<void>
  onDiscardCreatedEvent?: (eventId: string) => void | Promise<void>
  language: "ru" | "en"
}

export function EventCreateDialog({
  open,
  onClose,
  onCreated,
  onDiscardCreatedEvent,
  language,
}: EventCreateDialogProps) {
  const { t } = useTranslation(TRANSLATION_NAMESPACES)
  const campusTimezone = useCampusTimezone()

  const [draft, setDraft] = useState<EventDraft>(INITIAL_DRAFT)
  const [selectedImage, setSelectedImage] = useState<File | null>(null)
  const [imageResetKey, setImageResetKey] = useState(0)
  const [preview, setPreview] = useState<string | null>(null)
  const [createdEventId, setCreatedEventId] = useState<string | null>(null)
  const [imageUploadFailed, setImageUploadFailed] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  const [isUploadingImage, setIsUploadingImage] = useState(false)
  const [creationFailed, setCreationFailed] = useState(false)
  const [discardConfirmationOpen, setDiscardConfirmationOpen] = useState(false)
  const submitGenerationRef = useRef(0)
  const pendingImageCheckRef = useRef<Promise<File | null> | null>(null)
  const submittingRef = useRef(false)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const createButtonRef = useRef<HTMLButtonElement>(null)
  const keepEditingButtonRef = useRef<HTMLButtonElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const restoreFormFocusRef = useRef(false)

  useEffect(() => {
    if (!open) {
      restoreFormFocusRef.current = false
      return
    }
    if (discardConfirmationOpen) {
      keepEditingButtonRef.current?.focus()
      return
    }
    if (restoreFormFocusRef.current) {
      restoreFormFocusRef.current = false
      formRef.current
        ?.querySelector<HTMLElement>(
          "input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])"
        )
        ?.focus()
    }
  }, [open, discardConfirmationOpen])

  const handlePendingImageCheck = useCallback((pending: Promise<File | null> | null) => {
    pendingImageCheckRef.current = pending
  }, [])

  const cancelUpload = useCallback(() => {
    uploadAbortRef.current?.abort()
    uploadAbortRef.current = null
  }, [])

  const hasUnsavedChanges =
    Object.values(draft).some(Boolean) ||
    Boolean(selectedImage) ||
    Boolean(createdEventId) ||
    imageUploadFailed

  const { proceed: proceedLeave, cancel: cancelLeave } = useLeaveGuard({
    active: open && hasUnsavedChanges,
    // While saving, a leave is dropped without a word: the form stays for the answer.
    onBlock: () => {
      if (isCreating) cancelLeave()
      else setDiscardConfirmationOpen(true)
    },
  })

  useEffect(() => {
    if (creationFailed || imageUploadFailed) createButtonRef.current?.focus()
  }, [creationFailed, imageUploadFailed])

  const draftKey = (field: EventFormField): keyof EventDraft => {
    if (field === "starts_at" || field === "ends_at" || field === "speaker") return field
    return language === "en" ? `${field}_en` : field
  }

  const updateField = (field: EventFormField, value: string) => {
    const key = draftKey(field)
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
        pendingImageCheckRef.current = null
        submittingRef.current = false
        cancelUpload()
        setIsUploadingImage(false)
        setIsCreating(false)
        setDiscardConfirmationOpen(false)
      }),
    [open, cancelUpload]
  )

  const handleClose = () => {
    invalidateUploadGeneration(submitGenerationRef)
    pendingImageCheckRef.current = null
    submittingRef.current = false
    restoreFormFocusRef.current = false
    cancelUpload()
    setDraft(INITIAL_DRAFT)
    setSelectedImage(null)
    setImageResetKey((current) => current + 1)
    setCreatedEventId(null)
    setImageUploadFailed(false)
    setCreationFailed(false)
    setIsUploadingImage(false)
    setIsCreating(false)
    onClose()
  }

  const requestClose = () => {
    if (isCreating) return
    if (hasUnsavedChanges) {
      setDiscardConfirmationOpen(true)
      return
    }
    handleClose()
  }

  const keepEditing = () => {
    restoreFormFocusRef.current = true
    cancelLeave()
    setDiscardConfirmationOpen(false)
  }

  const discardAndClose = () => {
    const pendingEventId = createdEventId
    setDiscardConfirmationOpen(false)
    cancelUpload()
    handleClose()
    proceedLeave()
    if (pendingEventId) void onDiscardCreatedEvent?.(pendingEventId)
  }

  const formInput = {
    title: normalizeLocalizedValue(draft.title, draft.title_en),
    location: normalizeLocalizedValue(draft.location, draft.location_en),
    starts_at: draft.starts_at,
    ends_at: draft.ends_at,
  }
  const validation = validateEventForm(formInput, { timeZone: campusTimezone })
  // Once the event exists only its image can still be attached; its fields are final.
  const fieldsDisabled = isCreating || Boolean(createdEventId)

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!validation.valid || isCreating || submittingRef.current) return
    // Resolve the instants again at submit time: the campus timezone is server data.
    const { startsAt, endsAt } = validateEventForm(formInput, { timeZone: campusTimezone })
    if (!startsAt || !endsAt) return
    submittingRef.current = true
    const submitGeneration = ++submitGenerationRef.current
    setIsCreating(true)
    setCreationFailed(false)
    setImageUploadFailed(false)
    const payload: EventDraft = {
      ...draft,
      title: formInput.title,
      description: normalizeLocalizedValue(draft.description, draft.description_en),
      event_type: normalizeLocalizedValue(draft.event_type, draft.event_type_en),
      location: formInput.location,
      starts_at: startsAt,
      ends_at: endsAt,
    }
    let controller: AbortController | null = null
    try {
      let imageFile = selectedImage
      const pendingImageCheck = pendingImageCheckRef.current
      if (pendingImageCheck) {
        const checkedFile = await pendingImageCheck
        if (submitGeneration !== submitGenerationRef.current) return
        if (!checkedFile) {
          setIsCreating(false)
          return
        }
        imageFile = checkedFile
      }
      if (imageFile) {
        controller = new AbortController()
        uploadAbortRef.current = controller
        await onCreated(payload, {
          imageFile,
          createdEventId,
          signal: controller.signal,
          onUploadPhaseChange: (uploading) => {
            if (submitGeneration === submitGenerationRef.current) setIsUploadingImage(uploading)
          },
        })
      } else if (createdEventId) {
        await onCreated(payload, { imageFile: null, createdEventId })
      } else {
        await onCreated(payload)
      }
      if (submitGeneration !== submitGenerationRef.current) return
      if (controller && uploadAbortRef.current === controller) {
        uploadAbortRef.current = null
      }
      handleClose()
    } catch (error) {
      if (submitGeneration !== submitGenerationRef.current) return
      if (error instanceof EventUploadCancelledError) {
        setIsUploadingImage(false)
      } else if (error instanceof EventImageAttachError) {
        setCreatedEventId(error.eventId)
        setImageUploadFailed(true)
      } else {
        setCreationFailed(true)
      }
      setIsCreating(false)
    } finally {
      if (controller && uploadAbortRef.current === controller) {
        uploadAbortRef.current = null
      }
      if (submitGeneration === submitGenerationRef.current) {
        submittingRef.current = false
      }
    }
  }

  return (
    <Dialog
      open={open}
      onClose={discardConfirmationOpen ? keepEditing : requestClose}
      keepTrapOnEscape
      maxWidth="lg"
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
            <Button
              ref={keepEditingButtonRef}
              variant="ghost"
              aria-describedby="event-discard-confirmation-description"
              onClick={keepEditing}
              className="w-full sm:w-auto"
            >
              {t("common:buttons.keepEditing")}
            </Button>
            <Button variant="solid" onClick={discardAndClose} className="w-full sm:w-auto">
              {t("common:buttons.discardChanges")}
            </Button>
          </DialogActions>
        </>
      ) : null}
      <form
        ref={formRef}
        hidden={discardConfirmationOpen}
        noValidate
        onSubmit={(event) => void handleSubmit(event)}
      >
        <DialogTitle id={discardConfirmationOpen ? undefined : "event-create-dialog-title"}>
          {t("events:dialogs.create.title")}
        </DialogTitle>
        <DialogContent className="pt-4">
          <EventFormFields
            language={language}
            imageResetKey={imageResetKey}
            values={{
              title: draft[draftKey("title")],
              event_type: draft[draftKey("event_type")],
              description: draft[draftKey("description")],
              starts_at: draft.starts_at,
              ends_at: draft.ends_at,
              location: draft[draftKey("location")],
              speaker: draft.speaker,
            }}
            onFieldChange={updateField}
            errors={validation.errors}
            disabled={fieldsDisabled}
            descriptionId="event-create-dialog-description"
            description={t("events:dialogs.create.description")}
            image={{
              previewUrl: preview,
              uploading: isUploadingImage,
              failed: imageUploadFailed,
              disabled: isCreating,
              onSelect: handleImageSelect,
              onPendingCheck: handlePendingImageCheck,
              onClear: selectedImage ? handleClearImage : undefined,
            }}
            notice={
              <>
                {creationFailed && (
                  <p role="alert" className="text-sm text-error-text">
                    {t("common:errors.generic")}
                  </p>
                )}
              </>
            }
          />
        </DialogContent>
        <DialogActions className="flex-col-reverse gap-3 sm:flex-row p-6">
          {isCreating && (
            <p role="status" className="text-sm text-text-secondary sm:mr-auto">
              {t("common:statuses.saving")}
            </p>
          )}
          <Button
            type="button"
            variant="ghost"
            onClick={requestClose}
            disabled={isCreating}
            className="w-full sm:w-auto"
          >
            {t("common:buttons.cancel")}
          </Button>
          {isUploadingImage && (
            <Button
              type="button"
              variant="outline"
              onClick={cancelUpload}
              className="w-full sm:w-auto"
            >
              {t("common:buttons.cancelUpload")}
            </Button>
          )}
          {/* A busy submit stays focusable (aria-disabled), so focus is not lost mid-save. */}
          <Button
            ref={createButtonRef}
            type="submit"
            variant="solid"
            disabled={!validation.valid}
            loading={isCreating}
            className="w-full sm:w-auto min-w-(--min-w-btn)"
          >
            {t("common:buttons.create")}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}
