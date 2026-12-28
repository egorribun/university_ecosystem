import { useCallback, useEffect, useRef, useState } from "react"
import type { ChangeEvent } from "react"
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { isAxiosError } from "axios"
import { useTranslation } from "react-i18next"
import { RotateCcw, Trash2, Loader2 } from "lucide-react"
import { cn } from "@/utils/cn"
import {
  Alert,
  Button,
  TextField,
  SectionCard,
  CircularProgress,
  StatusMessage,
} from "@/components/settings"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"

import {
  fetchAdminUserTopics,
  purgeDeadLetterJobs,
  retryDeadLetterJobs,
  updateAdminUserTopics,
} from "@/api/notifications"
// Refactor inline ["admin", "notifications", "dead-letter"]
// queryKey to factory. queryKey shape PRESERVED EXACTLY for cache identity.
//  deferral for the AdminNotifications page.
import {
  ADMIN_DEAD_LETTER_MAX_OFFSET,
  ADMIN_DEAD_LETTER_PAGE_SIZE,
  adminDeadLetterQueueQueryKey,
  adminDeadLetterQueueQueryOptions,
  getAdminDeadLetterPageCount,
  hasNextAdminDeadLetterPage,
} from "@/api/hooks/adminNotifications"
import PageFadeIn from "@/components/motion/PageFadeIn"
import { AdminTableScroll } from "./components/AdminTableScroll"
import { ReleaseAnnouncementCard } from "./components/ReleaseAnnouncementCard"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { useLocaleFormatters } from "@/i18n/formatters"
import { formatCampusDate } from "@/utils/campusTimezone"
import { NOTIFICATION_TOPIC_LABEL_KEYS, normalizeNotificationTopic } from "@/notifications/contract"

function getErrorMessage(error: unknown, fallback: string): string {
  if (isAxiosError(error)) {
    const detail = error.response?.data as { detail?: unknown } | undefined
    const message = detail && typeof detail.detail === "string" ? detail.detail : undefined
    // The transport's own message is English and names no cause.
    return message || fallback
  }
  if (error instanceof Error && error.message) {
    return error.message
  }
  return fallback
}

const formatJobKind = (kind: string, t: ReturnType<typeof useTranslation>["t"]) => {
  switch (kind) {
    case "event":
      return t("admin:notifications.kinds.event")
    case "news":
      return t("admin:notifications.kinds.news")
    default:
      return kind
  }
}

const normalizeTopicKey = (value: string): string => value.trim().toLowerCase()

const tableHeaderClassName = "px-4 py-3 text-xs font-medium text-text-secondary"
const checkboxClassName =
  "h-4 w-4 rounded border-border-strong bg-surface text-brand accent-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2"
const rowActionClassName =
  "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg transition-colors disabled:opacity-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"

/**
 * AdminNotificationsFeature — orchestrator.
 *
 * Migrated from `pages/AdminNotifications.tsx` (560 lines) to match the
 * features/activity/ pattern. The page is now a thin
 * <Layout><FeatureErrorBoundary> wrapper; the feature owns content + state.
 * Helper functions (getErrorMessage / formatJobKind / normalizeTopicKey) moved
 * with the feature.
 *
 * Data layer: TanStack Query factory at @/api/hooks/adminNotifications
 * (adminDeadLetterQueueQueryOptions + adminDeadLetterQueueQueryKey). Cache
 * identity preserved at queryKey shape ["admin", "notifications", "dead-letter"].
 *  (features/admin/ structure migration).
 *
 * Tier 4 (separate SW): signal propagation polish for
 * fetchDeadLetterQueue — see @/api/hooks/adminNotifications queryFn comment.
 */
export function AdminNotificationsFeature() {
  const { t } = useTranslation(["admin", "common"])
  const { localeCode } = useLocaleFormatters()
  const timeZone = useCampusDisplayTimezone()
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [deadLetterOffset, setDeadLetterOffset] = useState(0)
  const [purgeConfirmationIds, setPurgeConfirmationIds] = useState<string[] | null>(null)
  const purgeConfirmationLock = useRef(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [topicsUserIdInput, setTopicsUserIdInput] = useState("")
  const [topicsData, setTopicsData] = useState<Awaited<
    ReturnType<typeof fetchAdminUserTopics>
  > | null>(null)
  const [topicsState, setTopicsState] = useState<Record<string, boolean>>({})
  const [topicsMessage, setTopicsMessage] = useState<string | null>(null)
  const [topicsError, setTopicsError] = useState<string | null>(null)
  const [topicsBusy, setTopicsBusy] = useState(false)

  const buildTopicState = useCallback(
    (allowed: readonly string[], selectedTopics: readonly string[]) => {
      const normalizedAllowed = Array.from(
        new Set(allowed.map((topic) => normalizeTopicKey(topic)).filter(Boolean))
      )
      const selectedSet = new Set(selectedTopics.map((topic) => normalizeTopicKey(topic)))
      const record: Record<string, boolean> = {}
      for (const topic of normalizedAllowed) {
        record[topic] = selectedSet.has(topic)
      }
      return record
    },
    []
  )

  const listQuery = useQuery({
    ...adminDeadLetterQueueQueryOptions({
      limit: ADMIN_DEAD_LETTER_PAGE_SIZE,
      offset: deadLetterOffset,
    }),
    placeholderData: keepPreviousData,
  })
  const jobs = listQuery.data?.items ?? []
  const currentJobIds = new Set(jobs.map((job) => job.id))
  const selectedIds = Array.from(selected).filter((id) => currentJobIds.has(id))

  const resetSelection = () => setSelected(new Set())

  const onActionError = (error: unknown) => {
    setActionError(
      // The only 409 of the queue actions; the server says it in English.
      isAxiosError(error) && error.response?.status === 409
        ? t("admin:notifications.errors.staleSelection")
        : getErrorMessage(error, t("admin:notifications.errors.action"))
    )
  }

  const retryMutation = useMutation({
    mutationFn: async (jobIds: string[]) => {
      await retryDeadLetterJobs(jobIds)
    },
    onMutate: () => {
      setActionError(null)
    },
    onSuccess: () => {
      resetSelection()
      void queryClient.invalidateQueries({ queryKey: adminDeadLetterQueueQueryKey })
    },
    onError: onActionError,
  })

  const purgeMutation = useMutation({
    mutationFn: async (jobIds: string[]) => {
      await purgeDeadLetterJobs(jobIds)
    },
    onMutate: () => {
      setActionError(null)
    },
    onSuccess: () => {
      resetSelection()
      void queryClient.invalidateQueries({ queryKey: adminDeadLetterQueueQueryKey })
    },
    onError: onActionError,
    onSettled: () => {
      setPurgeConfirmationIds(null)
      purgeConfirmationLock.current = false
    },
  })

  const toggleSelect = (jobId: string) => {
    setActionError(null)
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(jobId)) {
        next.delete(jobId)
      } else {
        next.add(jobId)
      }
      return next
    })
  }

  const handleSelectAll = () => {
    const items = jobs
    setSelected((previous) => {
      if (items.every((item) => previous.has(item.id))) {
        return new Set()
      }
      return new Set(items.map((item) => item.id))
    })
  }

  const resetTopicFeedback = () => {
    setTopicsError(null)
    setTopicsMessage(null)
  }

  const handleLoadTopics = useCallback(async () => {
    const trimmed = topicsUserIdInput.trim()
    if (!trimmed) {
      setTopicsError(t("admin:notifications.topics.invalidId"))
      setTopicsData(null)
      return
    }
    resetTopicFeedback()
    setTopicsBusy(true)
    try {
      const data = await fetchAdminUserTopics(trimmed)
      setTopicsData(data)
      setTopicsState(buildTopicState(data.allowed_topics, data.topics))
      setTopicsMessage(
        t("admin:notifications.topics.loaded", {
          email: data.email,
          id: data.user_id,
        })
      )
    } catch (error) {
      setTopicsData(null)
      setTopicsError(getErrorMessage(error, t("admin:notifications.topics.loadError")))
    } finally {
      setTopicsBusy(false)
    }
  }, [buildTopicState, t, topicsUserIdInput])

  const handleTopicToggle = useCallback(
    (topic: string) => (_event: ChangeEvent<HTMLInputElement>, checked: boolean) => {
      const normalized = normalizeTopicKey(topic)
      setTopicsState((previous) => ({ ...previous, [normalized]: checked }))
    },
    []
  )

  const handleSaveTopics = useCallback(async () => {
    const currentTopics = topicsData!
    resetTopicFeedback()
    setTopicsBusy(true)
    try {
      const selectedTopics = currentTopics.allowed_topics.filter(
        (topic) => topicsState[normalizeTopicKey(topic)]
      )
      const updated = await updateAdminUserTopics(currentTopics.user_id, selectedTopics)
      setTopicsData(updated)
      setTopicsState(buildTopicState(updated.allowed_topics, updated.topics))
      setTopicsMessage(t("admin:notifications.topics.saved"))
    } catch (error) {
      setTopicsError(getErrorMessage(error, t("admin:notifications.topics.saveError")))
    } finally {
      setTopicsBusy(false)
    }
  }, [buildTopicState, t, topicsData, topicsState])

  const handleRetrySelected = () => {
    retryMutation.mutate(selectedIds)
  }

  const disablePurgeRequest = () =>
    retryMutation.isPending || purgeMutation.isPending || purgeConfirmationLock.current

  const handlePurgeSelected = () => {
    setPurgeConfirmationIds(selectedIds)
  }

  const handlePurgeRow = (jobId: string) => {
    setPurgeConfirmationIds([jobId])
  }

  const handleConfirmPurge = () => {
    if (!purgeConfirmationIds?.length || disablePurgeRequest()) return

    const idsToPurge = purgeConfirmationIds.filter((id) => currentJobIds.has(id))
    if (idsToPurge.length === 0) {
      setPurgeConfirmationIds(null)
      return
    }

    purgeConfirmationLock.current = true
    purgeMutation.mutate(idsToPurge)
  }

  // Also pending while the query waits for the persisted cache, before any request.
  const isLoading = listQuery.isPending
  const hasError = listQuery.isError
  const total = listQuery.data?.total ?? 0
  const pageCount = getAdminDeadLetterPageCount(total)
  const currentPage = Math.floor(deadLetterOffset / ADMIN_DEAD_LETTER_PAGE_SIZE) + 1
  const maxBrowsableJobs = ADMIN_DEAD_LETTER_MAX_OFFSET + ADMIN_DEAD_LETTER_PAGE_SIZE

  const canClampPage = listQuery.isSuccess && !listQuery.isPlaceholderData

  useEffect(() => {
    // Only current-page success can prove shrinkage; errors and the previous
    // page's placeholder do not provide an authoritative total.
    if (!canClampPage) return
    const lastOffset = Math.min(
      ADMIN_DEAD_LETTER_MAX_OFFSET,
      Math.max(0, (pageCount - 1) * ADMIN_DEAD_LETTER_PAGE_SIZE)
    )
    if (deadLetterOffset > lastOffset) setDeadLetterOffset(lastOffset)
  }, [canClampPage, deadLetterOffset, pageCount])

  const disableActions =
    listQuery.isFetching ||
    selectedIds.length === 0 ||
    retryMutation.isPending ||
    purgeMutation.isPending ||
    purgeConfirmationIds !== null

  const renderContent = () => {
    if (isLoading) {
      return (
        <div className="flex justify-center py-12">
          <CircularProgress />
        </div>
      )
    }

    if (hasError) {
      return (
        <Alert severity="error" className="mt-4">
          {getErrorMessage(listQuery.error, t("admin:notifications.errors.fetch"))}
        </Alert>
      )
    }

    if (!jobs.length) {
      return (
        <Alert severity="info" className="mt-4">
          {t("admin:notifications.empty")}
        </Alert>
      )
    }

    const allSelected = jobs.every((job) => selected.has(job.id))
    const tableLabel = t("admin:notifications.table.aria") ?? "Dead-letter queue"

    return (
      <div className="mt-4 overflow-hidden rounded-xl border border-border-subtle bg-surface">
        <AdminTableScroll label={tableLabel}>
          <table className="w-full text-left border-collapse" aria-label={tableLabel}>
            <thead>
              <tr className="border-b border-border-subtle">
                <th scope="col" className="px-4 py-3">
                  <label className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center">
                    <input
                      type="checkbox"
                      className={checkboxClassName}
                      checked={allSelected}
                      disabled={listQuery.isFetching}
                      onChange={handleSelectAll}
                      aria-label={t("admin:notifications.table.selectAll") ?? "Select all"}
                    />
                  </label>
                </th>
                <th scope="col" className={tableHeaderClassName}>
                  {t("admin:notifications.table.columns.kind")}
                </th>
                <th scope="col" className={tableHeaderClassName}>
                  {t("admin:notifications.table.columns.record")}
                </th>
                <th scope="col" className={tableHeaderClassName}>
                  {t("admin:notifications.table.columns.locale")}
                </th>
                <th scope="col" className={tableHeaderClassName}>
                  {t("admin:notifications.table.columns.enqueued")}
                </th>
                <th scope="col" className={tableHeaderClassName}>
                  {t("admin:notifications.table.columns.attempts")}
                </th>
                <th scope="col" className={tableHeaderClassName}>
                  {t("admin:notifications.table.columns.lastError")}
                </th>
                <th scope="col" className={cn(tableHeaderClassName, "text-right")}>
                  {t("admin:notifications.table.columns.actions")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {jobs.map((job) => {
                const isSelected = selected.has(job.id)
                // The API reports every failure with one fixed English phrase.
                const lastError =
                  job.last_error === "Delivery failed"
                    ? t("admin:notifications.table.deliveryFailed")
                    : job.last_error
                return (
                  <tr
                    key={job.id}
                    className={cn(
                      "transition-colors hover:bg-surface-hover",
                      isSelected && "bg-brand/[calc(var(--opacity-subtle)*100%)]"
                    )}
                  >
                    <td className="px-4 py-3">
                      <label className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center">
                        <input
                          type="checkbox"
                          className={checkboxClassName}
                          checked={isSelected}
                          disabled={listQuery.isFetching}
                          onChange={() => toggleSelect(job.id)}
                          aria-label={
                            t("admin:notifications.table.selectRow", { id: job.id }) ?? "Select"
                          }
                        />
                      </label>
                    </td>
                    <td className="px-4 py-3 text-sm text-text-primary">
                      {formatJobKind(job.kind, t)}
                    </td>
                    <td className="max-w-(--w-label-sm) truncate px-4 py-3 font-mono text-sm text-text-primary">
                      {job.record_id}
                    </td>
                    <td className="px-4 py-3 text-sm text-text-secondary">
                      {job.locale ?? t("admin:notifications.table.localeFallback")}
                    </td>
                    <td className="px-4 py-3 text-sm text-text-secondary whitespace-nowrap">
                      {formatCampusDate(
                        job.enqueued_at,
                        { dateStyle: "medium", timeStyle: "short", hourCycle: "h23" },
                        localeCode,
                        timeZone
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm font-medium tabular-nums text-text-primary">
                      {job.attempts}
                    </td>
                    <td className="max-w-(--w-label-md) px-4 py-3 text-sm text-text-secondary">
                      <span className="block max-w-(--w-label-sm) truncate" title={lastError ?? ""}>
                        {lastError ?? t("admin:notifications.table.noError")}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => retryMutation.mutate([job.id])}
                          disabled={
                            listQuery.isFetching ||
                            retryMutation.isPending ||
                            purgeMutation.isPending ||
                            purgeConfirmationIds !== null
                          }
                          className={cn(
                            rowActionClassName,
                            "text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-brand"
                          )}
                          title={t("admin:notifications.actions.retry")}
                          aria-label={t("admin:notifications.actions.retry")}
                        >
                          <RotateCcw className="h-4 w-4" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePurgeRow(job.id)}
                          disabled={
                            listQuery.isFetching ||
                            retryMutation.isPending ||
                            purgeMutation.isPending ||
                            purgeConfirmationIds !== null
                          }
                          className={cn(
                            rowActionClassName,
                            "text-error-text hover:bg-error-bg focus-visible:ring-error-text"
                          )}
                          title={t("admin:notifications.actions.purge")}
                          aria-label={t("admin:notifications.actions.purge")}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </AdminTableScroll>
      </div>
    )
  }

  return (
    <div className="w-full pb-12">
      <PageFadeIn>
        <div className="mx-auto max-w-(--layout-max-wide) px-fluid-x py-(--fluid-py)">
          <div className="mb-6 flex flex-col gap-1">
            <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
              {t("admin:notifications.title")}
            </h1>
            <p className="text-sm text-text-secondary">{t("admin:notifications.subtitle")}</p>
          </div>

          <SectionCard className="gap-0">
            <h2 className="mb-1 text-base font-semibold tracking-tight text-text-primary">
              {t("admin:notifications.topics.title")}
            </h2>
            <p className="mb-6 text-sm text-text-secondary">
              {t("admin:notifications.topics.description")}
            </p>

            <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
              <TextField
                label={t("admin:notifications.topics.userIdLabel")}
                value={topicsUserIdInput}
                onChange={(event) => {
                  setTopicsUserIdInput(event.target.value)
                  resetTopicFeedback()
                }}
                disabled={topicsBusy}
                // Full width in the stacked mobile column, like the button below it.
                fullWidth
                className="sm:min-w-(--min-w-filter)"
              />
              <Button
                onClick={handleLoadTopics}
                disabled={topicsBusy}
                className="sm:min-w-(--min-w-btn)"
              >
                {topicsBusy ? (
                  <span className="inline-flex items-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>{t("common:loading")}</span>
                  </span>
                ) : (
                  t("admin:notifications.topics.load")
                )}
              </Button>
            </div>

            {topicsError && (
              <Alert severity="error" className="mt-4">
                {topicsError}
              </Alert>
            )}
            <StatusMessage message={topicsMessage} className="mt-4" />

            {topicsData && (
              <div className="mt-8 space-y-6">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-text-primary">
                    {t("admin:notifications.topics.userSummary", {
                      email: topicsData.email,
                      id: topicsData.user_id,
                    })}
                  </h3>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {topicsData.allowed_topics.length === 0 ? (
                    <p className="text-sm text-text-secondary">
                      {t("admin:notifications.topics.empty")}
                    </p>
                  ) : (
                    topicsData.allowed_topics.map((topic) => {
                      const normalized = normalizeTopicKey(topic)
                      const canonicalTopic = normalizeNotificationTopic(normalized)
                      const labelKey = canonicalTopic
                        ? NOTIFICATION_TOPIC_LABEL_KEYS[canonicalTopic]
                        : normalized
                      const translationKey = `notifications:topics.${labelKey}`
                      const label = t(translationKey)
                      const resolvedLabel = label === translationKey ? topic : (label as string)
                      return (
                        <label
                          key={topic}
                          htmlFor={`topic-${normalized}`}
                          className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-border-subtle bg-surface px-4 py-2 transition-colors hover:bg-surface-hover"
                        >
                          <input
                            type="checkbox"
                            id={`topic-${normalized}`}
                            checked={Boolean(topicsState[normalized])}
                            onChange={(e) =>
                              handleTopicToggle(topic)(
                                {} as ChangeEvent<HTMLInputElement>,
                                e.target.checked
                              )
                            }
                            disabled={topicsBusy}
                            className={checkboxClassName}
                          />
                          <span className="text-sm font-medium text-text-primary leading-none select-none">
                            {resolvedLabel}
                          </span>
                        </label>
                      )
                    })
                  )}
                </div>

                <Button
                  onClick={handleSaveTopics}
                  disabled={topicsBusy || !topicsData.allowed_topics.length}
                  aria-label={topicsBusy ? t("admin:notifications.topics.save") : undefined}
                  aria-busy={topicsBusy || undefined}
                  className="min-w-36"
                >
                  {topicsBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    t("admin:notifications.topics.save")
                  )}
                </Button>
              </div>
            )}
          </SectionCard>

          <div className="mt-6">
            <ReleaseAnnouncementCard />
          </div>

          <SectionCard className="mt-6 gap-0">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-base font-semibold tracking-tight text-text-primary">
                  {t("admin:notifications.total", { count: total })}
                </h2>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  onClick={handleRetrySelected}
                  disabled={disableActions}
                  variant="outline"
                  className="flex-1 sm:flex-initial"
                  // The icon slot keeps the icon on the label's line.
                  leadingIcon={<RotateCcw className="h-4 w-4" aria-hidden="true" />}
                >
                  {t("admin:notifications.actions.retrySelected")}
                </Button>
                <Button
                  onClick={handlePurgeSelected}
                  disabled={disableActions}
                  variant="outline"
                  className="flex-1 text-error-text hover:bg-error-bg sm:flex-initial"
                  leadingIcon={<Trash2 className="h-4 w-4" aria-hidden="true" />}
                >
                  {t("admin:notifications.actions.purgeSelected")}
                </Button>
              </div>
            </div>

            {actionError && (
              <Alert severity="error" className="mt-4">
                {actionError}
              </Alert>
            )}

            {total > maxBrowsableJobs && (
              <Alert severity="warning" className="mt-4">
                {t("admin:notifications.paginationLimitReached", {
                  available: maxBrowsableJobs,
                  total,
                })}
              </Alert>
            )}
            {renderContent()}
            {total > ADMIN_DEAD_LETTER_PAGE_SIZE && (
              <div className="mt-4 flex items-center justify-between gap-3">
                <span aria-live="polite" className="text-sm text-text-secondary">
                  {t("common:pagination.pageOf", { current: currentPage, total: pageCount })}
                </span>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSelected(new Set())
                      setDeadLetterOffset((offset) =>
                        Math.max(0, offset - ADMIN_DEAD_LETTER_PAGE_SIZE)
                      )
                    }}
                    disabled={deadLetterOffset === 0 || listQuery.isFetching}
                  >
                    {t("common:pagination.prevPage")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSelected(new Set())
                      setDeadLetterOffset((offset) =>
                        Math.min(ADMIN_DEAD_LETTER_MAX_OFFSET, offset + ADMIN_DEAD_LETTER_PAGE_SIZE)
                      )
                    }}
                    disabled={
                      !hasNextAdminDeadLetterPage(deadLetterOffset, jobs.length, total) ||
                      listQuery.isFetching
                    }
                  >
                    {t("common:pagination.nextPage")}
                  </Button>
                </div>
              </div>
            )}
          </SectionCard>
        </div>
      </PageFadeIn>
      <ConfirmDialog
        open={purgeConfirmationIds !== null}
        title={t("admin:notifications.confirmPurge.title")}
        message={t("admin:notifications.confirmPurge.message")}
        confirmText={t("admin:notifications.actions.purge")}
        cancelText={t("common:buttons.cancel")}
        variant="danger"
        onConfirm={handleConfirmPurge}
        onCancel={() => setPurgeConfirmationIds(null)}
        isLoading={purgeMutation.isPending}
      />
    </div>
  )
}
