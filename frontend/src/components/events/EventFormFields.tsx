import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { ImagePlus } from "lucide-react"

import SmartImage from "@/components/media/SmartImage"
import { Button } from "@/components/ui/Button"
import { TextField } from "@/components/ui/TextField"
import { cn } from "@/utils/cn"
import { IMAGE_UPLOAD_ACCEPT, checkImageUpload, type ImageUploadRefusal } from "@/constants/uploads"
import {
  EVENT_TEXT_MAX_LENGTH,
  EVENT_TYPE_MAX_LENGTH,
  isRequiredFieldError,
  type EventFormErrors,
  type EventFormRequiredField,
} from "./eventFormValidation"

const TRANSLATION_NAMESPACES = ["events", "common", "news"] as const

/** Values the create and edit dialogs show; the dates are datetime-local wall values. */
type EventFormValues = {
  title: string
  event_type: string
  description: string
  starts_at: string
  ends_at: string
  location: string
  speaker: string
}

export type EventFormField = keyof EventFormValues

type EventFormImage = {
  /** The image to preview: a local preview or the saved image URL. */
  previewUrl: string | null
  uploading: boolean
  failed: boolean
  /** The image stays choosable while the text fields are final (a retried attach). */
  disabled: boolean
  onSelect: (file: File) => void
  onPendingCheck?: (pending: Promise<File | null> | null) => void
  /** Drops a chosen, not yet uploaded image; omitted when there is none. */
  onClear?: () => void
}

type EventFormFieldsProps = {
  language: "ru" | "en"
  values: EventFormValues
  onFieldChange: (field: EventFormField, value: string) => void
  errors: EventFormErrors
  disabled: boolean
  image: EventFormImage
  /** Changing this cancels pending image checks and clears refusal state. */
  imageResetKey?: number
  /** Dialog description, read by assistive technology when the dialog opens. */
  descriptionId: string
  description: string
  /** Status and failure messages shown above the fields. */
  notice?: ReactNode
}

/** File inputs can emit null/empty FileLists; never manufacture a file. */
export function firstSelectedFile(files: FileList | null | undefined): File | undefined {
  return files?.[0]
}

const sectionClassName = "m-0 min-w-0 space-y-4 border-0 p-0"
const legendClassName = "mb-3 p-0 text-sm font-semibold text-text-primary"

/**
 * The single field layout for creating and editing an event: the same order,
 * sections, required marks and validation messages in both dialogs.
 */
export function EventFormFields({
  language,
  values,
  onFieldChange,
  errors,
  disabled,
  image,
  imageResetKey,
  descriptionId,
  description,
  notice,
}: EventFormFieldsProps) {
  const { t } = useTranslation(TRANSLATION_NAMESPACES)
  const imageLabelId = useId()
  const imageInputRef = useRef<HTMLInputElement>(null)
  const pickIdRef = useRef(0)
  const activePendingRef = useRef<Promise<File | null> | null>(null)
  const onPendingCheck = image.onPendingCheck
  const onPendingCheckRef = useRef(onPendingCheck)
  useEffect(() => {
    onPendingCheckRef.current = onPendingCheck
  }, [onPendingCheck])

  // Why the last chosen photo was not taken; the next choice or Clear ends it.
  const [imageRefusal, setImageRefusal] = useState<ImageUploadRefusal>(null)

  const previousImageResetKeyRef = useRef(imageResetKey)
  useEffect(() => {
    if (previousImageResetKeyRef.current === imageResetKey) return
    previousImageResetKeyRef.current = imageResetKey
    pickIdRef.current += 1
    activePendingRef.current = null
    setImageRefusal(null)
    onPendingCheckRef.current?.(null)
  }, [imageResetKey])

  useEffect(
    () => () => {
      pickIdRef.current += 1
      activePendingRef.current = null
      onPendingCheckRef.current?.(null)
    },
    []
  )

  const [visited, setVisited] = useState<ReadonlySet<EventFormRequiredField>>(() => new Set())
  const english = language === "en"

  const markVisited = (field: EventFormRequiredField) =>
    setVisited((current) => (current.has(field) ? current : new Set(current).add(field)))

  const errorText = (field: EventFormRequiredField): string | undefined => {
    const eventFormErrorKey = errors[field]
    if (!eventFormErrorKey) return undefined
    if (isRequiredFieldError(eventFormErrorKey) && !visited.has(field)) return undefined
    return t(eventFormErrorKey)
  }

  const requiredField = (field: EventFormRequiredField) => {
    const helperText = errorText(field)
    return {
      markRequired: true,
      error: Boolean(helperText),
      helperText,
      onBlur: () => markVisited(field),
    }
  }

  const textChange = (field: EventFormField) => (event: { target: { value: string } }) =>
    onFieldChange(field, event.target.value)

  const hasImage = Boolean(image.previewUrl)
  const imageDisabled = image.uploading || image.disabled

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <p id={descriptionId} className="sr-only">
          {description}
        </p>
        <p className="text-sm text-text-secondary">{t("events:form.requiredLegend")}</p>
        {notice}
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <fieldset className={sectionClassName}>
          <legend className={legendClassName}>{t("events:form.sections.main")}</legend>
          <TextField
            label={english ? t("events:form.title_en") : t("events:form.title")}
            value={values.title}
            onChange={textChange("title")}
            disabled={disabled}
            maxLength={EVENT_TEXT_MAX_LENGTH}
            {...requiredField("title")}
          />
          <TextField
            label={english ? t("events:form.type_en") : t("events:form.type")}
            value={values.event_type}
            onChange={textChange("event_type")}
            disabled={disabled}
            maxLength={EVENT_TYPE_MAX_LENGTH}
          />
          <TextField
            label={english ? t("events:form.description_en") : t("events:form.description")}
            value={values.description}
            onChange={textChange("description")}
            disabled={disabled}
            multiline
            rows={4}
          />
        </fieldset>

        <fieldset className={sectionClassName}>
          <legend className={legendClassName}>{t("events:form.sections.schedule")}</legend>
          {/* Stacked: a side-by-side pair clips the date-time value in this column. */}
          <div className="grid grid-cols-1 gap-4">
            <TextField
              label={t("events:form.start")}
              type="datetime-local"
              value={values.starts_at}
              onChange={textChange("starts_at")}
              disabled={disabled}
              {...requiredField("starts_at")}
            />
            <TextField
              label={t("events:form.end")}
              type="datetime-local"
              value={values.ends_at}
              onChange={textChange("ends_at")}
              disabled={disabled}
              {...requiredField("ends_at")}
            />
          </div>
          <TextField
            label={english ? t("events:form.location_en") : t("events:form.location")}
            value={values.location}
            onChange={textChange("location")}
            disabled={disabled}
            maxLength={EVENT_TEXT_MAX_LENGTH}
            {...requiredField("location")}
          />
        </fieldset>

        <fieldset className={cn(sectionClassName, "md:col-span-2")}>
          <legend className={legendClassName}>{t("events:form.sections.extra")}</legend>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <TextField
              label={t("events:form.speaker")}
              value={values.speaker}
              onChange={textChange("speaker")}
              disabled={disabled}
              maxLength={EVENT_TEXT_MAX_LENGTH}
            />
            <div role="group" aria-labelledby={imageLabelId} className="flex flex-col gap-1.5">
              {/* Styled like the TextField labels around it; the button names itself. */}
              <span
                id={imageLabelId}
                className="mb-0.5 block px-1 text-sm font-medium text-text-primary"
              >
                {t("events:form.image")}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  variant="outline"
                  disabled={imageDisabled}
                  leadingIcon={image.uploading ? undefined : <ImagePlus size={16} aria-hidden />}
                  className="flex-1 justify-start gap-2"
                >
                  {image.uploading
                    ? t("common:statuses.uploading")
                    : hasImage
                      ? t("events:form.replaceImage")
                      : t("events:form.uploadImage")}
                </Button>
                {image.onClear && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      pickIdRef.current += 1
                      activePendingRef.current = null
                      image.onPendingCheck?.(null)
                      setImageRefusal(null)
                      image.onClear?.()
                    }}
                    disabled={imageDisabled}
                  >
                    {t("common:buttons.clear")}
                  </Button>
                )}
              </div>
              <input
                type="file"
                ref={imageInputRef}
                hidden
                accept={IMAGE_UPLOAD_ACCEPT}
                disabled={imageDisabled}
                // The dialog portal still bubbles React events to the event card.
                onClick={(event) => event.stopPropagation()}
                onChange={(event) => {
                  const file = firstSelectedFile(event.currentTarget.files)
                  // Choosing the same file again must still report a change.
                  event.currentTarget.value = ""
                  if (!file) return
                  const pickId = ++pickIdRef.current
                  const pending: Promise<File | null> = checkImageUpload(file).then((refusal) => {
                    if (pickIdRef.current !== pickId) return null
                    setImageRefusal(refusal)
                    if (refusal) return null
                    image.onSelect(file)
                    return file
                  })
                  activePendingRef.current = pending
                  image.onPendingCheck?.(pending)
                  void pending.finally(() => {
                    if (activePendingRef.current === pending) {
                      activePendingRef.current = null
                      onPendingCheckRef.current?.(null)
                    }
                  })
                }}
              />
              {imageRefusal && (
                <p role="alert" className="px-1 text-xs font-medium text-error-text">
                  {t(imageRefusal)}
                </p>
              )}
              {image.failed && !imageRefusal && (
                <p role="alert" className="px-1 text-xs font-medium text-error-text">
                  {t("events:detail.upload.errors.failed")}
                </p>
              )}
              {image.previewUrl && (
                <div className="mt-2 overflow-hidden rounded-lg border border-border-subtle">
                  <SmartImage
                    srcRaw={image.previewUrl}
                    alt={t("events:alt.preview")}
                    className="aspect-video w-full object-cover"
                  />
                </div>
              )}
            </div>
          </div>
        </fieldset>
      </div>
    </div>
  )
}
