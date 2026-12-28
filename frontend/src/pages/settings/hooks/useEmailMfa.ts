import { useProfileSessionGuard } from "@/hooks/useProfileSessionGuard"
import { useSessionProfileRefresh } from "./useSessionProfileRefresh"
import { useCallback, useState, useEffect } from "react"
import { useTranslation } from "react-i18next"

import {
  disableEmailMfa,
  resendEmailMfaChallenge,
  startEmailMfaEnablement,
  startEmailVerification,
  verifyMfaChallenge,
} from "@/api/mfa"
import { isAlreadySignedOutResponse } from "@/api/signedOutResponse"
import { useAuth } from "@/contexts/AuthContext"
import type { MfaMethodChallenge } from "@/types/Mfa"
import { extractApiError } from "@/utils/error"
import type { SetSnackbar } from "@/pages/settings/types"

interface UseEmailMfaOptions {
  setSnackbar: SetSnackbar
  openStepUpFor: (action: () => Promise<void>) => void
}

type EmailMfaMode = "verification" | "enablement"

export function useEmailMfa({ setSnackbar, openStepUpFor }: UseEmailMfaOptions) {
  const { t } = useTranslation(["settings", "common"])
  const { user, endExpiredSession } = useAuth()
  const captureOperation = useProfileSessionGuard()
  const refreshUser = useSessionProfileRefresh()
  const [emailChallenge, setEmailChallenge] = useState<MfaMethodChallenge | null>(null)
  const [emailMode, setEmailMode] = useState<EmailMfaMode | null>(null)
  const [emailMfaBusy, setEmailMfaBusy] = useState(false)
  const [emailMfaError, setEmailMfaError] = useState<string | null>(null)

  useEffect(() => {
    setEmailChallenge(null)
    setEmailMfaBusy(false)
    setEmailMfaError(null)
  }, [captureOperation])

  const clearEmailMfaError = useCallback(() => setEmailMfaError(null), [])

  const resolveMessage = useCallback(
    (error: unknown, fallbackKey: string) => {
      const apiError = extractApiError(error)
      return apiError.status ? apiError.message : t(fallbackKey)
    },
    [t]
  )

  const handleStartEmailMfa = useCallback(
    async (options?: { skipStepUp?: boolean }) => {
      const isCurrent = captureOperation()
      if (emailMfaBusy || !isCurrent()) return
      setEmailMfaBusy(true)
      setEmailMfaError(null)
      try {
        const mode: EmailMfaMode = user?.email_verified_at ? "enablement" : "verification"
        const challenge =
          mode === "enablement" ? await startEmailMfaEnablement() : await startEmailVerification()
        if (!isCurrent()) return
        setEmailMode(mode)
        setEmailChallenge(challenge)
      } catch (error) {
        if (!isCurrent()) return
        const apiError = extractApiError(error)
        if (!options?.skipStepUp && apiError.status === 428) {
          openStepUpFor(async () => {
            if (isCurrent()) await handleStartEmailMfa({ skipStepUp: true })
          })
          return
        }
        const message = resolveMessage(error, "settings:security.snackbar.emailMfaStartFailed")
        setEmailMfaError(message)
        setSnackbar({ text: message, severity: "error" })
      } finally {
        if (isCurrent()) setEmailMfaBusy(false)
      }
    },
    [
      captureOperation,
      emailMfaBusy,
      openStepUpFor,
      resolveMessage,
      setSnackbar,
      user?.email_verified_at,
    ]
  )

  const handleConfirmEmailMfa = useCallback(
    async (code: string) => {
      const isCurrent = captureOperation()
      if (!emailChallenge || emailMfaBusy || !isCurrent()) return
      setEmailMfaBusy(true)
      setEmailMfaError(null)
      try {
        await verifyMfaChallenge({
          method: "email_otp",
          code,
          challenge_token: emailChallenge.challenge_token,
        })
        if (!isCurrent()) return
        setEmailChallenge(null)
        const refreshedUser = await refreshUser(isCurrent).catch(() => null)
        if (!isCurrent()) return
        if (!refreshedUser) {
          setSnackbar({
            text: t("settings:security.snackbar.emailMfaSavedRefreshFailed"),
            severity: "warning",
          })
          return
        }
        setSnackbar({
          text: t(
            emailMode === "verification"
              ? "settings:security.snackbar.emailVerified"
              : "settings:security.snackbar.emailMfaEnabled"
          ),
          severity: "success",
        })
      } catch (error) {
        if (!isCurrent()) return
        if (isAlreadySignedOutResponse(error)) {
          endExpiredSession()
          return
        }
        setEmailMfaError(resolveMessage(error, "settings:security.snackbar.emailMfaConfirmFailed"))
      } finally {
        if (isCurrent()) setEmailMfaBusy(false)
      }
    },
    [
      captureOperation,
      emailChallenge,
      emailMfaBusy,
      emailMode,
      endExpiredSession,
      refreshUser,
      resolveMessage,
      setSnackbar,
      t,
    ]
  )

  const handleResendEmailMfa = useCallback(async () => {
    const isCurrent = captureOperation()
    if (!emailChallenge || emailMfaBusy || !isCurrent()) return
    setEmailMfaBusy(true)
    setEmailMfaError(null)
    try {
      const rotated = await resendEmailMfaChallenge(emailChallenge.challenge_token)
      if (!isCurrent()) return
      setEmailChallenge(rotated)
      setSnackbar({ text: t("settings:security.snackbar.emailMfaResent"), severity: "success" })
    } catch (error) {
      if (!isCurrent()) return
      if (isAlreadySignedOutResponse(error)) {
        endExpiredSession()
        return
      }
      const message = resolveMessage(error, "settings:security.snackbar.emailMfaResendFailed")
      setEmailMfaError(message)
      setSnackbar({ text: message, severity: "error" })
    } finally {
      if (isCurrent()) setEmailMfaBusy(false)
    }
  }, [
    captureOperation,
    emailChallenge,
    emailMfaBusy,
    endExpiredSession,
    resolveMessage,
    setSnackbar,
    t,
  ])

  const handleCancelEmailMfa = useCallback(() => {
    setEmailChallenge(null)
    setEmailMfaError(null)
  }, [])

  const handleDisableEmailMfa = useCallback(() => {
    if (emailMfaBusy) return
    const isCurrent = captureOperation()
    if (!isCurrent()) return
    openStepUpFor(async () => {
      if (!isCurrent()) return
      setEmailMfaBusy(true)
      try {
        await disableEmailMfa()
        const refreshedUser = await refreshUser(isCurrent).catch(() => null)
        if (!isCurrent()) return
        if (!refreshedUser) {
          setSnackbar({
            text: t("settings:security.snackbar.emailMfaSavedRefreshFailed"),
            severity: "warning",
          })
          return
        }
        setSnackbar({
          text: t("settings:security.snackbar.emailMfaDisabled"),
          severity: "success",
        })
      } catch (error) {
        if (!isCurrent()) return
        setSnackbar({
          text: resolveMessage(error, "settings:security.snackbar.emailMfaDisableFailed"),
          severity: "error",
        })
      } finally {
        if (isCurrent()) setEmailMfaBusy(false)
      }
    })
  }, [captureOperation, emailMfaBusy, openStepUpFor, refreshUser, resolveMessage, setSnackbar, t])

  return {
    emailChallenge,
    emailMfaBusy,
    emailMfaError,
    emailMfaEnabled: Boolean(user?.email_mfa_enabled_at),
    emailVerified: Boolean(user?.email_verified_at),
    handleStartEmailMfa,
    handleConfirmEmailMfa,
    handleResendEmailMfa,
    handleCancelEmailMfa,
    handleDisableEmailMfa,
    clearEmailMfaError,
  } as const
}
