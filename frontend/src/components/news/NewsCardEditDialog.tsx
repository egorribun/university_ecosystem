import { FC, useCallback, useState, useEffect, useRef, type FormEvent, type ReactNode } from "react"
import { Camera as PhotoCamera } from "lucide-react"
import { useTranslation } from "react-i18next"
import { useForm, Controller } from "react-hook-form"
import { textProcessingError } from "@/features/news/textProcessingError"
import api from "@/api/client"
import { logError } from "@/app/logger"
import {
  captureActiveTelemetryContext,
  type CapturedTelemetryContext,
} from "@/utils/telemetryContext"
import { Button } from "@/components/ui/Button"
import { Dialog } from "@/components/ui/Dialog"
import SmartImage from "@/components/media/SmartImage"
import { newsFormResolver, type NewsFormValues } from "@/features/news/schema"
import { IMAGE_UPLOAD_ACCEPT, checkImageUpload } from "@/constants/uploads"
import { useLeaveGuard } from "@/hooks/useLeaveGuard"
import { fetchNewsItem } from "@/api/news"
import { EditConflictNotice, type ConflictField } from "@/components/feedback/EditConflictNotice"
import { blocksSaving, useEditConflict } from "@/hooks/useEditConflict"
import { ifMatch, isEditConflict } from "@/utils/editConflict"
import { cn } from "@/utils/cn"
import { awaitUpload, createUploadedImageCache } from "@/utils/awaitUpload"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { captureSessionEpoch } from "@/stores/sessionEpoch"

export interface NewsEditData {
  title: string
  content: string
  title_en: string
  content_en: string
  image_url: string
  /** The edit version the values were read at. */
  version?: string | null
}

interface NewsCardEditDialogProps {
  id: string
  open: boolean
  onClose: () => void
  initialData: NewsEditData
  onSuccess?: () => void
}

const inputClass =
  "w-full rounded-lg border border-border-subtle bg-surface px-4 py-2.5 text-input text-text-primary transition-colors focus:border-border-focus focus-ring-premium placeholder:text-text-tertiary"
const textareaClass = cn(inputClass, "min-h-(--space-32) resize-y leading-relaxed")
const errorClass = "text-error-text text-xs mt-1 font-medium"

const formValues = (data: NewsEditData): NewsFormValues => ({
  title: data.title,
  content: data.content,
  title_en: data.title_en,
  content_en: data.content_en,
  image: null,
})

type FieldProps = {
  label: string
  htmlFor: string
  children: ReactNode
  error?: string
  required?: boolean
}

function Field({ label, htmlFor, children, error, required = false }: FieldProps) {
  return (
    <div className="space-y-2">
      <label htmlFor={htmlFor} className="text-sm font-medium text-field-label">
        {label}
        {required ? <span className="ml-1 text-(--error-text)">*</span> : null}
      </label>
      {children}
      {error ? (
        <p role="alert" className={errorClass}>
          {error}
        </p>
      ) : null}
    </div>
  )
}

export const NewsCardEditDialog: FC<NewsCardEditDialogProps> = ({
  id,
  open,
  onClose,
  initialData,
  onSuccess,
}) => {
  const { t } = useTranslation(["news", "common"])
  const [sessionEpoch, sessionGeneration, sessionCurrent] = useSessionIdentity()
  const sessionKey = JSON.stringify([sessionEpoch, sessionGeneration, sessionCurrent])
  const prevSessionKeyRef = useRef(sessionKey)
  const [imagePreview, setImagePreview] = useState<string | null>(null)
  const [imageLoading, setImageLoading] = useState(false)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const submittingRef = useRef(false)
  const openSessionRef = useRef(0)
  const [uploadedImageCache] = useState(createUploadedImageCache)
  const [submissionError, setSubmissionError] = useState<"upload" | "save" | "text" | null>(null)
  const [discardConfirmationOpen, setDiscardConfirmationOpen] = useState(false)
  const [dialogTrapVersion, setDialogTrapVersion] = useState(0)

  const cancelUpload = useCallback(() => {
    uploadAbortRef.current?.abort()
    uploadAbortRef.current = null
  }, [])

  const {
    register,
    handleSubmit,
    control,
    reset,
    watch,
    formState: { errors, isSubmitting, isValid, isDirty },
  } = useForm<NewsFormValues>({
    resolver: newsFormResolver,
    mode: "onChange",
    shouldUnregister: false,
    defaultValues: formValues(initialData),
  })

  // Watch image for preview
  const imageFile = watch("image")

  const { proceed: proceedLeave, cancel: cancelLeave } = useLeaveGuard({
    active: open && (isDirty || isSubmitting),
    // While saving, a leave is dropped without a word: the form stays for the answer.
    onBlock: () => {
      if (isSubmitting) cancelLeave()
      else setDiscardConfirmationOpen(true)
    },
  })

  // What the form holds changes of: the record as it opened, or the newer one
  // the person has taken after a refused save.
  const [base, setBase] = useState(initialData)
  const loadLatest = useCallback(async (): Promise<NewsEditData> => {
    const response = await fetchNewsItem(id, { language: "ru" })
    if (response.status === 304) throw new Error("Russian source was not returned")
    const item = response.data
    return {
      title: item.title,
      content: item.content,
      title_en: item.title_en ?? "",
      content_en: item.content_en ?? "",
      image_url: item.image_url ?? "",
      version: item.version,
    }
  }, [id])
  const conflict = useEditConflict(loadLatest)
  const clearConflict = conflict.clear

  // Handle image preview
  useEffect(() => {
    if (!(imageFile instanceof File)) return
    let cancelled = false
    const session = openSessionRef.current
    void checkImageUpload(imageFile).then((refusal) => {
      if (cancelled || openSessionRef.current !== session) return
      setImagePreview(refusal ? null : URL.createObjectURL(imageFile))
    })
    return () => {
      cancelled = true
    }
  }, [imageFile])

  useEffect(
    () => () => {
      if (imagePreview) URL.revokeObjectURL(imagePreview)
    },
    [imagePreview]
  )

  // Reset form when dialog opens with new data, and abort any upload when closed.
  useEffect(() => {
    clearConflict()
    if (open) {
      reset(formValues(initialData))
      setBase(initialData)
      setImagePreview(null)
      setSubmissionError(null)
      setDiscardConfirmationOpen(false)
    } else {
      openSessionRef.current += 1
      submittingRef.current = false
      cancelUpload()
      setImageLoading(false)
    }
  }, [open, initialData, reset, cancelUpload, clearConflict])

  useEffect(() => {
    if (prevSessionKeyRef.current === sessionKey) return
    prevSessionKeyRef.current = sessionKey
    openSessionRef.current += 1
    submittingRef.current = false
    cancelUpload()
    setImageLoading(false)
  }, [sessionKey, cancelUpload])

  useEffect(
    () => () => {
      openSessionRef.current += 1
      submittingRef.current = false
      cancelUpload()
    },
    [cancelUpload]
  )

  const discardAndClose = () => {
    cancelUpload()
    reset(formValues(initialData))
    setBase(initialData)
    clearConflict()
    setImagePreview(null)
    setSubmissionError(null)
    setDiscardConfirmationOpen(false)
    onClose()
    proceedLeave()
  }

  const keepEditing = () => {
    cancelLeave()
    setDiscardConfirmationOpen(false)
  }

  const requestClose = () => {
    if (isSubmitting) {
      // Escape deactivates the focus trap. Remounting the same dialog keeps the
      // pending request visible and restores keyboard containment.
      setDialogTrapVersion((current) => current + 1)
      return
    }
    if (isDirty) {
      setDiscardConfirmationOpen(true)
      return
    }
    onClose()
  }

  const onSubmit = async (
    data: NewsFormValues,
    telemetryContext: CapturedTelemetryContext,
    opened: NewsEditData,
    session: number
  ) => {
    if (openSessionRef.current !== session) return
    const ownsSession = captureSessionEpoch()
    const isStale = () => openSessionRef.current !== session || !ownsSession()
    setSubmissionError(null)
    try {
      let imgUrl = opened.image_url

      if (data.image instanceof File) {
        const image = data.image
        const cachedImageUrl = uploadedImageCache.get(image)
        if (cachedImageUrl !== undefined) {
          imgUrl = cachedImageUrl
        } else {
          const controller = new AbortController()
          uploadAbortRef.current = controller
          setImageLoading(true)
          try {
            const formData = new FormData()
            formData.append("file", image)
            await awaitUpload(
              telemetryContext.run(() =>
                api.post<{ url: string }>(`/news/upload_image`, formData, {
                  headers: { "Content-Type": "multipart/form-data" },
                  signal: controller.signal,
                })
              ),
              controller.signal,
              (res) => {
                imgUrl = res.data.url
              }
            )
          } catch (error) {
            if (isStale()) return
            setSubmissionError("upload")
            logError(error)
            return
          } finally {
            if (uploadAbortRef.current === controller) uploadAbortRef.current = null
            if (ownsSession()) setImageLoading(false)
          }
          if (controller.signal.aborted || isStale()) return
          uploadedImageCache.set(image, imgUrl)
        }
      }

      // Cleared translations must be sent as explicit null: the backend uses
      // exclude_unset, so an omitted key would keep the stored English text.
      const payload = {
        title: data.title,
        content: data.content,
        title_en: data.title_en || null,
        content_en: data.content_en || null,
        image_url: imgUrl || null,
      }

      try {
        await telemetryContext.run(() =>
          api.patch(`/news/${id}`, payload, { headers: ifMatch(opened.version) })
        )
      } catch (error) {
        if (isStale()) return
        if (isEditConflict(error)) conflict.report(opened.version)
        else setSubmissionError(textProcessingError(error, t) ? "text" : "save")
        logError(error)
        return
      }
      if (isStale()) return
      telemetryContext.run(() => onSuccess?.())
      onClose()
    } catch (e) {
      logError(e)
    }
  }

  const submit = (opened: NewsEditData, event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault()
    if (submittingRef.current) return
    submittingRef.current = true
    const session = openSessionRef.current
    const telemetryContext = captureActiveTelemetryContext()
    return handleSubmit((data) => onSubmit(data, telemetryContext, opened, session))(event).finally(
      () => {
        if (openSessionRef.current === session) submittingRef.current = false
      }
    )
  }

  const handleTelemetrySubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    // Enter in a field must not save before the person has chosen.
    if (blocksSaving(conflict.state)) return
    void submit(base, event)
  }

  const describeLatest = (latest: NewsEditData): ConflictField[] => {
    const field = (
      key: "title" | "content" | "title_en" | "content_en" | "image_url",
      label: string
    ): ConflictField => ({
      label,
      value: latest[key],
      changed: latest[key] !== base[key],
      image: key === "image_url",
    })
    return [
      field("title", t("news:form.title")),
      field("content", t("news:form.text")),
      field("title_en", t("news:form.title_en")),
      field("content_en", t("news:form.content_en")),
      field("image_url", t("news:form.image")),
    ]
  }

  const takeLatest = (latest: NewsEditData) => {
    reset(formValues(latest))
    setBase(latest)
    setImagePreview(null)
    conflict.accept()
  }

  const saveOverLatest = (latest: NewsEditData) => {
    // Fields the person changed stay theirs; every other one takes the new value.
    reset(formValues(latest), { keepDirtyValues: true })
    setBase(latest)
    conflict.clear()
    void submit(latest)
  }

  // Determine which image to show: preview > existing > none
  const displayImage = imagePreview || base.image_url

  return (
    <Dialog
      key={`${discardConfirmationOpen}-${dialogTrapVersion}`}
      open={open}
      onClose={discardConfirmationOpen ? keepEditing : requestClose}
      title={
        discardConfirmationOpen
          ? t("common:dialogs.unsavedChanges.title")
          : t("news:dialogs.edit.title")
      }
      subtitle={
        discardConfirmationOpen
          ? t("common:dialogs.unsavedChanges.description")
          : t("news:dialogs.edit.description")
      }
      fullScreenOnMobile
      closeLabel={t("common:buttons.close")}
      bodyClassName="space-y-4"
      footerClassName="flex-col-reverse gap-3 sm:flex-row"
      footer={
        discardConfirmationOpen ? (
          <>
            <Button variant="outline" onClick={keepEditing} className="w-full sm:w-auto">
              {t("common:buttons.keepEditing")}
            </Button>
            <Button variant="solid" onClick={discardAndClose} className="w-full sm:w-auto">
              {t("common:buttons.discardChanges")}
            </Button>
          </>
        ) : (
          <>
            {isSubmitting ? (
              <p role="status" className="text-sm text-text-secondary sm:mr-auto">
                {t("common:statuses.saving")}
              </p>
            ) : null}
            <Button
              variant="outline"
              onClick={requestClose}
              disabled={isSubmitting}
              className="w-full sm:w-auto"
            >
              {t("common:buttons.cancel")}
            </Button>
            {imageLoading ? (
              <Button
                type="button"
                variant="outline"
                onClick={cancelUpload}
                className="w-full sm:w-auto"
              >
                {t("common:buttons.cancelUpload")}
              </Button>
            ) : null}
            <Button
              form={`news-edit-form-${id}`}
              type="submit"
              disabled={!isValid || blocksSaving(conflict.state)}
              loading={isSubmitting || imageLoading}
              className="w-full sm:w-auto"
            >
              {t("common:buttons.save")}
            </Button>
          </>
        )
      }
    >
      {discardConfirmationOpen ? null : (
        <form id={`news-edit-form-${id}`} className="space-y-4" onSubmit={handleTelemetrySubmit}>
          {conflict.state.status !== "none" ? (
            <EditConflictNotice
              conflict={conflict.state}
              describe={describeLatest}
              busy={isSubmitting || imageLoading}
              saveDisabled={!isValid}
              onShow={() => void conflict.show()}
              onUseLatest={takeLatest}
              onSaveAnyway={saveOverLatest}
            />
          ) : null}
          {submissionError ? (
            <p role="alert" className={errorClass}>
              {submissionError === "upload"
                ? t("news:form.errors.uploadFailed")
                : submissionError === "text"
                  ? t("news:notifications.textProcessingFailed")
                  : t("news:notifications.savedError")}
            </p>
          ) : null}
          <Field
            label={t("news:form.title") ?? ""}
            htmlFor={`news-edit-title-${id}`}
            required
            error={errors.title?.message ? t(errors.title.message) : undefined}
          >
            <input
              id={`news-edit-title-${id}`}
              type="text"
              className={cn(inputClass, errors.title && "border-error-text/50")}
              disabled={isSubmitting || imageLoading}
              {...register("title")}
            />
          </Field>

          <Field
            label={t("news:form.text") ?? ""}
            htmlFor={`news-edit-content-${id}`}
            required
            error={errors.content?.message ? t(errors.content.message) : undefined}
          >
            <textarea
              id={`news-edit-content-${id}`}
              className={cn(textareaClass, errors.content && "border-error-text/50")}
              rows={4}
              disabled={isSubmitting || imageLoading}
              {...register("content")}
            />
          </Field>

          <Field
            label={t("news:form.title_en") ?? ""}
            htmlFor={`news-edit-title-en-${id}`}
            error={errors.title_en?.message ? t(errors.title_en.message) : undefined}
          >
            <input
              id={`news-edit-title-en-${id}`}
              type="text"
              className={cn(inputClass, errors.title_en && "border-error-text/50")}
              disabled={isSubmitting || imageLoading}
              {...register("title_en")}
            />
          </Field>

          <Field
            label={t("news:form.content_en") ?? ""}
            htmlFor={`news-edit-content-en-${id}`}
            error={errors.content_en?.message ? t(errors.content_en.message) : undefined}
          >
            <textarea
              id={`news-edit-content-en-${id}`}
              className={cn(textareaClass, errors.content_en && "border-error-text/50")}
              rows={4}
              disabled={isSubmitting || imageLoading}
              {...register("content_en")}
            />
          </Field>

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <Controller
              control={control}
              name="image"
              render={({ field: { value: _value, onChange, ...field } }) => (
                <>
                  <Button
                    type="button"
                    onClick={() => imageInputRef.current?.click()}
                    variant="outline"
                    size="sm"
                    leadingIcon={<PhotoCamera size={20} />}
                    className={cn(
                      "w-full sm:w-auto",
                      errors.image && "border-error-text/50 text-error-text"
                    )}
                    disabled={imageLoading || isSubmitting}
                  >
                    {imageLoading ? t("common:statuses.uploading") : t("news:form.changePhoto")}
                  </Button>
                  <input
                    {...field}
                    ref={imageInputRef}
                    type="file"
                    accept={IMAGE_UPLOAD_ACCEPT}
                    hidden
                    value=""
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      if (file) onChange(file)
                    }}
                  />
                </>
              )}
            />

            {displayImage ? (
              <SmartImage
                srcRaw={displayImage}
                alt={t("news:alt.preview")}
                className="h-20 w-full max-w-44 rounded-lg border border-border-subtle object-cover"
              />
            ) : null}
          </div>
          {errors.image?.message ? (
            <p role="alert" className={errorClass}>
              {t(errors.image.message)}
            </p>
          ) : null}
        </form>
      )}
    </Dialog>
  )
}
