import { useId, type FormEvent } from "react"
import { useTranslation } from "react-i18next"

import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { formatEventDateInput } from "@/utils/eventDateTime"
import { EventFormActions, EventFormFields, type EventFormField } from "./EventFormFields"
import {
  normalizeLocalizedValue,
  validateEventForm,
  type EventFormContext,
} from "./eventFormValidation"

import type { EventEditDraft } from "@/types/Event"

type EventEditDialogProps = {
  open: boolean
  onClose: () => void
  draft: EventEditDraft
  setDraft: (draft: EventEditDraft) => void
  onSave: () => void
  loading: boolean
  imageLoading: boolean
  /** The saved instants: untouched dates keep their exact value. */
  originalTimes?: EventFormContext["originals"]
  newImage: File | null
  setNewImage: (file: File | null) => void
  previewUrl: string | null
}

const TRANSLATION_NAMESPACES = ["events", "common"] as const

export function normalizeDatetimeLocal(value: string | null | undefined): string {
  if (value === undefined || value === null) return ""
  return value.slice(0, 16)
}

type LocalizedField = "title" | "description" | "event_type" | "location"

export function EventEditDialog({
  open,
  onClose,
  draft,
  setDraft,
  onSave,
  loading,
  imageLoading,
  originalTimes,
  setNewImage,
  previewUrl,
}: EventEditDialogProps) {
  const { t, i18n } = useTranslation(TRANSLATION_NAMESPACES)
  const campusTimezone = useCampusTimezone()
  const titleId = useId()
  const descriptionId = useId()
  const language = i18n.language === "en" ? "en" : "ru"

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
  const busy = loading || imageLoading
  const canSave = validation.valid && !busy

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (canSave) onSave()
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="lg"
      fullWidth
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
            }}
            notice={
              busy ? (
                <p role="status" className="sr-only">
                  {t("common:statuses.saving")}
                </p>
              ) : null
            }
          />
        </DialogContent>
        <DialogActions className="flex-col-reverse gap-3 sm:flex-row p-6">
          <EventFormActions
            onCancel={onClose}
            submitLabel={t("common:buttons.save")}
            canSubmit={validation.valid}
            busy={busy}
          />
        </DialogActions>
      </form>
    </Dialog>
  )
}
