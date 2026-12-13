import { useProfileSessionGuard } from "@/hooks/useProfileSessionGuard"
import { useSessionProfileRefresh } from "./useSessionProfileRefresh"
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"

import { generateRecoveryCodes } from "@/api/mfa"
import { useAuth } from "@/contexts/AuthContext"
import { extractApiError } from "@/utils/error"
import type { SetSnackbar } from "@/pages/settings/types"

interface UseRecoveryCodesOptions {
  setSnackbar: SetSnackbar
  openStepUpFor: (action: () => Promise<void>) => void
}

export function useRecoveryCodes({ setSnackbar, openStepUpFor }: UseRecoveryCodesOptions) {
  const { t } = useTranslation(["settings"])
  const { user } = useAuth()
  const captureOperation = useProfileSessionGuard()
  const refreshUser = useSessionProfileRefresh()
  // The server returns the plain codes once; they are held in memory only.
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null)
  const [recoveryBusy, setRecoveryBusy] = useState(false)
  const [recoveryError, setRecoveryError] = useState<string | null>(null)

  useEffect(() => {
    setRecoveryCodes(null)
    setRecoveryBusy(false)
    setRecoveryError(null)
  }, [captureOperation])

  const handleGenerateRecoveryCodes = useCallback(
    async (options?: { skipStepUp?: boolean }) => {
      const isCurrent = captureOperation()
      if (recoveryBusy || !isCurrent()) return
      setRecoveryBusy(true)
      setRecoveryError(null)
      try {
        const { codes } = await generateRecoveryCodes()
        if (!isCurrent()) return
        setRecoveryCodes(codes)
        // The profile carries the count of unused codes.
        const refreshedUser = await refreshUser(isCurrent).catch(() => null)
        if (!isCurrent()) return
        setSnackbar(
          refreshedUser
            ? { text: t("settings:security.recovery.snackbar.generated"), severity: "success" }
            : {
                text: t("settings:security.recovery.snackbar.generatedRefreshFailed"),
                severity: "warning",
              }
        )
      } catch (error) {
        if (!isCurrent()) return
        const apiError = extractApiError(error)
        if (!options?.skipStepUp && apiError.status === 428) {
          openStepUpFor(async () => {
            if (isCurrent()) await handleGenerateRecoveryCodes({ skipStepUp: true })
          })
          return
        }
        const message = apiError.status
          ? apiError.message
          : t("settings:security.recovery.snackbar.generateFailed")
        setRecoveryError(message)
        setSnackbar({ text: message, severity: "error" })
      } finally {
        if (isCurrent()) setRecoveryBusy(false)
      }
    },
    [captureOperation, openStepUpFor, recoveryBusy, refreshUser, setSnackbar, t]
  )

  const handleDismissRecoveryCodes = useCallback(() => setRecoveryCodes(null), [])

  return {
    recoveryCodes,
    recoveryBusy,
    recoveryError,
    recoveryCodesLeft: user?.recovery_codes_left ?? 0,
    handleGenerateRecoveryCodes,
    handleDismissRecoveryCodes,
  } as const
}
