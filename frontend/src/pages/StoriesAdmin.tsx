import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { formatRelativeTime } from "@/utils/date"
import { useTranslation } from "react-i18next"
import { isAxiosError } from "axios"
import "@/styles/tokens/admin.css"
import {
  Camera as PhotoCamera,
  Trash2 as DeleteIcon,
  Check as CheckIcon,
  RefreshCw as RestartAltIcon,
} from "lucide-react"

import Layout from "@/components/Layout"
import PageFadeIn from "@/components/motion/PageFadeIn"
import SmartImage from "@/components/media/SmartImage"
import { useAuth } from "@/contexts/AuthContext"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { useScheduleClock } from "@/hooks/useScheduleClock"
import { useAccountContentKey } from "@/hooks/useAccountContentKey"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { getSessionIdentitySnapshot, hasStaleBrowserSessionBinding } from "@/stores/sessionEpoch"
import type { UserState } from "@/types/Auth"
import type { StoryItem } from "@/types/Story"
import {
  createStory,
  deleteStory,
  StoryCoverUploadError,
  updateStory,
  uploadStoryCover,
} from "@/api/stories"
import apiClient from "@/api/client"
import { IMAGE_UPLOAD_ACCEPT, checkImageUpload, type ImageUploadRefusal } from "@/constants/uploads"
import { useLocaleFormatters } from "@/i18n/formatters"
import { formatCampusDate } from "@/utils/campusTimezone"
import { cn } from "@/utils/cn"
import {
  formatEventDateInput,
  formatInstantForCampusInput,
  resolveCampusEventDateRange,
  resolveCampusWallTime,
} from "@/utils/eventDateTime"
import {
  Alert,
  Button,
  CircularProgress,
  TextField,
  SectionCard,
  Divider,
  StatusMessage,
} from "@/components/settings"
import { Badge } from "@/components/ui/Badge"
import { Card } from "@/components/ui/Card"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import { captureActiveTelemetryContext } from "@/utils/telemetryContext"

// Publish and expiry form a campus wall-time range, exactly like an event's start
// and end. A field holds either an absolute instant (from the API, or the default)
// shown in the campus display zone, or the wall value the administrator typed,
// which is resolved in that same zone. The API always receives absolute instants.
const STORY_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: "medium",
  timeStyle: "short",
  hourCycle: "h23",
}
// Like the server default, a new story lasts 24 hours.
const STORY_DEFAULT_LIFETIME_MS = 24 * 60 * 60 * 1000
const STORIES_PAGE_SIZE = 100
const STORIES_MAX_PAGE_LIMIT = 200
const MAX_STORIES_OFFSET = 100_000

const HAS_EXPLICIT_OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/i
type StoryDateInput = { value: string; timeZone: string | null }
type ResolvedStoryDate = { instant: string; epochMilliseconds: number }
type StoryDateErrorKey = "stories:errors.invalidDate" | "stories:errors.expirationAfterPublish"
type StoryDates = { published_at: string; expires_at: string } | { error: StoryDateErrorKey }

function resolveStoryDateField(
  input: StoryDateInput,
  fallbackTimeZone: string | null,
  original?: string
): ResolvedStoryDate | null {
  const effectiveZone = input.timeZone ?? fallbackTimeZone
  if (!effectiveZone || !input.value) return null
  if (original) {
    const originalEpoch = HAS_EXPLICIT_OFFSET.test(original) ? Date.parse(original) : Number.NaN
    const originalInput = formatInstantForCampusInput(original, effectiveZone)
    if (Number.isFinite(originalEpoch) && input.value === originalInput) {
      return { instant: original, epochMilliseconds: originalEpoch }
    }
  }
  if (HAS_EXPLICIT_OFFSET.test(input.value)) {
    const epochMilliseconds = Date.parse(input.value)
    return Number.isFinite(epochMilliseconds) ? { instant: input.value, epochMilliseconds } : null
  }
  const resolution = resolveCampusWallTime(input.value, effectiveZone)
  if (resolution.status !== "valid") return null
  return { instant: resolution.iso, epochMilliseconds: resolution.epochMilliseconds }
}

function resolveStoryDates(
  publishedAt: StoryDateInput,
  expiresAt: StoryDateInput,
  fallbackTimeZone: string | null,
  original?: { startsAt: string; endsAt: string }
): StoryDates {
  const startZone = publishedAt.timeZone ?? fallbackTimeZone
  const endZone = expiresAt.timeZone ?? fallbackTimeZone
  if (startZone === endZone) {
    const range = resolveCampusEventDateRange(
      publishedAt.value,
      expiresAt.value,
      startZone,
      original
    )
    if (range.valid) return { published_at: range.startsAt!, expires_at: range.endsAt! }
    return {
      error:
        range.endError === "endsBeforeStarts"
          ? "stories:errors.expirationAfterPublish"
          : "stories:errors.invalidDate",
    }
  }
  const start = resolveStoryDateField(publishedAt, fallbackTimeZone, original?.startsAt)
  const end = resolveStoryDateField(expiresAt, fallbackTimeZone, original?.endsAt)
  if (!start || !end) return { error: "stories:errors.invalidDate" }
  if (end.epochMilliseconds <= start.epochMilliseconds) {
    return { error: "stories:errors.expirationAfterPublish" }
  }
  return { published_at: start.instant, expires_at: end.instant }
}

function formatTimeLeft(expiresAt: string, now: Date, locale: string) {
  return formatRelativeTime(expiresAt, locale, now)
}

function getErrorMessage(error: unknown, fallback: string) {
  if (error instanceof StoryCoverUploadError) return fallback
  if (isAxiosError(error)) {
    const detail = error.response?.data as { detail?: unknown } | undefined
    if (detail) {
      if (typeof detail === "string") return detail
      if (typeof detail.detail === "string") return detail.detail
    }
    // The transport's own message is English and names no cause.
    return fallback
  }
  if (error instanceof Error && error.message) return error.message
  return fallback
}

type StoryFormState = {
  titleRu: string
  titleEn: string
  shortTextRu: string
  shortTextEn: string
  ctaUrl: string
  publishedAt: string
  publishedAtTimeZone: string | null
  expiresAt: string
  expiresAtTimeZone: string | null
}

const createInitialFormState = (): StoryFormState => {
  // Start at the current whole minute, the precision the datetime-local field shows.
  const publishedAt = Math.floor(Date.now() / 60_000) * 60_000
  return {
    titleRu: "",
    titleEn: "",
    shortTextRu: "",
    shortTextEn: "",
    ctaUrl: "",
    publishedAt: new Date(publishedAt).toISOString(),
    publishedAtTimeZone: null,
    expiresAt: new Date(publishedAt + STORY_DEFAULT_LIFETIME_MS).toISOString(),
    expiresAtTimeZone: null,
  }
}

function useStoryCoverUpload(onPick: (refusal: ImageUploadRefusal) => void) {
  const [coverFile, setCoverFile] = useState<File | null>(null)
  const [coverPreview, setCoverPreview] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const onPickRef = useRef(onPick)
  const checkIdRef = useRef(0)
  const pendingCheckRef = useRef<Promise<File | null> | null>(null)

  useEffect(() => {
    onPickRef.current = onPick
  }, [onPick])

  useEffect(() => {
    return () => {
      if (coverPreview) URL.revokeObjectURL(coverPreview)
    }
  }, [coverPreview])

  useEffect(() => {
    return () => {
      checkIdRef.current += 1
      pendingCheckRef.current = null
    }
  }, [])

  const handleCoverChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    const checkId = ++checkIdRef.current
    const pending: Promise<File | null> = checkImageUpload(file).then((refusal) => {
      if (checkIdRef.current !== checkId) return null
      onPickRef.current(refusal)
      if (refusal) return null
      setCoverFile(file)
      // The effect cleanup revokes the preview this one replaces.
      setCoverPreview(URL.createObjectURL(file))
      return file
    })
    pendingCheckRef.current = pending
    void pending.finally(() => {
      if (pendingCheckRef.current === pending) pendingCheckRef.current = null
    })
  }

  const resetCover = () => {
    checkIdRef.current += 1
    pendingCheckRef.current = null
    setCoverFile(null)
    if (coverPreview) {
      URL.revokeObjectURL(coverPreview)
      setCoverPreview(null)
    }
    if (fileInputRef.current) fileInputRef.current.value = ""
  }

  const resolvePendingCover = useCallback(() => pendingCheckRef.current, [])

  return {
    coverFile,
    coverPreview,
    fileInputRef,
    handleCoverChange,
    resetCover,
    resolvePendingCover,
  }
}

type StoryStatus = "scheduled" | "active" | "ended" | "unpublished"

function getStoryStatus(story: StoryItem, now: Date): StoryStatus {
  if (!story.is_active) return "unpublished"
  const nowMs = now.getTime()
  const publishedMs = Date.parse(story.published_at)
  const expiresMs = Date.parse(story.expires_at)
  if (!Number.isNaN(publishedMs) && publishedMs > nowMs) return "scheduled"
  if (!Number.isNaN(expiresMs) && expiresMs <= nowMs) return "ended"
  return "active"
}

type StoryAdminItemProps = {
  story: StoryItem
  nowTick: Date
  localeCode: string
  timeZone: string | null
  sessionSnapshot: string
  onRefresh: () => void
}

function StoryAdminItem({
  story,
  nowTick,
  localeCode,
  timeZone,
  sessionSnapshot,
  onRefresh,
}: StoryAdminItemProps) {
  const isCurrentSession = () => sessionSnapshot === getSessionIdentitySnapshot()
  const { t } = useTranslation(["stories", "common", "news"])
  const [publishedAt, setPublishedAt] = useState(story.published_at)
  const [publishedAtTimeZone, setPublishedAtTimeZone] = useState<string | null>(null)
  const [expiresAt, setExpiresAt] = useState(story.expires_at)
  const [expiresAtTimeZone, setExpiresAtTimeZone] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [savingTime, setSavingTime] = useState(false)
  const {
    coverFile,
    coverPreview,
    fileInputRef,
    handleCoverChange,
    resetCover: handleCoverReset,
    resolvePendingCover,
  } = useStoryCoverUpload((refusal) => setActionError(refusal ? t(refusal) : null))
  const [updatingCover, setUpdatingCover] = useState(false)
  const itemActionRef = useRef(false)
  const [unpublishing, setUnpublishing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const itemBusy = savingTime || updatingCover || unpublishing || deleting
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)

  useEffect(() => {
    setPublishedAt(story.published_at)
    setExpiresAt(story.expires_at)
    setPublishedAtTimeZone(null)
    setExpiresAtTimeZone(null)
  }, [story.published_at, story.expires_at])

  const timeLeft = useMemo(
    () => formatTimeLeft(story.expires_at, nowTick, localeCode),
    [story.expires_at, nowTick, localeCode]
  )
  const storyStatus = useMemo(() => getStoryStatus(story, nowTick), [story, nowTick])
  const statusLabel =
    storyStatus === "scheduled"
      ? t("stories:list.status.scheduled")
      : storyStatus === "ended"
        ? t("stories:list.status.ended")
        : storyStatus === "unpublished"
          ? t("stories:list.status.unpublished")
          : t("stories:list.status.active")
  const statusTone =
    storyStatus === "scheduled" ? "info" : storyStatus === "active" ? "success" : "default"
  const statusVariant = storyStatus === "unpublished" ? "outline" : "solid"

  const handleTimeSave = async () => {
    if (itemActionRef.current) return
    setActionError(null)
    const dates = resolveStoryDates(
      { value: publishedAt, timeZone: publishedAtTimeZone },
      { value: expiresAt, timeZone: expiresAtTimeZone },
      timeZone,
      {
        startsAt: story.published_at,
        endsAt: story.expires_at,
      }
    )
    if ("error" in dates) {
      setActionError(t(dates.error))
      return
    }
    itemActionRef.current = true
    const telemetryContext = captureActiveTelemetryContext()
    setSavingTime(true)
    try {
      await telemetryContext.run(() =>
        updateStory(story.id, {
          published_at: dates.published_at,
          expires_at: dates.expires_at,
        })
      )
      if (!isCurrentSession()) return
      telemetryContext.run(onRefresh)
    } catch (error: unknown) {
      if (isCurrentSession()) {
        setActionError(getErrorMessage(error, t("stories:errors.updateFailed")))
      }
    } finally {
      itemActionRef.current = false
      setSavingTime(false)
    }
  }

  const handleCoverUpdate = async (selectedCover: File) => {
    if (itemActionRef.current) return
    itemActionRef.current = true
    const telemetryContext = captureActiveTelemetryContext()
    setActionError(null)
    setUpdatingCover(true)
    try {
      let coverToUpload = selectedCover
      const pendingCover = resolvePendingCover()
      if (pendingCover) {
        const checkedCover = await pendingCover
        if (!isCurrentSession() || !checkedCover) return
        coverToUpload = checkedCover
      }
      const uploaded = await telemetryContext.run(() => uploadStoryCover(coverToUpload))
      if (!isCurrentSession()) return
      const url = ((uploaded as Record<string, unknown>).url as string | undefined) ?? ""
      await telemetryContext.run(() => updateStory(story.id, { cover_url: url }))
      if (!isCurrentSession()) return
      handleCoverReset()
      telemetryContext.run(onRefresh)
    } catch (error: unknown) {
      if (isCurrentSession()) {
        setActionError(getErrorMessage(error, t("stories:errors.coverUpdateFailed")))
      }
    } finally {
      itemActionRef.current = false
      setUpdatingCover(false)
    }
  }

  const handleUnpublish = async () => {
    if (itemActionRef.current) return
    itemActionRef.current = true
    const telemetryContext = captureActiveTelemetryContext()
    setActionError(null)
    setUnpublishing(true)
    try {
      await telemetryContext.run(() => updateStory(story.id, { is_active: false }))
      if (!isCurrentSession()) return
      telemetryContext.run(onRefresh)
    } catch (error: unknown) {
      if (isCurrentSession()) {
        setActionError(getErrorMessage(error, t("stories:errors.unpublishFailed")))
      }
    } finally {
      itemActionRef.current = false
      setUnpublishing(false)
    }
  }

  const executeDelete = async () => {
    if (itemActionRef.current) return
    itemActionRef.current = true
    const telemetryContext = captureActiveTelemetryContext()
    setActionError(null)
    setDeleting(true)
    try {
      await telemetryContext.run(() => deleteStory(story.id))
      if (!isCurrentSession()) return
      telemetryContext.run(onRefresh)
      setShowDeleteConfirm(false)
    } catch (error: unknown) {
      if (isCurrentSession()) {
        setActionError(getErrorMessage(error, t("stories:errors.deleteFailed")))
      }
    } finally {
      itemActionRef.current = false
      setDeleting(false)
    }
  }

  const handleDelete = () => {
    if (itemActionRef.current) return
    setShowDeleteConfirm(true)
  }

  return (
    <Card padding="none" className="overflow-hidden">
      <div className="border-b border-border-subtle px-5 py-4 sm:px-6">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h3 className="min-w-0 break-words text-base font-semibold text-text-primary">
            {story.title}
          </h3>
          <Badge tone={statusTone} variant={statusVariant} size="sm" className="shrink-0">
            {statusLabel}
          </Badge>
        </div>
        <p className="mt-0.5 text-sm text-text-secondary">{story.short_text}</p>
      </div>
      <div className="p-5 sm:p-6">
        <div className="flex flex-col gap-6">
          <div className="flex flex-col md:flex-row gap-8">
            <div className="flex-1 flex flex-col gap-3">
              <div className="space-y-1">
                <p className="text-xs font-medium text-text-secondary">
                  {t("stories:list.details.published").split(":")[0]}
                </p>
                <p className="text-sm font-medium text-text-primary">
                  {formatCampusDate(
                    story.published_at,
                    STORY_DATE_TIME_OPTIONS,
                    localeCode,
                    timeZone
                  )}
                </p>
              </div>
              <div className="space-y-1">
                <p className="text-xs font-medium text-text-secondary">
                  {t("stories:list.details.expires").split(":")[0]}
                </p>
                <p className="text-sm font-medium text-text-primary">
                  {formatCampusDate(
                    story.expires_at,
                    STORY_DATE_TIME_OPTIONS,
                    localeCode,
                    timeZone
                  )}
                </p>
              </div>
              <Badge tone="info" className="mt-2 w-fit text-sm">
                {timeLeft}
              </Badge>
              {story.cta_url && (
                <div className="mt-2 rounded-lg border border-border-subtle bg-surface-hover p-3">
                  <p className="mb-1 text-xs font-medium text-text-secondary">
                    {t("stories:list.details.cta")}
                  </p>
                  <p className="text-xs font-mono break-all text-brand">{story.cta_url}</p>
                </div>
              )}
            </div>

            <div className="w-full md:w-56 flex flex-col items-center gap-4">
              <div
                className="relative w-full overflow-hidden rounded-lg border border-border-subtle bg-surface-hover"
                style={{ aspectRatio: "9/16" }}
              >
                {coverPreview ? (
                  <SmartImage
                    srcRaw={coverPreview}
                    alt={t("stories:list.coverAlt", { title: story.title })}
                    className="w-full h-full object-cover"
                  />
                ) : story.cover_url ? (
                  <SmartImage
                    srcRaw={story.cover_url}
                    alt={story.title}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center p-6 text-center">
                    <p className="text-xs font-medium text-text-secondary">
                      {t("stories:list.noCover")}
                    </p>
                  </div>
                )}
              </div>

              <div className="w-full space-y-2">
                <div className="flex gap-2 w-full">
                  <Button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    variant="outline"
                    size="sm"
                    className="flex-1"
                    disabled={itemBusy}
                    startIcon={<PhotoCamera className="h-4 w-4" />}
                  >
                    {coverFile
                      ? t("common:buttons.changePhoto")
                      : t("stories:list.actions.pickCover")}
                  </Button>
                  <input
                    type="file"
                    accept={IMAGE_UPLOAD_ACCEPT}
                    hidden
                    disabled={itemBusy}
                    aria-label={t("stories:list.actions.pickCover")}
                    onChange={handleCoverChange}
                    ref={fileInputRef}
                  />
                  {coverFile && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={itemBusy}
                      onClick={handleCoverReset}
                      aria-label={t("stories:list.actions.clearCover")}
                      startIcon={<RestartAltIcon className="h-4 w-4" />}
                      className="text-text-secondary"
                    />
                  )}
                </div>
                <Button
                  variant="solid"
                  size="sm"
                  className="w-full"
                  disabled={!coverFile || itemBusy}
                  onClick={coverFile ? () => handleCoverUpdate(coverFile) : undefined}
                  loading={updatingCover}
                >
                  {t("stories:list.actions.updateCover")}
                </Button>
              </div>
            </div>
          </div>

          <Divider />

          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <TextField
                label={t("stories:form.publishedAt")}
                type="datetime-local"
                value={formatEventDateInput(publishedAt, timeZone)}
                fullWidth
                onChange={(event) => {
                  setPublishedAt(event.target.value)
                  setPublishedAtTimeZone(timeZone)
                }}
              />
              <TextField
                label={t("stories:form.expiresAt")}
                type="datetime-local"
                value={formatEventDateInput(expiresAt, timeZone)}
                fullWidth
                onChange={(event) => {
                  setExpiresAt(event.target.value)
                  setExpiresAtTimeZone(timeZone)
                }}
              />
            </div>
            <div className="flex flex-wrap gap-3 mt-2">
              <Button
                variant="solid"
                onClick={handleTimeSave}
                disabled={itemBusy}
                loading={savingTime}
              >
                {t("stories:list.actions.updateTimer")}
              </Button>
              <Button
                variant="outline"
                className="text-warning-text hover:bg-warning-bg"
                onClick={handleUnpublish}
                disabled={itemBusy || !story.is_active}
                loading={unpublishing}
              >
                {t("stories:list.actions.unpublish")}
              </Button>
              <Button
                variant="outline"
                className="ml-auto text-error-text hover:bg-error-bg"
                onClick={handleDelete}
                disabled={itemBusy}
                loading={deleting}
                startIcon={<DeleteIcon className="h-4 w-4" />}
              >
                {t("common:buttons.delete")}
              </Button>
            </div>
          </div>
          {actionError && <Alert severity="error">{actionError}</Alert>}
        </div>
      </div>
      <ConfirmDialog
        open={showDeleteConfirm}
        title={t("stories:list.confirmDelete")}
        message={t("stories:list.confirmDeleteDescription")}
        confirmText={t("common:buttons.delete")}
        cancelText={t("common:buttons.cancel")}
        variant="danger"
        onConfirm={() => void executeDelete()}
        onCancel={() => setShowDeleteConfirm(false)}
        isLoading={deleting}
      />
    </Card>
  )
}

export default function StoriesAdmin() {
  const { user } = useAuth()
  const session = useSessionIdentity()
  const contentKey = useAccountContentKey({ perSession: true })
  const sessionKey = JSON.stringify([contentKey, user?.role ?? null])
  // An unavailable storage snapshot is not proof of a foreign session; a
  // confirmed generation mismatch is, even before AuthContext catches up.
  const stale = session[2] === false && hasStaleBrowserSessionBinding()
  return (
    <StoriesAdminSession
      key={sessionKey}
      user={stale ? null : user}
      sessionSnapshot={JSON.stringify(session)}
    />
  )
}

function StoriesAdminSession({
  user,
  sessionSnapshot,
}: {
  user: UserState
  sessionSnapshot: string
}) {
  const { t } = useTranslation(["stories", "common", "news"])
  const queryClient = useQueryClient()
  const { localeCode } = useLocaleFormatters()
  const timeZone = useCampusDisplayTimezone()
  const isAdmin = user?.role === "admin"
  const nowTick = useScheduleClock(isAdmin)
  const [stories, setStories] = useState<StoryItem[]>([])
  const loadedCountRef = useRef(0)
  const [loading, setLoading] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const loadingMoreRef = useRef(false)
  const [formState, setFormState] = useState<StoryFormState>(() => createInitialFormState())
  const [formError, setFormError] = useState<string | null>(null)
  const {
    coverFile,
    coverPreview,
    fileInputRef,
    handleCoverChange,
    resetCover: resetCoverOnly,
    resolvePendingCover,
  } = useStoryCoverUpload((refusal) => setFormError(refusal ? t(refusal) : null))
  const [formSuccess, setFormSuccess] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const [listError, setListError] = useState<string | null>(null)
  const latestListRequest = useRef(0)
  const mounted = useRef(false)
  useIsomorphicLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      latestListRequest.current += 1
    }
  }, [])

  const fetchStories = useCallback(
    async (targetCount?: number) => {
      if (!mounted.current || sessionSnapshot !== getSessionIdentitySnapshot()) return
      const request = ++latestListRequest.current
      const isCurrent = () =>
        mounted.current &&
        request === latestListRequest.current &&
        sessionSnapshot === getSessionIdentitySnapshot()
      loadingMoreRef.current = false
      setLoadingMore(false)
      setLoading(true)
      setListError(null)
      try {
        // Mutations target individual story URLs, so a cached collection can
        // otherwise hide their changes. Bypass both HTTP and service-worker caches.
        const response = await apiClient.get<StoryItem[]>("/stories/all", {
          params: { limit: STORIES_PAGE_SIZE, offset: 0 },
          headers: { "Cache-Control": "no-cache, no-store" },
        })
        if (!isCurrent()) return
        const data = Array.isArray(response.data) ? response.data : []
        const desiredCount = Math.min(
          Math.max(targetCount ?? STORIES_PAGE_SIZE, STORIES_PAGE_SIZE),
          MAX_STORIES_OFFSET
        )
        const collected = [...data]
        const seenIds = new Set(collected.map((item) => item.id))
        let exhausted = data.length < STORIES_PAGE_SIZE
        while (
          !exhausted &&
          collected.length < desiredCount &&
          collected.length < MAX_STORIES_OFFSET
        ) {
          const requestLimit = Math.min(
            STORIES_MAX_PAGE_LIMIT,
            desiredCount - collected.length,
            MAX_STORIES_OFFSET - collected.length
          )
          const nextResponse = await apiClient.get<StoryItem[]>("/stories/all", {
            params: { limit: requestLimit, offset: collected.length },
            headers: { "Cache-Control": "no-cache, no-store" },
          })
          if (!isCurrent()) return
          const page = Array.isArray(nextResponse.data) ? nextResponse.data : []
          const unique = page.filter((item) => {
            if (seenIds.has(item.id)) return false
            seenIds.add(item.id)
            return true
          })
          collected.push(...unique)
          if (page.length < requestLimit || unique.length === 0) {
            exhausted = true
          }
        }
        loadedCountRef.current = collected.length
        setStories(collected)
        setHasMore(!exhausted && collected.length <= MAX_STORIES_OFFSET)
      } catch (error: unknown) {
        if (isCurrent()) setListError(getErrorMessage(error, t("stories:errors.loadFailed")))
      } finally {
        if (isCurrent()) setLoading(false)
      }
    },
    [t, sessionSnapshot]
  )

  const fetchMoreStories = useCallback(async () => {
    if (
      !mounted.current ||
      loading ||
      loadingMoreRef.current ||
      sessionSnapshot !== getSessionIdentitySnapshot()
    ) {
      return
    }
    const request = ++latestListRequest.current
    const isCurrent = () =>
      mounted.current &&
      request === latestListRequest.current &&
      sessionSnapshot === getSessionIdentitySnapshot()
    loadingMoreRef.current = true
    setLoadingMore(true)
    setListError(null)
    try {
      const response = await apiClient.get<StoryItem[]>("/stories/all", {
        params: { limit: STORIES_PAGE_SIZE, offset: stories.length },
        headers: { "Cache-Control": "no-cache, no-store" },
      })
      if (!isCurrent()) return
      const data = Array.isArray(response.data) ? response.data : []
      const existingIds = new Set(stories.map((item) => item.id))
      const unique = data.filter((item) => !existingIds.has(item.id))
      const nextStories = unique.length > 0 ? [...stories, ...unique] : stories
      loadedCountRef.current = nextStories.length
      setStories(nextStories)
      setHasMore(
        data.length >= STORIES_PAGE_SIZE &&
          unique.length > 0 &&
          nextStories.length <= MAX_STORIES_OFFSET
      )
    } catch (error: unknown) {
      if (isCurrent()) setListError(getErrorMessage(error, t("stories:errors.loadFailed")))
    } finally {
      if (isCurrent()) {
        loadingMoreRef.current = false
        setLoadingMore(false)
      }
    }
  }, [loading, stories, t, sessionSnapshot])

  useEffect(() => {
    if (!isAdmin) return
    void fetchStories()
  }, [fetchStories, isAdmin])

  const refreshAfterChange = useCallback(() => {
    if (sessionSnapshot !== getSessionIdentitySnapshot()) return
    void queryClient.invalidateQueries({ queryKey: ["dashboard", "stories"] })
    void fetchStories(Math.max(loadedCountRef.current, STORIES_PAGE_SIZE))
  }, [fetchStories, queryClient, sessionSnapshot])

  const handleFormChange =
    (field: "titleRu" | "titleEn" | "shortTextRu" | "shortTextEn" | "ctaUrl") =>
    (value: string) => {
      setFormState((prev) => ({ ...prev, [field]: value }))
    }

  const handleFormDateChange = (field: "publishedAt" | "expiresAt") => (value: string) => {
    const zoneField = field === "publishedAt" ? "publishedAtTimeZone" : "expiresAtTimeZone"
    setFormState((prev) => ({ ...prev, [field]: value, [zoneField]: timeZone }))
  }

  const clearForm = () => {
    setFormState(createInitialFormState())
    resetCoverOnly()
  }

  const resetForm = () => {
    if (submittingRef.current) return
    clearForm()
  }

  const handleResetCover = () => {
    if (submittingRef.current) return
    resetCoverOnly()
  }

  const handleSubmit = async () => {
    if (submittingRef.current) return
    setFormError(null)
    setFormSuccess(null)
    const titleRu = formState.titleRu.trim()
    const shortTextRu = formState.shortTextRu.trim()
    if (!titleRu || !shortTextRu) {
      setFormError(t("stories:errors.required"))
      return
    }
    const dates = resolveStoryDates(
      { value: formState.publishedAt, timeZone: formState.publishedAtTimeZone },
      { value: formState.expiresAt, timeZone: formState.expiresAtTimeZone },
      timeZone
    )
    if ("error" in dates) {
      setFormError(t(dates.error))
      return
    }
    const telemetryContext = captureActiveTelemetryContext()
    const isCurrentSession = () => sessionSnapshot === getSessionIdentitySnapshot()
    submittingRef.current = true
    setSubmitting(true)
    try {
      let selectedCover = coverFile
      const pendingCover = resolvePendingCover()
      if (pendingCover) {
        const checkedCover = await pendingCover
        if (!mounted.current || !isCurrentSession()) return
        if (!checkedCover) return
        selectedCover = checkedCover
      }
      let coverUrl: string | null = null
      if (selectedCover) {
        const uploaded = await telemetryContext.run(() => uploadStoryCover(selectedCover))
        if (!mounted.current || !isCurrentSession()) return
        coverUrl = ((uploaded as Record<string, unknown>).url as string | undefined) ?? null
      }
      await telemetryContext.run(() =>
        createStory({
          title: titleRu,
          short_text: shortTextRu,
          ...(formState.titleEn.trim() ? { title_en: formState.titleEn.trim() } : {}),
          ...(formState.shortTextEn.trim() ? { short_text_en: formState.shortTextEn.trim() } : {}),
          ...(formState.ctaUrl.trim() ? { cta_url: formState.ctaUrl.trim() } : {}),
          published_at: dates.published_at,
          expires_at: dates.expires_at,
          ...(coverUrl ? { cover_url: coverUrl } : {}),
          is_active: true,
        })
      )
      if (!isCurrentSession()) return
      void telemetryContext.run(refreshAfterChange)
      if (!mounted.current) return
      clearForm()
      setFormSuccess(t("stories:form.success"))
    } catch (error: unknown) {
      if (mounted.current && isCurrentSession()) {
        setFormError(getErrorMessage(error, t("stories:errors.createFailed")))
      }
    } finally {
      submittingRef.current = false
      if (mounted.current) setSubmitting(false)
    }
  }

  if (!isAdmin) {
    return (
      <Layout>
        <PageFadeIn>
          <div className="flex items-center justify-center px-4" style={{ minHeight: "70vh" }}>
            <h2 className="text-xl font-semibold text-text-secondary">
              {t("stories:notAuthorized")}
            </h2>
          </div>
        </PageFadeIn>
      </Layout>
    )
  }

  return (
    <Layout>
      <PageFadeIn>
        {/* The admin page width shared with users, audit, notifications and flags. */}
        <div className="mx-auto w-full max-w-(--layout-max-wide) px-fluid-x py-(--fluid-py) pb-12">
          <h1 className="mb-6 text-2xl font-semibold tracking-tight text-text-primary">
            {t("stories:pageTitle")}
          </h1>

          <SectionCard className="mb-8 gap-5">
            <div>
              <h2 className="text-base font-semibold tracking-tight text-text-primary">
                {t("stories:form.title")}
              </h2>
              <p className="mt-0.5 text-sm text-text-secondary">{t("stories:form.subtitle")}</p>
            </div>
            <div>
              {/* Every field fills its grid column, as the text areas do. */}
              <div className="flex flex-col gap-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <TextField
                    label={t("stories:form.titleRu")}
                    value={formState.titleRu}
                    fullWidth
                    disabled={submitting}
                    onChange={(event) => handleFormChange("titleRu")(event.target.value)}
                  />
                  <TextField
                    label={t("stories:form.titleEn")}
                    value={formState.titleEn}
                    fullWidth
                    disabled={submitting}
                    onChange={(event) => handleFormChange("titleEn")(event.target.value)}
                  />
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <TextField
                    label={t("stories:form.shortTextRu")}
                    value={formState.shortTextRu}
                    disabled={submitting}
                    onChange={(event) => handleFormChange("shortTextRu")(event.target.value)}
                    multiline
                    rows={2}
                  />
                  <TextField
                    label={t("stories:form.shortTextEn")}
                    value={formState.shortTextEn}
                    disabled={submitting}
                    onChange={(event) => handleFormChange("shortTextEn")(event.target.value)}
                    multiline
                    rows={2}
                  />
                </div>
                <TextField
                  label={t("stories:form.ctaUrl")}
                  value={formState.ctaUrl}
                  fullWidth
                  disabled={submitting}
                  onChange={(event) => handleFormChange("ctaUrl")(event.target.value)}
                />
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <TextField
                    label={t("stories:form.publishedAt")}
                    type="datetime-local"
                    value={formatEventDateInput(formState.publishedAt, timeZone)}
                    fullWidth
                    disabled={submitting}
                    onChange={(event) => handleFormDateChange("publishedAt")(event.target.value)}
                  />
                  <TextField
                    label={t("stories:form.expiresAt")}
                    type="datetime-local"
                    value={formatEventDateInput(formState.expiresAt, timeZone)}
                    fullWidth
                    disabled={submitting}
                    onChange={(event) => handleFormDateChange("expiresAt")(event.target.value)}
                  />
                </div>

                <div className="flex flex-col gap-4 py-2">
                  <div className="flex items-center gap-3">
                    <Button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      variant="outline"
                      disabled={submitting}
                      startIcon={<PhotoCamera className="h-4 w-4" />}
                    >
                      {coverFile
                        ? t("common:buttons.changePhoto")
                        : t("common:buttons.uploadPhoto")}
                    </Button>
                    <input
                      type="file"
                      accept={IMAGE_UPLOAD_ACCEPT}
                      hidden
                      disabled={submitting}
                      aria-label={t("common:buttons.uploadPhoto")}
                      onChange={handleCoverChange}
                      ref={fileInputRef}
                    />
                    {coverFile && (
                      <Button
                        variant="ghost"
                        disabled={submitting}
                        onClick={handleResetCover}
                        startIcon={<RestartAltIcon className="h-4 w-4" />}
                        className="text-text-secondary"
                      >
                        {t("stories:form.resetCover")}
                      </Button>
                    )}
                  </div>

                  {coverPreview && (
                    <figure className="mx-auto mt-2 w-full overflow-hidden rounded-lg border border-border-subtle bg-surface sm:w-80 md:mx-0">
                      <div className="relative w-full" style={{ aspectRatio: "9/16" }}>
                        <SmartImage
                          srcRaw={coverPreview}
                          alt={t("stories:form.previewAlt")}
                          className="w-full h-full object-cover"
                        />
                      </div>
                      <figcaption className="border-t border-border-subtle px-4 py-3">
                        <h4 className="text-sm font-semibold text-text-primary">
                          {formState.titleRu || t("stories:form.previewTitleFallback")}
                        </h4>
                        <p className="line-clamp-2 text-sm text-text-secondary">
                          {formState.shortTextRu || t("stories:form.previewTextFallback")}
                        </p>
                      </figcaption>
                    </figure>
                  )}
                </div>

                <div className="flex flex-wrap gap-3 border-t border-border-subtle pt-4">
                  <Button
                    onClick={handleSubmit}
                    disabled={submitting}
                    loading={submitting}
                    startIcon={<CheckIcon className="h-4 w-4" />}
                  >
                    {t("common:buttons.submit")}
                  </Button>
                  <Button
                    onClick={resetForm}
                    variant="ghost"
                    disabled={submitting}
                    startIcon={<RestartAltIcon className="h-4 w-4" />}
                  >
                    {t("common:buttons.reset")}
                  </Button>
                </div>

                {formError && <Alert severity="error">{formError}</Alert>}
                <StatusMessage message={formSuccess} severity="success" />
              </div>
            </div>
          </SectionCard>

          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-text-primary">
                {t("stories:list.title")}
                <span className="rounded-full bg-surface-hover px-2 py-0.5 text-xs font-medium tabular-nums text-text-secondary">
                  {stories.length}
                </span>
              </h2>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void fetchStories()}
                startIcon={<RestartAltIcon className={cn("h-4 w-4", loading && "animate-spin")} />}
              >
                {t("common:buttons.refresh")}
              </Button>
            </div>

            {listError && <Alert severity="error">{listError}</Alert>}

            {loading && stories.length === 0 ? (
              <div className="flex justify-center py-20">
                <CircularProgress size={32} />
              </div>
            ) : stories.length === 0 ? (
              // After a failed load nothing is known about the list: the alert above is all.
              !listError && (
                <div className="rounded-xl border border-dashed border-border-subtle py-16 text-center">
                  <p className="text-sm text-text-secondary">{t("stories:list.empty")}</p>
                </div>
              )
            ) : (
              <>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  {stories.map((story) => (
                    <StoryAdminItem
                      key={story.id}
                      story={story}
                      nowTick={nowTick}
                      localeCode={localeCode}
                      timeZone={timeZone}
                      sessionSnapshot={sessionSnapshot}
                      onRefresh={refreshAfterChange}
                    />
                  ))}
                </div>
                {hasMore && (
                  <div className="flex justify-center pt-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={loadingMore || loading}
                      loading={loadingMore}
                      onClick={() => void fetchMoreStories()}
                    >
                      {t("common:buttons.loadMore")}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </PageFadeIn>
    </Layout>
  )
}
