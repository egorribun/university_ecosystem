import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { resolveAuthErrorMessage } from "@/hooks/auth/useLoginFlow"
import { useConfirmedIdentityPending } from "@/hooks/useConfirmedIdentityPending"

import { useSessionManagement } from "./hooks"
import { SessionsSection } from "./sections"
import type { SetSnackbar } from "./types"

interface SettingsSessionsProps {
  setSnackbar: SetSnackbar
  openStepUpFor: (action: () => Promise<void>) => void
  isActive: boolean
}

export function SettingsSessions({ setSnackbar, openStepUpFor, isActive }: SettingsSessionsProps) {
  const { t } = useTranslation(["settings"])
  const identityPending = useConfirmedIdentityPending()
  const {
    sessions,
    sortedSessions,
    sessionsFetching,
    sessionsIsError,
    sessionsError,
    handleRevokeSession,
    handleRevokeAllSessions,
    revokeSessionBusy,
    revokeAllSessionsBusy,
    formatSessionTimestamp,
  } = useSessionManagement({ setSnackbar, tabActive: isActive, openStepUpFor })

  const sessionsErrorMessage = useMemo(
    () =>
      sessionsIsError ? resolveAuthErrorMessage(sessionsError, t("settings:sessions.error")) : null,
    [sessionsIsError, sessionsError, t]
  )

  return (
    <div className="flex w-full flex-col gap-5 sm:gap-6 xl:max-w-(--layout-max-page) animate-fade-in delay-200">
      <SessionsSection
        setSnackbar={setSnackbar}
        sessions={sessions}
        sortedSessions={sortedSessions}
        sessionsFetching={sessionsFetching}
        sessionsErrorMessage={sessionsErrorMessage}
        revokeAllPending={revokeAllSessionsBusy}
        revokeSessionPending={revokeSessionBusy}
        identityPending={identityPending}
        onRevokeSession={handleRevokeSession}
        onRevokeAllSessions={handleRevokeAllSessions}
        formatSessionTimestamp={formatSessionTimestamp}
      />
    </div>
  )
}
