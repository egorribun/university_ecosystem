import { useCallback, useEffect, useRef, useState } from "react"
import type { ChangeEvent } from "react"
import { isAxiosError } from "axios"
import { useTranslation } from "react-i18next"
import { Loader2 } from "lucide-react"
import { Alert, Button, TextField, SectionCard, StatusMessage } from "@/components/settings"

import { fetchAdminUserTopics, updateAdminUserTopics } from "@/api/notifications"
import PageFadeIn from "@/components/motion/PageFadeIn"
import { ReleaseAnnouncementCard } from "./components/ReleaseAnnouncementCard"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { NOTIFICATION_TOPIC_LABEL_KEYS, normalizeNotificationTopic } from "@/notifications/contract"
import { captureSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"

function getErrorMessage(error: unknown, fallback: string): string {
  if (isAxiosError(error)) {
    const detail = (error.response?.data as { detail?: unknown } | undefined)?.detail
    if (typeof detail === "string" && detail) return detail
    if (detail && typeof detail === "object") {
      const message = (detail as { message?: unknown }).message
      if (typeof message === "string" && message) return message
    }
  }
  return fallback
}

const normalizeTopicKey = (value: string): string => value.trim().toLowerCase()

const checkboxClassName =
  "h-4 w-4 rounded border-border-strong bg-surface text-brand accent-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2"

/**
 * AdminNotificationsFeature — orchestrator for admin user push topics and
 * platform release announcements.
 *
 * The page wrapper owns <Layout><FeatureErrorBoundary>; the feature owns
 * content and state for loading/updating user push topics and renders
 * <ReleaseAnnouncementCard />.
 */
export function AdminNotificationsFeature() {
  const actingUserId = useAuthStore((s) => s.user?.id ?? null)
  const [sessionEpoch, sessionGeneration] = useSessionIdentity()
  const ownerScope = `${actingUserId ?? "none"}:${sessionEpoch}:${sessionGeneration}`
  return <AdminNotificationsFeatureContent key={ownerScope} />
}

function AdminNotificationsFeatureContent() {
  const { t } = useTranslation(["admin", "common"])
  const [topicsUserIdInput, setTopicsUserIdInput] = useState("")
  const [topicsData, setTopicsData] = useState<Awaited<
    ReturnType<typeof fetchAdminUserTopics>
  > | null>(null)
  const [topicsState, setTopicsState] = useState<Record<string, boolean>>({})
  const [topicsMessage, setTopicsMessage] = useState<string | null>(null)
  const [topicsError, setTopicsError] = useState<string | null>(null)
  const [topicsBusy, setTopicsBusy] = useState(false)
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      inFlightRef.current = false
    }
  }, [])

  const isCurrent = (ownsSession: () => boolean) => mountedRef.current && ownsSession()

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

  const resetTopicFeedback = () => {
    setTopicsError(null)
    setTopicsMessage(null)
  }

  const handleLoadTopics = useCallback(async () => {
    if (inFlightRef.current) return
    const trimmed = topicsUserIdInput.trim()
    if (!trimmed) {
      setTopicsError(t("admin:notifications.topics.invalidId"))
      setTopicsData(null)
      return
    }
    const ownsSession = captureSessionEpoch()
    inFlightRef.current = true
    resetTopicFeedback()
    setTopicsBusy(true)
    try {
      const data = await fetchAdminUserTopics(trimmed)
      if (!isCurrent(ownsSession)) return
      setTopicsData(data)
      setTopicsState(buildTopicState(data.allowed_topics, data.topics))
      setTopicsMessage(
        t("admin:notifications.topics.loaded", {
          email: data.email,
          id: data.user_id,
        })
      )
    } catch (error) {
      if (!isCurrent(ownsSession)) return
      setTopicsData(null)
      setTopicsError(getErrorMessage(error, t("admin:notifications.topics.loadError")))
    } finally {
      if (isCurrent(ownsSession)) {
        inFlightRef.current = false
        setTopicsBusy(false)
      }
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
    if (inFlightRef.current) return
    const currentTopics = topicsData!
    const ownsSession = captureSessionEpoch()
    inFlightRef.current = true
    resetTopicFeedback()
    setTopicsBusy(true)
    try {
      const selectedTopics = currentTopics.allowed_topics.filter(
        (topic) => topicsState[normalizeTopicKey(topic)]
      )
      const updated = await updateAdminUserTopics(currentTopics.user_id, selectedTopics)
      if (!isCurrent(ownsSession)) return
      setTopicsData(updated)
      setTopicsState(buildTopicState(updated.allowed_topics, updated.topics))
      setTopicsMessage(t("admin:notifications.topics.saved"))
    } catch (error) {
      if (!isCurrent(ownsSession)) return
      setTopicsError(getErrorMessage(error, t("admin:notifications.topics.saveError")))
    } finally {
      if (isCurrent(ownsSession)) {
        inFlightRef.current = false
        setTopicsBusy(false)
      }
    }
  }, [buildTopicState, t, topicsData, topicsState])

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
        </div>
      </PageFadeIn>
    </div>
  )
}
