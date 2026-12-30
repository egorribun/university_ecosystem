import { useLanguage } from "@/contexts/LanguageContext"
import { useNewsInteraction } from "@/hooks/useNewsInteraction"
import { toggleNewsBookmark, useIsBookmarked } from "@/hooks/useBookmarks"
import { useNewsPreviewText } from "@/hooks/useNewsPreviewText"
import { localizeField } from "@/utils/localize"
import { inferNewsCategory } from "@/features/news/categories"
import { estimateReadingTime } from "@/utils/readingTime"
import { fetchNewsItem } from "@/api/news"
import { FC, memo, useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from "react"
import { useTranslation } from "react-i18next"
import api from "@/api/client"
import { useAuth } from "@/contexts/AuthContext"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { NewsCardSkeleton } from "@/components/ui/NewsCardSkeleton"

const NewsCardView = lazy(() => import("./NewsCardView").then((m) => ({ default: m.NewsCardView })))

type NewsEditData = {
  title: string
  content: string
  title_en: string
  content_en: string
  image_url: string
  /** The edit version the values were read at. */
  version?: string | null
}

type NewsEditSession = {
  id: string
  initialData: NewsEditData
}

export type NewsCardProps = {
  id: string
  title: string
  content: string
  title_en?: string | null
  content_en?: string | null
  created_at: string
  image_url?: string
  likes_count?: number
  comments_count?: number
  is_liked?: boolean
  version?: string | null
  onChange?: () => void
  /** First card in grid — forwards LCP priority to SmartImage */
  priority?: boolean
}

const NewsCardComponent: FC<NewsCardProps> = ({
  id,
  title,
  content,
  title_en,
  content_en,
  created_at,
  image_url,
  likes_count: initialLikes = 0,
  comments_count: initialComments = 0,
  is_liked: initialIsLiked = false,
  version,
  onChange,
  priority,
}) => {
  const { user } = useAuth()
  const [sessionEpoch, sessionGeneration, sessionCurrent] = useSessionIdentity()
  const sessionKey = JSON.stringify([sessionEpoch, sessionGeneration, sessionCurrent])
  const isAdmin = user?.role === "admin"
  const adminOwner = user?.role === "admin" ? (user.id ?? null) : null
  const { t } = useTranslation(["news", "common"])
  const { language } = useLanguage()

  const [editSession, setEditSession] = useState<NewsEditSession | null>(null)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const editSourceRequestRef = useRef<AbortController | null>(null)
  const ownerVersionRef = useRef(0)

  const editData = useMemo(
    () => ({
      title,
      content,
      title_en: title_en ?? "",
      content_en: content_en ?? "",
      image_url: image_url || "",
      version,
    }),
    [title, content, title_en, content_en, image_url, version]
  )

  // Another article, language, admin account, or session, and unmounting, end the source request.
  useEffect(
    () => () => {
      editSourceRequestRef.current?.abort()
      editSourceRequestRef.current = null
    },
    [adminOwner, id, isAdmin, language, sessionKey]
  )

  const prevAdminRef = useRef({ isAdmin, adminOwner })
  useIsomorphicLayoutEffect(() => {
    const prev = prevAdminRef.current
    prevAdminRef.current = { isAdmin, adminOwner }
    if (prev.isAdmin === isAdmin && prev.adminOwner === adminOwner) return
    ownerVersionRef.current += 1
    setEditSession(null)
    setConfirmDeleteOpen(false)
    setLoading(false)
    setError("")
  }, [adminOwner, isAdmin])

  const prevSessionKeyRef = useRef(sessionKey)
  useEffect(() => {
    if (prevSessionKeyRef.current === sessionKey) return
    prevSessionKeyRef.current = sessionKey
    setLoading(false)
  }, [sessionKey])

  // Feed cards show counts only; the comment list is requested on the detail page.
  const { interactions, toggleLikeAsync } = useNewsInteraction(id, {
    initialData: {
      likes_count: initialLikes,
      comments_count: initialComments,
      is_liked: initialIsLiked,
    },
    loadComments: false,
  })
  const likesCount = interactions?.likes_count ?? initialLikes
  const isLiked = interactions?.is_liked ?? initialIsLiked
  const commentsCount = interactions?.comments_count ?? initialComments
  const handleToggleLike = useCallback(() => {
    const ownsSession = captureSessionEpoch()
    setError("")
    void (async () => {
      try {
        await toggleLikeAsync()
      } catch {
        if (ownsSession()) setError(t("news:notifications.interactionError"))
      }
    })()
  }, [t, toggleLikeAsync])

  const bookmarked = useIsBookmarked(id)
  const handleToggleBookmark = useCallback(() => toggleNewsBookmark(id), [id])

  const localizedTitle = useMemo(
    () => localizeField(title, title_en, language),
    [language, title, title_en]
  )

  const localizedContent = useMemo(
    () => localizeField(content, content_en, language),
    [language, content, content_en]
  )

  const category = useMemo(
    () => inferNewsCategory({ title, content, title_en, content_en }),
    [content, content_en, title, title_en]
  )
  const readingTime = useMemo(() => estimateReadingTime(localizedContent), [localizedContent])

  const sanitizedPreview = useNewsPreviewText(localizedContent)

  const handleDelete = useCallback(async () => {
    const startOwnerVersion = ownerVersionRef.current
    const ownsSession = captureSessionEpoch()
    const isCurrentOwner = () => ownsSession() && ownerVersionRef.current === startOwnerVersion
    setLoading(true)
    try {
      await api.delete(`/news/${id}`)
      if (!isCurrentOwner()) return
      onChange?.()
    } catch (_e) {
      if (!isCurrentOwner()) return
      setError(t("common:errors.generic"))
    } finally {
      if (isCurrentOwner()) {
        setLoading(false)
        setConfirmDeleteOpen(false)
      }
    }
  }, [id, onChange, t])

  const openEdit = useCallback(async () => {
    setError("")
    if (!isAdmin || editSession) return
    if (language !== "en") {
      setEditSession({ id, initialData: { ...editData } })
      return
    }

    if (editSourceRequestRef.current && !editSourceRequestRef.current.signal.aborted) return
    const controller = new AbortController()
    const startOwnerVersion = ownerVersionRef.current
    const ownsSession = captureSessionEpoch()
    const isCurrentRequest = () =>
      ownsSession() && ownerVersionRef.current === startOwnerVersion && !controller.signal.aborted
    editSourceRequestRef.current = controller
    setLoading(true)
    try {
      const response = await fetchNewsItem(id, { language: "ru", signal: controller.signal })
      // Only an aborted request is ever replaced, so this also drops a stale one.
      if (!isCurrentRequest()) return
      // A not-modified answer has no body to edit; the catch below reports it.
      if (response.status === 304) throw new Error()
      setEditSession({
        id,
        initialData: {
          title: response.data.title,
          content: response.data.content,
          title_en: response.data.title_en ?? "",
          content_en: response.data.content_en ?? "",
          image_url: response.data.image_url ?? "",
          version: response.data.version,
        },
      })
    } catch {
      if (isCurrentRequest()) {
        setError(t("common:errors.generic"))
      }
    } finally {
      if (editSourceRequestRef.current === controller) {
        editSourceRequestRef.current = null
        setLoading(false)
      }
    }
  }, [editData, editSession, id, isAdmin, language, t])
  const closeEdit = () => setEditSession(null)
  const activeEditSession = isAdmin ? editSession : null

  const openDeletePrompt = () => setConfirmDeleteOpen(true)
  const closeDeletePrompt = () => setConfirmDeleteOpen(false)
  const closeError = useCallback(() => setError(""), [])

  const handleEditSuccess = useCallback(() => {
    onChange?.()
  }, [onChange])

  // The view is its own chunk. Without a boundary here the first card would
  // suspend the whole route: the page would give way to the pending screen and
  // React would take its <title> with it.
  return (
    <Suspense fallback={<NewsCardSkeleton />}>
      <NewsCardView
        id={id}
        title={localizedTitle}
        created_at={created_at}
        image_url={image_url}
        previewText={sanitizedPreview}
        isLiked={isLiked}
        likesCount={likesCount}
        commentsCount={commentsCount}
        isBookmarked={bookmarked}
        isAdmin={isAdmin}
        loading={loading}
        error={error}
        hoveringDisabled={Boolean(activeEditSession)}
        readingTime={readingTime}
        category={category}
        editOpen={Boolean(activeEditSession)}
        editTargetId={activeEditSession?.id}
        confirmDeleteOpen={confirmDeleteOpen}
        editData={activeEditSession?.initialData ?? editData}
        onToggleLike={handleToggleLike}
        onToggleBookmark={handleToggleBookmark}
        onEditOpen={openEdit}
        onEditClose={closeEdit}
        onDeleteOpen={openDeletePrompt}
        onDeleteClose={closeDeletePrompt}
        onDeleteConfirm={() => void handleDelete()}
        onEditSuccess={handleEditSuccess}
        onErrorClose={closeError}
        t={{
          deleteTitle: t("news:dialogs.delete.title"),
          deleteDesc: t("news:dialogs.delete.description"),
          confirm: t("common:buttons.delete"),
          cancel: t("common:buttons.cancel"),
        }}
        priority={priority}
      />
    </Suspense>
  )
}

const areNewsCardPropsEqual = (prev: NewsCardProps, next: NewsCardProps) =>
  prev.id === next.id &&
  prev.title === next.title &&
  prev.title_en === next.title_en &&
  prev.content === next.content &&
  prev.content_en === next.content_en &&
  prev.created_at === next.created_at &&
  prev.image_url === next.image_url &&
  prev.likes_count === next.likes_count &&
  prev.comments_count === next.comments_count &&
  prev.is_liked === next.is_liked &&
  prev.version === next.version &&
  prev.onChange === next.onChange &&
  prev.priority === next.priority

// KEPT: custom areEqual comparator
export default memo(NewsCardComponent, areNewsCardPropsEqual)
