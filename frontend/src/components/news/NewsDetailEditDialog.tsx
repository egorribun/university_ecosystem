import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Camera as PhotoCamera } from "lucide-react"
import { textProcessingError } from "@/features/news/textProcessingError"
import { Dialog, DialogActions, DialogContent, DialogTitle } from "@/components/settings"
import SmartImage from "@/components/media/SmartImage"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { Textarea } from "@/components/ui/Textarea"
import { fetchNewsItem, updateNews, uploadNewsImage, type NewsItem } from "@/api/news"
import { EditConflictNotice, type ConflictField } from "@/components/feedback/EditConflictNotice"
import { blocksSaving, useEditConflict } from "@/hooks/useEditConflict"
import { isEditConflict, rebaseOnto } from "@/utils/editConflict"
import { useDiscardConfirmation } from "@/hooks/useDiscardConfirmation"
import { changedFields } from "@/utils/changedFields"
import { useTranslation } from "react-i18next"
import { useQueryClient } from "@tanstack/react-query"
import { captureActiveTelemetryContext } from "@/utils/telemetryContext"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { NEWS_CONTENT_MAX_LENGTH, NEWS_TITLE_MAX_LENGTH } from "@/features/news/schema"
import { awaitUpload, createUploadedImageCache } from "@/utils/awaitUpload"
import { IMAGE_UPLOAD_ACCEPT, checkImageUpload, type ImageUploadRefusal } from "@/constants/uploads"

/* ── Form field helper ── */
type FieldProps = {
  label: ReactNode
  htmlFor: string
  children: ReactNode
  required?: boolean
}

function Field({ label, htmlFor, children, required = false }: FieldProps) {
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={htmlFor} className="text-sm font-medium text-(--text-secondary)">
        {label}
        {required && <span className="ml-1 text-(--error-text)">*</span>}
      </label>
      {children}
    </div>
  )
}

type NewsDetailFormData = {
  title: string
  content: string
  title_en: string
  content_en: string
  image_url: string
  /** The edit version the values were read at. */
  version?: string | null
}

interface NewsDetailEditDialogProps {
  open: boolean
  onClose: () => void
  newsId: string
  language: string
  initialData: NewsDetailFormData
  onSuccess: (message: string) => void
  onError: (message: string) => void
}

const toFormData = (item: NewsItem): NewsDetailFormData => ({
  title: item.title,
  content: item.content,
  title_en: item.title_en ?? "",
  content_en: item.content_en ?? "",
  image_url: item.image_url ?? "",
  version: item.version,
})

/** Return the first selected image, treating every empty input state uniformly. */
export function getSelectedNewsImageFile(files: FileList | null | undefined): File | undefined {
  return files?.[0]
}

export function NewsDetailEditDialog({
  open,
  onClose,
  newsId,
  language,
  initialData,
  onSuccess,
  onError,
}: NewsDetailEditDialogProps) {
  const { t } = useTranslation(["news", "common"])
  const dialogTitleId = useId()
  const queryClient = useQueryClient()

  const [editData, setEditData] = useState(initialData)
  // The values the form was last filled with, to tell whether something was typed.
  const [openedData, setOpenedData] = useState(initialData)
  const fillForm = useCallback((data: typeof initialData) => {
    setEditData(data)
    setOpenedData(data)
  }, [])
  const [englishSourceLoadedFor, setEnglishSourceLoadedFor] = useState<string | null>(null)
  const [sourceLoading, setSourceLoading] = useState(false)
  const [sourceLoadFailed, setSourceLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [imageLoading, setImageLoading] = useState(false)
  const [newImage, setNewImage] = useState<File | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [imageRefusal, setImageRefusal] = useState<ImageUploadRefusal>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
  // Cleared by the reset effect below before anything reads it.
  const dirtyRef = useRef<boolean | undefined>(undefined)
  // Counts the openings, so that a save knows the form it was made from.
  const openingRef = useRef(0)
  const imageCheckIdRef = useRef(0)
  const pendingImageCheckRef = useRef<Promise<File | null> | null>(null)
  const savingRef = useRef(false)
  const [uploadedImageCache] = useState(createUploadedImageCache)

  const cancelUpload = useCallback(() => {
    uploadAbortRef.current?.abort()
    uploadAbortRef.current = null
  }, [])

  // The Russian source of the saved record, as the form shows it.
  const loadLatest = useCallback(async () => {
    const response = await fetchNewsItem(newsId, { language: "ru" })
    if (response.status === 304) throw new Error("Russian source was not returned")
    return toFormData(response.data)
  }, [newsId])
  const conflict = useEditConflict(loadLatest)
  const clearConflict = conflict.clear

  useEffect(() => {
    openingRef.current += 1
    imageCheckIdRef.current += 1
    pendingImageCheckRef.current = null
    savingRef.current = false
    cancelUpload()
    setSaving(false)
    setImageLoading(false)
    setImageRefusal(null)
    dirtyRef.current = false
    clearConflict()
    setNewImage(null)
    setPreviewUrl(null)
    if (imageInputRef.current) imageInputRef.current.value = ""
  }, [open, newsId, language, cancelUpload, clearConflict])

  useEffect(
    () => () => {
      openingRef.current += 1
      imageCheckIdRef.current += 1
      pendingImageCheckRef.current = null
      savingRef.current = false
      cancelUpload()
    },
    [cancelUpload]
  )

  const handleFieldChange = (
    field: "title" | "content" | "title_en" | "content_en",
    value: string
  ) => {
    dirtyRef.current = true
    setEditData((current) => ({ ...current, [field]: value }))
  }

  const sourceReady = language !== "en" || englishSourceLoadedFor === `${newsId}:en`

  // English responses contain localized title/content in the base fields. Load
  // the Russian source explicitly before allowing the two-language editor to save.
  useEffect(() => {
    if (!open || dirtyRef.current) return
    if (language !== "en") {
      fillForm(initialData)
      setSourceLoading(false)
      setSourceLoadFailed(false)
      return
    }

    const controller = new AbortController()
    setEnglishSourceLoadedFor(null)
    setSourceLoading(true)
    setSourceLoadFailed(false)
    void fetchNewsItem(newsId, { language: "ru", signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return
        // A not-modified answer has no body to edit; the catch below reports it.
        if (response.status === 304) throw new Error()
        fillForm(toFormData(response.data))
        setEnglishSourceLoadedFor(`${newsId}:en`)
      })
      .catch(() => {
        if (!controller.signal.aborted) setSourceLoadFailed(true)
      })
      .finally(() => {
        if (!controller.signal.aborted) setSourceLoading(false)
      })

    return () => controller.abort()
  }, [open, initialData, language, newsId, fillForm])

  // Releases a preview once it is replaced, reset or unmounted.
  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    },
    [previewUrl]
  )

  const resetPreview = useCallback(() => {
    imageCheckIdRef.current += 1
    pendingImageCheckRef.current = null
    setImageRefusal(null)
    setPreviewUrl(null)
    if (imageInputRef.current) imageInputRef.current.value = ""
    setNewImage(null)
  }, [])

  const handleClose = useCallback(() => {
    cancelUpload()
    resetPreview()
    onClose()
  }, [cancelUpload, resetPreview, onClose])

  // While the source is loading there is no form, so nothing to lose.
  const { requestClose, confirmation } = useDiscardConfirmation({
    open,
    dirty:
      sourceReady &&
      (newImage !== null || Object.keys(changedFields(editData, openedData)).length > 0),
    saving,
    onClose: handleClose,
  })

  const handleImageChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = getSelectedNewsImageFile(event.target.files)
    // Choosing the same file again must still report a change.
    event.target.value = ""
    if (!file) return
    const checkId = ++imageCheckIdRef.current
    const check: Promise<File | null> = checkImageUpload(file).then((refusal) => {
      if (imageCheckIdRef.current !== checkId) return null
      setImageRefusal(refusal)
      if (refusal) return null
      dirtyRef.current = true
      setNewImage(file)
      setPreviewUrl(URL.createObjectURL(file))
      return file
    })
    pendingImageCheckRef.current = check
    void check.finally(() => {
      if (pendingImageCheckRef.current === check) pendingImageCheckRef.current = null
    })
  }

  const imageUrl = previewUrl || editData.image_url

  const save = async (values: NewsDetailFormData) => {
    if (savingRef.current) return
    const telemetryContext = captureActiveTelemetryContext()
    const opening = openingRef.current
    const ownsSession = captureSessionEpoch()
    const isCurrent = () => openingRef.current === opening && ownsSession()
    savingRef.current = true
    setSaving(true)
    try {
      let image = newImage
      const pendingImageCheck = pendingImageCheckRef.current
      if (pendingImageCheck) {
        const checkedFile = await pendingImageCheck
        if (!isCurrent()) return
        if (!checkedFile) return
        image = checkedFile
      }
      let finalImageUrl = values.image_url
      if (image) {
        const cachedImageUrl = uploadedImageCache.get(image)
        if (cachedImageUrl !== undefined) {
          finalImageUrl = cachedImageUrl
        } else {
          const controller = new AbortController()
          uploadAbortRef.current = controller
          setImageLoading(true)
          try {
            await awaitUpload(
              telemetryContext.run(() => uploadNewsImage(image, controller.signal)),
              controller.signal,
              (url) => {
                finalImageUrl = url
              }
            )
          } finally {
            if (uploadAbortRef.current === controller) uploadAbortRef.current = null
            if (openingRef.current === opening) setImageLoading(false)
          }
          if (controller.signal.aborted || !isCurrent()) return
          uploadedImageCache.set(image, finalImageUrl)
        }
      }
      const { data } = await telemetryContext.run(() =>
        updateNews(
          newsId,
          {
            title: values.title.trim(),
            content: values.content.trim(),
            title_en: values.title_en.trim() || null,
            content_en: values.content_en.trim() || null,
            image_url: finalImageUrl || null,
          },
          values.version
        )
      )
      if (!ownsSession()) return
      queryClient.setQueryData<NewsItem>(["news", newsId, language], (prev) =>
        prev
          ? {
              ...data,
              likes_count: prev.likes_count,
              comments_count: prev.comments_count,
              is_liked: prev.is_liked,
            }
          : data
      )
      // Not awaited: saved is saved, and a refetch may wait for the connection.
      void telemetryContext.run(() =>
        Promise.all([
          queryClient.invalidateQueries({ queryKey: ["news", newsId] }),
          queryClient.invalidateQueries({ queryKey: ["news", "list"] }),
        ])
      )
      onSuccess(t("news:notifications.updated"))
      // A form left and opened again meanwhile stays open with what it holds now.
      if (openingRef.current === opening) handleClose()
    } catch (error) {
      if (!ownsSession()) return
      // A form opened again meanwhile holds another version than the refused one.
      if (isEditConflict(error) && openingRef.current === opening) {
        dirtyRef.current = true
        conflict.report(values.version)
      } else onError(textProcessingError(error, t) ?? t("news:notifications.savedError"))
    } finally {
      if (openingRef.current === opening) {
        savingRef.current = false
        setSaving(false)
      }
    }
  }

  const handleSave = () => {
    if (!sourceReady || sourceLoading || sourceLoadFailed) return
    void save(editData)
  }

  const describeLatest = (latest: NewsDetailFormData): ConflictField[] => {
    const field = (
      key: "title" | "content" | "title_en" | "content_en" | "image_url",
      label: string
    ): ConflictField => ({
      label,
      value: latest[key],
      changed: latest[key] !== openedData[key],
      image: key === "image_url",
    })
    return [
      field("title", t("news:form.title")),
      field("content", t("news:form.content")),
      field("title_en", t("news:form.title_en")),
      field("content_en", t("news:form.content_en")),
      field("image_url", t("news:form.image")),
    ]
  }

  const takeLatest = (latest: NewsDetailFormData) => {
    // Typed text is gone on purpose: a later refetch must not refill the form.
    dirtyRef.current = true
    fillForm(latest)
    resetPreview()
    conflict.accept()
  }

  const saveOverLatest = (latest: NewsDetailFormData) => {
    const rebased = rebaseOnto(editData, openedData, latest)
    setEditData(rebased)
    setOpenedData(latest)
    conflict.clear()
    void save(rebased)
  }

  return (
    <>
      {/* Before the dialog: should the form close with the question up, its focus
          trap is released last, so the focus returns to the button that opened it. */}
      {confirmation}
      <Dialog
        open={open}
        onClose={requestClose}
        keepTrapOnEscape
        maxWidth="lg"
        ariaLabelledBy={dialogTitleId}
        ariaDescribedBy={`${dialogTitleId}-desc`}
      >
        <DialogTitle id={dialogTitleId}>{t("news:dialogs.edit.title")}</DialogTitle>
        <DialogContent className="space-y-6 pt-4">
          <p id={`${dialogTitleId}-desc`} className="sr-only">
            {t("news:dialogs.edit.description")}
          </p>
          {!sourceReady || sourceLoading || sourceLoadFailed ? (
            <div role={sourceLoadFailed ? "alert" : "status"}>
              {sourceLoadFailed ? t("common:errors.generic") : t("common:statuses.loading")}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {conflict.state.status !== "none" && (
                <div className="md:col-span-2">
                  <EditConflictNotice
                    conflict={conflict.state}
                    describe={describeLatest}
                    busy={saving}
                    saveDisabled={!editData.title.trim() || !editData.content.trim()}
                    onShow={() => void conflict.show()}
                    onUseLatest={takeLatest}
                    onSaveAnyway={saveOverLatest}
                  />
                </div>
              )}
              {/* What is typed during the save would be lost when the form closes. */}
              <fieldset className="min-w-0 space-y-4" disabled={saving}>
                <Field label={t("news:form.title") ?? ""} htmlFor="edit-title" required>
                  <Input
                    id="edit-title"
                    type="text"
                    value={editData.title}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      handleFieldChange("title", e.target.value)
                    }
                    maxLength={NEWS_TITLE_MAX_LENGTH}
                  />
                </Field>
                <Field label={t("news:form.content") ?? ""} htmlFor="edit-content" required>
                  <Textarea
                    id="edit-content"
                    value={editData.content}
                    onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                      handleFieldChange("content", e.target.value)
                    }
                    maxLength={NEWS_CONTENT_MAX_LENGTH}
                    rows={6}
                  />
                </Field>
              </fieldset>
              <fieldset className="min-w-0 space-y-4" disabled={saving}>
                <Field label={t("news:form.title_en") ?? ""} htmlFor="edit-title-en">
                  <Input
                    id="edit-title-en"
                    type="text"
                    value={editData.title_en}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      handleFieldChange("title_en", e.target.value)
                    }
                    maxLength={NEWS_TITLE_MAX_LENGTH}
                  />
                </Field>
                <Field label={t("news:form.content_en") ?? ""} htmlFor="edit-content-en">
                  <Textarea
                    id="edit-content-en"
                    value={editData.content_en}
                    onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                      handleFieldChange("content_en", e.target.value)
                    }
                    maxLength={NEWS_CONTENT_MAX_LENGTH}
                    rows={6}
                  />
                </Field>
                <div className="space-y-3">
                  <label className="block text-sm font-medium text-(--text-secondary)">
                    {t("news:form.image")}
                  </label>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                    <Button
                      type="button"
                      onClick={() => imageInputRef.current?.click()}
                      variant="outline"
                      className="w-full sm:w-auto"
                      disabled={saving}
                    >
                      <span className="flex items-center gap-2">
                        <PhotoCamera className="h-4 w-4" />
                        {newImage
                          ? t("common:buttons.changePhoto")
                          : t("common:buttons.uploadPhoto")}
                      </span>
                    </Button>
                    <input
                      type="file"
                      accept={IMAGE_UPLOAD_ACCEPT}
                      hidden
                      ref={imageInputRef}
                      onChange={handleImageChange}
                    />
                    {imageUrl && (
                      <div className="overflow-hidden rounded-lg border border-border-subtle">
                        <SmartImage
                          srcRaw={imageUrl}
                          alt={t("news:alt.editPreview")}
                          className="h-14 w-28 object-cover"
                        />
                      </div>
                    )}
                  </div>
                  {imageRefusal && (
                    <p role="alert" className="text-sm font-medium text-(--error-text)">
                      {t(imageRefusal)}
                    </p>
                  )}
                  {previewUrl && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={resetPreview}
                      className="text-(--error-text)"
                    >
                      {t("common:buttons.reset")}
                    </Button>
                  )}
                </div>
              </fieldset>
            </div>
          )}
        </DialogContent>
        <DialogActions className="flex-col-reverse gap-3 sm:flex-row p-6">
          {saving && (
            <p role="status" className="mr-auto text-sm text-text-secondary">
              {t("common:statuses.saving")}
            </p>
          )}
          <Button
            variant="ghost"
            onClick={requestClose}
            disabled={saving}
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
          {/* A busy save stays focusable (aria-disabled), so focus is not lost. */}
          <Button
            variant="solid"
            onClick={handleSave}
            loading={saving}
            disabled={
              !sourceReady ||
              sourceLoading ||
              sourceLoadFailed ||
              !editData.title.trim() ||
              !editData.content.trim() ||
              blocksSaving(conflict.state)
            }
            className="w-full sm:w-auto min-w-32"
          >
            {saving ? t("common:buttons.saving") : t("common:buttons.save")}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
