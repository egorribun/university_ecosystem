import { useCallback, type ChangeEvent } from "react"
import { useTranslation } from "react-i18next"
import { Bell } from "lucide-react"

import { usePushPreferences } from "@/hooks/usePushPreferences"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { useAuthStore } from "@/stores/useAuthStore"

import {
  Alert,
  Button,
  TextField,
  SwitchControl,
  SectionCard,
  SectionTitle,
  SectionSubtitle,
  AccordionSection,
} from "@/components/settings"

import type { SettingsSectionProps } from "@/pages/settings/types"

interface NotificationsSectionProps extends SettingsSectionProps {
  dndEnabled: boolean
  dndStart: string
  dndEnd: string
  dndSaving: boolean
  dndToggleDisabled?: boolean
  onDndToggle: (event: ChangeEvent<HTMLInputElement>, checked: boolean) => void
  onDndStartChange: (event: ChangeEvent<HTMLInputElement>) => void
  onDndStartBlur: (event: React.FocusEvent<HTMLInputElement>) => void
  onDndEndChange: (event: ChangeEvent<HTMLInputElement>) => void
  onDndEndBlur: (event: React.FocusEvent<HTMLInputElement>) => void
}

export function NotificationsSection({
  setSnackbar,
  dndEnabled,
  dndStart,
  dndEnd,
  dndSaving,
  dndToggleDisabled,
  onDndToggle,
  onDndStartChange,
  onDndStartBlur,
  onDndEndChange,
  onDndEndBlur,
}: NotificationsSectionProps) {
  const { t } = useTranslation(["settings", "notifications", "common"])
  const confirmedUserId = useAuthStore(getConfirmedUserId)

  const {
    pushSupported,
    notificationPermission,
    notificationsEnabled,
    pushBusy,
    pushConnectStatus,
    pushInitializing,
    permissionText,
    enableNotifications,
    disableNotifications,
    topicKeys,
    topicState,
    topicLabels,
    topicsReady,
    topicsError,
    topicsFetching,
    refetchTopics,
    handleTopicToggle,
  } = usePushPreferences({ onNotify: setSnackbar })

  const handleNotificationsToggle = useCallback(
    (_: ChangeEvent<HTMLInputElement>, checked: boolean) => {
      if (
        pushBusy ||
        pushInitializing ||
        !confirmedUserId ||
        getConfirmedUserId(useAuthStore.getState()) !== confirmedUserId
      )
        return
      if (checked) void enableNotifications()
      else void disableNotifications()
    },
    [confirmedUserId, disableNotifications, enableNotifications, pushBusy, pushInitializing]
  )

  const permissionDenied = notificationPermission === "denied"
  const connectText =
    pushConnectStatus === "connecting"
      ? t("settings:notifications.connect.connecting")
      : pushConnectStatus === "retrying"
        ? t("settings:notifications.connect.retrying")
        : null

  return (
    <SectionCard component="section">
      <div className="flex flex-col gap-2 mb-4">
        <SectionTitle variant="subtitle1">{t("settings:notifications.title")}</SectionTitle>
        <SectionSubtitle variant="body2">{t("settings:notifications.subtitle")}</SectionSubtitle>
      </div>

      <AccordionSection
        title={t("settings:notifications.push.title")}
        subtitle={t("settings:notifications.push.subtitle")}
      >
        <div className="flex flex-col gap-4">
          {pushInitializing ? (
            <div className="flex items-center gap-2 py-2">
              <div className="animate-pulse w-4 h-4 rounded-full bg-(--border-strong)" />
              <span className="text-sm text-text-secondary">
                {t("settings:notifications.loading")}
              </span>
            </div>
          ) : (
            <>
              {!pushSupported ? (
                <p className="text-sm text-text-secondary">
                  {t("settings:notifications.notSupported")}
                </p>
              ) : permissionDenied ? (
                <div className="flex flex-col gap-2">
                  <div className="flex items-start gap-2.5">
                    <Bell className="w-5 h-5 shrink-0 text-warning-text" />
                    <div className="flex flex-col gap-1">
                      <p className="text-sm font-semibold text-text-secondary">
                        {t("settings:notifications.status", { status: permissionText })}
                      </p>
                      {/* Only the browser can lift the block, so say where to do it. */}
                      <p className="text-sm text-text-secondary">
                        {t("settings:notifications.blocked.description")}
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col">
                  <label className="m-0 flex h-11 items-center gap-2.5 cursor-pointer">
                    <SwitchControl
                      checked={notificationsEnabled}
                      onChange={handleNotificationsToggle}
                      disabled={pushBusy || pushInitializing || !confirmedUserId}
                      aria-label={t("settings:notifications.toggles.notifications.aria")}
                    />
                    <span className="font-semibold text-text-primary">
                      {t("settings:notifications.toggles.notifications.label")}
                    </span>
                  </label>
                  {/* The switch stays on and disabled while the browser registers with its
                      push service; this line says why. The region is always mounted so
                      screen readers announce its text when it appears. */}
                  <div role="status" className="text-sm text-text-secondary">
                    {connectText ? (
                      <span className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-(--border-strong) motion-reduce:animate-none"
                        />
                        {connectText}
                      </span>
                    ) : null}
                  </div>
                </div>
              )}

              <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
                <legend className="mb-1 font-semibold text-text-primary">
                  {t("settings:notifications.topics.legend")}
                </legend>
                <p className="text-sm text-text-secondary">
                  {t("settings:notifications.topics.hint")}
                </p>
                <p className="text-sm text-text-secondary">
                  {t("settings:notifications.topics.disabledHint")}
                </p>
                {topicsFetching ? (
                  <p role="status" className="text-sm text-text-secondary">
                    {t("settings:notifications.loading")}
                  </p>
                ) : topicsError ? (
                  <div className="flex flex-col gap-2">
                    <Alert severity="error">{t("settings:notifications.topics.loadError")}</Alert>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void refetchTopics({ cancelRefetch: false })}
                    >
                      {t("common:statuses.tryAgain")}
                    </Button>
                  </div>
                ) : null}
                {topicKeys.map((topic) => (
                  <label
                    key={topic}
                    className="m-0 flex min-h-(--min-h-touch) items-center gap-2.5 cursor-pointer"
                  >
                    <SwitchControl
                      checked={topicState[topic]}
                      onChange={handleTopicToggle(topic)}
                      disabled={pushBusy || pushInitializing || !topicsReady}
                      aria-label={topicLabels[topic]}
                    />
                    <span className="text-text-primary">{topicLabels[topic]}</span>
                  </label>
                ))}
              </fieldset>
            </>
          )}

          <label className="m-0 flex min-h-(--min-h-touch) items-center gap-2.5 cursor-pointer">
            <SwitchControl
              checked={dndEnabled}
              onChange={onDndToggle}
              disabled={(dndToggleDisabled ?? dndSaving) || !confirmedUserId}
              aria-label={t("settings:notifications.toggles.dnd.aria")}
            />
            <span className="font-semibold text-text-primary">
              {t("settings:notifications.toggles.dnd.label")}
            </span>
          </label>

          {/* The time pickers keep their compact width instead of filling the row. */}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <TextField
              type="time"
              label={t("settings:dnd.start")}
              value={dndStart}
              onChange={onDndStartChange}
              onBlur={onDndStartBlur}
              disabled={!dndEnabled || dndSaving || !confirmedUserId}
              size="sm"
              fullWidth={false}
            />
            <TextField
              type="time"
              label={t("settings:dnd.end")}
              value={dndEnd}
              onChange={onDndEndChange}
              onBlur={onDndEndBlur}
              disabled={!dndEnabled || dndSaving || !confirmedUserId}
              size="sm"
              fullWidth={false}
            />
          </div>
        </div>
      </AccordionSection>
    </SectionCard>
  )
}
