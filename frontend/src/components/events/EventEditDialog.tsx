import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/Button"
import { EditConflictNotice, type ConflictField } from "@/components/feedback/EditConflictNotice"
import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"
import { blocksSaving, type EditConflictState } from "@/hooks/useEditConflict"
import { changedFields } from "@/utils/changedFields"
import { formatEventDateInput } from "@/utils/eventDateTime"
import { draftAsShown, type EventFormDraft } from "@/utils/eventDraft"
import { EventFormFields, type EventFormField } from "./EventFormFields"
import {
  normalizeLocalizedValue,
  validateEventForm,
  type EventFormContext,
} from "./eventFormValidation"

import type { EventEditDraft } from "@/types/Event"

/** A refused save and what the person may do about it. */
export type EventEditConflict = {
  state: EditConflictState<EventFormDraft>
  onShow: () => void
  onUseLatest: (latest: EventFormDraft) => void
  onSaveAnyway: (latest: EventFormDraft, signal: AbortSignal) => void
}

type EventEditDialogProps = {
  open: boolean
  onClose: () => void
  draft: EventEditDraft
  /** What the form opened with: closing asks first once something differs. */
  openedDraft: EventEditDraft
  setDraft: (draft: EventEditDraft) => void
  onSave: (signal: AbortSignal) => void
  loading: boolean
  imageLoading: boolean
  /** The saved instants: untouched dates keep their exact value. */
  originalTimes?: EventFormContext["originals"]
  newImage: File | null
  setNewImage: (file: File | null) => void
  previewUrl: string | null
  conflict?: EventEditConflict
}

const TRANSLATION_NAMESPACES = ["events", "common"] as const

type LocalizedField = "title" | "description" | "event_type" | "location"

type PendingSaveAction =
  { kind: "save"; file: File } | { kind: "saveAnyway"; file: File; latest: EventFormDraft }

export function EventEditDialog({
  open,
  onClose,
  draft,
  openedDraft,
  setDraft,
  onSave,
  loading,
  imageLoading,
  originalTimes,
  newImage,
  setNewImage,
  previewUrl,
  conflict,
}: EventEditDialogProps) {
  const { t, i18n } = useTranslation(TRANSLATION_NAMESPACES)
  const campusTimezone = useCampusTimezone()
  const titleId = useId()
  const descriptionId = useId()
  const uploadAbortRef = useRef<AbortController | null>(null)
  const imageLoadingRef = useRef(imageLoading)
  const pendingImageCheckRef = useRef<Promise<File | null> | null>(null)
  const submittedCheckRef = useRef<Promise<File | null> | null>(null)
  const openSessionRef = useRef(0)
  const [pendingSaveAction, setPendingSaveAction] = useState<PendingSaveAction | null>(null)
  const [checkingImage, setCheckingImage] = useState(false)
  const language = i18n.language.startsWith("en") ? "en" : "ru"

  const cancelUpload = useCallback(() => {
    uploadAbortRef.current?.abort()
    uploadAbortRef.current = null
  }, [])

  const handlePendingImageCheck = useCallback((pending: Promise<File | null> | null) => {
    pendingImageCheckRef.current = pending
    if (
      pending !== null &&
      submittedCheckRef.current !== null &&
      submittedCheckRef.current !== pending
    ) {
      submittedCheckRef.current = null
      setCheckingImage(false)
    }
  }, [])

  useEffect(() => {
    imageLoadingRef.current = imageLoading
  }, [imageLoading])

  useEffect(() => {
    if (!open) {
      openSessionRef.current += 1
      if (imageLoadingRef.current) cancelUpload()
      else uploadAbortRef.current = null
      setPendingSaveAction(null)
      setCheckingImage(false)
      pendingImageCheckRef.current = null
      submittedCheckRef.current = null
    }
  }, [open, cancelUpload])

  useEffect(
    () => () => {
      openSessionRef.current += 1
      if (imageLoadingRef.current) cancelUpload()
      else uploadAbortRef.current = null
    },
    [cancelUpload]
  )

  const localizedKey = (field: LocalizedField): keyof EventEditDraft =>
    language === "en" ? `${field}_en` : field
  const localizedValue = (field: LocalizedField): string => {
    const value = draft[localizedKey(field)]
    return typeof value === "string" ? value : ""
  }

  const updateField = (field: EventFormField, value: string) => {
    const key =
      field === "starts_at" || field === "ends_at" || field === "speaker"
        ? field
        : localizedKey(field)
    setDraft({ ...draft, [key]: value })
  }

  const validation = validateEventForm(
    {
      title: normalizeLocalizedValue(draft.title, draft.title_en),
      location: normalizeLocalizedValue(draft.location, draft.location_en),
      starts_at: draft.starts_at ?? "",
      ends_at: draft.ends_at ?? "",
    },
    { timeZone: campusTimezone, originals: originalTimes }
  )
  const saving = loading || imageLoading
  const busy = saving || checkingImage
  const blocked = conflict !== undefined && blocksSaving(conflict.state)

  const asShown = (values: EventEditDraft) => draftAsShown(values, campusTimezone)
  const { requestClose, confirmation, asking } = useDiscardConfirmation({
    open,
    dirty:
      newImage !== null ||
      Object.keys(changedFields(asShown(draft), asShown(openedDraft))).length > 0,
    saving: busy,
    onClose: () => {
      cancelUpload()
      onClose()
    },
  })
  const canSubmit = validation.valid && !saving && !blocked && !asking
  const canSave = canSubmit && !checkingImage

  // The fields of the new version that this form shows, in its language.
  const describeLatest = (latest: EventFormDraft): ConflictField[] => {
    const next = asShown(latest)
    const opened = asShown(openedDraft)
    const field = (key: keyof EventEditDraft, label: string): ConflictField => {
      const value = String(next[key] ?? "")
      return {
        label,
        value: key === "starts_at" || key === "ends_at" ? value.replace("T", " ") : value,
        changed: value !== String(opened[key] ?? ""),
        image: key === "image_url",
      }
    }
    const english = language === "en"
    return [
      field(localizedKey("title"), english ? t("events:form.title_en") : t("events:form.title")),
      field(localizedKey("event_type"), english ? t("events:form.type_en") : t("events:form.type")),
      field(
        localizedKey("description"),
        english ? t("events:form.description_en") : t("events:form.description")
      ),
      field("starts_at", t("events:form.start")),
      field("ends_at", t("events:form.end")),
      field(
        localizedKey("location"),
        english ? t("events:form.location_en") : t("events:form.location")
      ),
      field("speaker", t("events:form.speaker")),
      field("image_url", t("events:form.image")),
    ]
  }

  // Each save gets its own signal, so "Cancel upload" stops the running one.
  const startUpload = useCallback(() => {
    const controller = new AbortController()
    uploadAbortRef.current = controller
    return controller.signal
  }, [])

  useEffect(() => {
    if (!open || pendingSaveAction === null) return
    const matched = newImage === pendingSaveAction.file
    setPendingSaveAction(null)
    setCheckingImage(false)
    submittedCheckRef.current = null
    if (!matched) return
    if (pendingSaveAction.kind === "save" && canSubmit) {
      onSave(startUpload())
    } else if (
      pendingSaveAction.kind === "saveAnyway" &&
      validation.valid &&
      !saving &&
      !asking &&
      conflict?.state.status === "shown"
    ) {
      conflict.onSaveAnyway(pendingSaveAction.latest, startUpload())
    }
  }, [
    open,
    pendingSaveAction,
    newImage,
    canSubmit,
    onSave,
    startUpload,
    validation.valid,
    saving,
    asking,
    conflict,
  ])

  const awaitPendingCheck = (
    pendingCheck: Promise<File | null>,
    buildAction: (file: File) => PendingSaveAction
  ) => {
    submittedCheckRef.current = pendingCheck
    setCheckingImage(true)
    const session = openSessionRef.current
    void pendingCheck.then((checkedFile) => {
      if (openSessionRef.current !== session || submittedCheckRef.current !== pendingCheck) return
      if (checkedFile === null) {
        submittedCheckRef.current = null
        setCheckingImage(false)
        return
      }
      setPendingSaveAction(buildAction(checkedFile))
    })
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSave || submittedCheckRef.current !== null) return
    const pendingCheck = pendingImageCheckRef.current
    if (pendingCheck === null) {
      onSave(startUpload())
      return
    }
    awaitPendingCheck(pendingCheck, (file) => ({ kind: "save", file }))
  }

  const handleSaveAnyway = (latest: EventFormDraft) => {
    if (
      !validation.valid ||
      saving ||
      checkingImage ||
      asking ||
      submittedCheckRef.current !== null ||
      !conflict
    ) {
      return
    }
    const pendingCheck = pendingImageCheckRef.current
    if (pendingCheck === null) {
      conflict.onSaveAnyway(latest, startUpload())
      return
    }
    awaitPendingCheck(pendingCheck, (file) => ({ kind: "saveAnyway", file, latest }))
  }

  return (
    <>
      {confirmation}
      <Dialog
        open={open}
        onClose={requestClose}
        keepTrapOnEscape
        maxWidth="lg"
        ariaLabelledBy={titleId}
        ariaDescribedBy={descriptionId}
      >
        <form noValidate onSubmit={handleSubmit}>
          <DialogTitle id={titleId}>{t("events:dialogs.edit.title")}</DialogTitle>
          <DialogContent className="pt-4">
            <EventFormFields
              language={language}
              values={{
                title: localizedValue("title"),
                event_type: localizedValue("event_type"),
                description: localizedValue("description"),
                starts_at: formatEventDateInput(draft.starts_at, campusTimezone),
                ends_at: formatEventDateInput(draft.ends_at, campusTimezone),
                location: localizedValue("location"),
                speaker: draft.speaker ?? "",
              }}
              onFieldChange={updateField}
              errors={validation.errors}
              disabled={busy}
              descriptionId={descriptionId}
              description={t("events:dialogs.edit.description")}
              image={{
                previewUrl: previewUrl || draft.image_url || null,
                uploading: imageLoading,
                failed: false,
                disabled: busy,
                onSelect: setNewImage,
                onPendingCheck: handlePendingImageCheck,
              }}
              notice={
                conflict !== undefined && conflict.state.status !== "none" ? (
                  <EditConflictNotice
                    conflict={conflict.state}
                    describe={describeLatest}
                    busy={busy}
                    saveDisabled={!validation.valid}
                    onShow={conflict.onShow}
                    onUseLatest={conflict.onUseLatest}
                    onSaveAnyway={handleSaveAnyway}
                  />
                ) : null
              }
            />
          </DialogContent>
          <DialogActions className="flex-col-reverse gap-3 sm:flex-row p-6">
            {busy ? (
              <p role="status" className="text-sm text-text-secondary sm:mr-auto">
                {t("common:statuses.saving")}
              </p>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              onClick={requestClose}
              disabled={busy}
              className="w-full sm:w-auto"
            >
              {t("common:buttons.cancel")}
            </Button>
            {imageLoading && (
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
              type="submit"
              variant="solid"
              disabled={!validation.valid || blocked}
              loading={busy}
              className="w-full sm:w-auto min-w-(--min-w-btn)"
            >
              {t("common:buttons.save")}
            </Button>
          </DialogActions>
        </form>
      </Dialog>
    </>
  )
}
