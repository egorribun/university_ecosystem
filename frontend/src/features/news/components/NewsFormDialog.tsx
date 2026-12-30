import { useState, useCallback, useEffect, useId, useRef, type FormEvent } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { isAxiosError } from "axios"
import { Camera as PhotoCamera } from "lucide-react"
import { useForm, Controller } from "react-hook-form"
import { textProcessingError } from "@/features/news/textProcessingError"
import { Dialog, DialogActions, DialogContent, DialogTitle, Alert } from "@/components/settings"
import { Button } from "@/components/ui/Button"
import SmartImage from "@/components/media/SmartImage"
import { createNews, uploadNewsImage } from "@/api/news"
import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"
import { resetEtagCache } from "@/api/client"
import { IMAGE_UPLOAD_ACCEPT, checkImageUpload } from "@/constants/uploads"
import { cn } from "@/utils/cn"
import {
  NEWS_CONTENT_MAX_LENGTH,
  NEWS_TITLE_MAX_LENGTH,
  newsFormResolver,
  type NewsFormValues,
} from "@/features/news/schema"
import {
  captureActiveTelemetryContext,
  type CapturedTelemetryContext,
} from "@/utils/telemetryContext"
import { awaitUpload } from "@/utils/awaitUpload"
import { captureSessionEpoch } from "@/stores/sessionEpoch"

const inputClassName =
  "w-full rounded-lg border border-border-subtle bg-surface px-4 py-2.5 text-input text-text-primary focus:border-border-focus focus:outline-none focus-visible:ring-2 focus-visible:ring-brand transition-colors placeholder:text-text-tertiary"
const textareaClassName = cn(inputClassName, "min-h-36 resize-y leading-relaxed")
const errorClassName = "text-error-text text-xs mt-1 font-medium"

type FieldProps = {
  label: React.ReactNode
  htmlFor: string
  children: React.ReactNode
  error?: string
  required?: boolean
}

function Field({ label, htmlFor, children, error, required = false }: FieldProps) {
  return (
    <div className="space-y-2">
      <label htmlFor={htmlFor} className="text-sm font-medium text-(--text-secondary)">
        {label}
        {required ? <span className="ml-1 text-error-text text-sm font-medium">*</span> : null}
      </label>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} role="alert" className={errorClassName}>
          {error}
        </p>
      ) : null}
    </div>
  )
}

interface NewsFormDialogProps {
  open: boolean
  onClose: () => void
}

export const NewsFormDialog = ({ open, onClose }: NewsFormDialogProps) => {
  const { t } = useTranslation(["news", "common"])
  const titleId = useId()
  const descriptionId = useId()
  const queryClient = useQueryClient()
  const imageInputRef = useRef<HTMLInputElement>(null)

  // Form setup
  const {
    register,
    handleSubmit,
    control,
    reset,
    watch,
    formState: { errors, isSubmitting, isValid },
  } = useForm<NewsFormValues>({
    resolver: newsFormResolver,
    mode: "onChange",
  })

  // Watch image for preview
  const imageFile = watch("image")
  const [imagePreview, setImagePreview] = useState<string | null>(null)
  const [imageLoading, setImageLoading] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const submittingRef = useRef(false)
  const openingRef = useRef(0)

  const cancelUpload = useCallback(() => {
    uploadAbortRef.current?.abort()
    uploadAbortRef.current = null
  }, [])

  // Handle image preview
  useEffect(() => {
    if (!(imageFile instanceof File)) {
      setImagePreview(null)
      return
    }
    let cancelled = false
    const opening = openingRef.current
    void checkImageUpload(imageFile).then((refusal) => {
      if (cancelled || openingRef.current !== opening) return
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

  // Reset form when dialog opens and cancel any upload when it closes
  useEffect(() => {
    openingRef.current += 1
    submittingRef.current = false
    setImageLoading(false)
    if (open) {
      reset()
      setSubmitError(null)
    } else {
      cancelUpload()
    }
  }, [open, reset, cancelUpload])

  useEffect(
    () => () => {
      openingRef.current += 1
      submittingRef.current = false
      cancelUpload()
    },
    [cancelUpload]
  )

  const handleClose = useCallback(() => {
    cancelUpload()
    onClose()
  }, [cancelUpload, onClose])

  // The form starts empty, so anything typed or picked is a change.
  const typed = watch(["title", "content", "title_en", "content_en", "image"])
  const { requestClose, confirmation } = useDiscardConfirmation({
    open,
    dirty: typed.some(Boolean),
    saving: isSubmitting,
    onClose: handleClose,
  })

  const resolveCreateError = useCallback(
    (error: unknown) => {
      const fallback = t("news:notifications.savedError") ?? "Failed to save the news"

      const unprocessable = textProcessingError(error, t)
      if (unprocessable) return unprocessable

      if (isAxiosError(error)) {
        const response = error.response
        const data = response?.data
        if (typeof data === "string" && data.trim()) return data
        if (data && typeof data === "object") {
          const detail = (data as { detail?: unknown }).detail
          if (typeof detail === "string" && detail.trim()) return detail
          const message = (data as { message?: unknown }).message
          if (typeof message === "string" && message.trim()) return message
        }
        if (response) return fallback
      }

      if (error instanceof Error && error.message?.trim()) {
        return error.message
      }

      return fallback
    },
    [t]
  )

  const onSubmit = async (
    data: NewsFormValues,
    telemetryContext: CapturedTelemetryContext,
    opening: number,
    ownsSession: () => boolean
  ) => {
    if (openingRef.current !== opening || !ownsSession()) return
    setSubmitError(null)
    try {
      let image_url: string | undefined
      const image = data.image
      if (image) {
        const controller = new AbortController()
        uploadAbortRef.current = controller
        setImageLoading(true)
        try {
          await awaitUpload(
            telemetryContext.run(() => uploadNewsImage(image, controller.signal)),
            controller.signal,
            (uploadedUrl) => {
              image_url = uploadedUrl || undefined
            }
          )
        } finally {
          if (uploadAbortRef.current === controller) uploadAbortRef.current = null
          setImageLoading(false)
        }
        if (controller.signal.aborted || openingRef.current !== opening || !ownsSession()) return
      }

      await telemetryContext.run(() =>
        createNews({
          title: data.title,
          content: data.content,
          image_url,
          title_en: data.title_en || undefined,
          content_en: data.content_en || undefined,
        })
      )

      if (!ownsSession()) return

      resetEtagCache()
      void telemetryContext.run(() => queryClient.invalidateQueries({ queryKey: ["news", "list"] }))

      if (openingRef.current === opening) onClose()
    } catch (error) {
      if (openingRef.current !== opening || !ownsSession()) return
      setSubmitError(resolveCreateError(error))
    }
  }

  const handleTelemetrySubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submittingRef.current) return
    submittingRef.current = true
    const opening = openingRef.current
    const ownsSession = captureSessionEpoch()
    const telemetryContext = captureActiveTelemetryContext()
    return handleSubmit((data) => onSubmit(data, telemetryContext, opening, ownsSession))(
      event
    ).finally(() => {
      if (openingRef.current === opening) submittingRef.current = false
    })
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
        <DialogTitle id={titleId}>{t("news:dialogs.create.title")}</DialogTitle>
        <p id={descriptionId} className="sr-only">
          {t("news:dialogs.create.title")}
        </p>
        <DialogContent className="space-y-6 pt-4">
          <form
            id="news-form"
            className="grid grid-cols-1 md:grid-cols-2 gap-6"
            onSubmit={handleTelemetrySubmit}
          >
            <div className="space-y-4">
              {submitError ? <Alert severity="error">{submitError}</Alert> : null}

              <Field
                label={t("news:form.title") ?? ""}
                htmlFor="news-title"
                required
                error={errors.title?.message ? t(errors.title.message) : undefined}
              >
                <input
                  id="news-title"
                  type="text"
                  disabled={isSubmitting}
                  aria-invalid={Boolean(errors.title)}
                  aria-describedby={errors.title ? "news-title-error" : undefined}
                  className={cn(inputClassName, errors.title && "border-error-text/50")}
                  maxLength={NEWS_TITLE_MAX_LENGTH}
                  {...register("title")}
                />
              </Field>

              <Field
                label={t("news:form.content") ?? ""}
                htmlFor="news-content"
                required
                error={errors.content?.message ? t(errors.content.message) : undefined}
              >
                <textarea
                  id="news-content"
                  disabled={isSubmitting}
                  aria-invalid={Boolean(errors.content)}
                  aria-describedby={errors.content ? "news-content-error" : undefined}
                  className={cn(textareaClassName, errors.content && "border-error-text/50")}
                  maxLength={NEWS_CONTENT_MAX_LENGTH}
                  rows={6}
                  {...register("content")}
                />
              </Field>
            </div>

            <div className="space-y-4">
              <Field
                label={t("news:form.title_en") ?? ""}
                htmlFor="news-title-en"
                error={errors.title_en?.message ? t(errors.title_en.message) : undefined}
              >
                <input
                  id="news-title-en"
                  type="text"
                  disabled={isSubmitting}
                  aria-invalid={Boolean(errors.title_en)}
                  aria-describedby={errors.title_en ? "news-title-en-error" : undefined}
                  className={cn(inputClassName, errors.title_en && "border-error-text/50")}
                  maxLength={NEWS_TITLE_MAX_LENGTH}
                  {...register("title_en")}
                />
              </Field>

              <Field
                label={t("news:form.content_en") ?? ""}
                htmlFor="news-content-en"
                error={errors.content_en?.message ? t(errors.content_en.message) : undefined}
              >
                <textarea
                  id="news-content-en"
                  disabled={isSubmitting}
                  aria-invalid={Boolean(errors.content_en)}
                  aria-describedby={errors.content_en ? "news-content-en-error" : undefined}
                  className={cn(textareaClassName, errors.content_en && "border-error-text/50")}
                  maxLength={NEWS_CONTENT_MAX_LENGTH}
                  rows={6}
                  {...register("content_en")}
                />
              </Field>

              <div className="space-y-3">
                <label className="block text-sm font-medium text-(--text-secondary)">
                  {t("news:form.image")}
                </label>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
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
                          aria-describedby={errors.image ? "news-image-error" : undefined}
                          className={cn(
                            "w-full sm:w-auto",
                            errors.image && "border-error-text/50 text-error-text"
                          )}
                          disabled={isSubmitting}
                        >
                          <span className="flex items-center gap-2">
                            <PhotoCamera className="h-4 w-4" aria-hidden="true" />
                            {imageFile
                              ? t("common:buttons.changePhoto")
                              : t("common:buttons.uploadPhoto")}
                          </span>
                        </Button>
                        <input
                          {...field}
                          ref={(element) => {
                            imageInputRef.current = element
                            field.ref(element)
                          }}
                          type="file"
                          accept={IMAGE_UPLOAD_ACCEPT}
                          hidden
                          aria-describedby={errors.image ? "news-image-error" : undefined}
                          value="" // Important for file inputs to allow re-selecting same file
                          onChange={(e) => {
                            const file = e.target.files?.[0]
                            if (file) onChange(file)
                          }}
                        />
                      </>
                    )}
                  />

                  {imagePreview ? (
                    <div className="overflow-hidden rounded-lg border border-border-subtle">
                      <SmartImage
                        srcRaw={imagePreview}
                        alt={t("news:alt.newCover")}
                        className="h-14 w-28 object-cover"
                      />
                    </div>
                  ) : null}
                </div>
                {errors.image?.message ? (
                  <p id="news-image-error" role="alert" className={errorClassName}>
                    {t(errors.image.message)}
                  </p>
                ) : null}
              </div>
            </div>
          </form>
        </DialogContent>
        <DialogActions className="flex-col-reverse gap-3 sm:flex-row p-6">
          {isSubmitting && (
            <p role="status" className="mr-auto text-sm text-text-secondary">
              {t("common:statuses.publishing")}
            </p>
          )}
          <Button
            variant="ghost"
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
          {/* A busy submit stays focusable (aria-disabled), so focus is not lost. */}
          <Button
            form="news-form"
            type="submit"
            variant="solid"
            loading={isSubmitting}
            disabled={!isValid}
            className="w-full sm:w-auto min-w-(--min-w-btn)"
          >
            {isSubmitting ? t("common:statuses.publishing") : t("news:actions.publish")}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
