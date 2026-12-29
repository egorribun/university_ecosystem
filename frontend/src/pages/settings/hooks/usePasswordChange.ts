import { useProfileSessionGuard } from "@/hooks/useProfileSessionGuard"
import { useState, useCallback, useMemo, useEffect } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { isAxiosError } from "axios"

import api from "@/api/client"
import { newPasswordIssue } from "@/features/auth/schemas"
import { describePasswordRejection } from "@/features/auth/serverErrors"
import type { SetSnackbar } from "@/pages/settings/types"

export interface UsePasswordChangeOptions {
  setSnackbar: SetSnackbar
  sessionsQueryKey: readonly unknown[]
  openStepUpFor?: (action: () => Promise<void>) => void
}

export interface UsePasswordChangeReturn {
  currentPasswordValue: string
  newPasswordValue: string
  confirmPasswordValue: string
  passwordBusy: boolean
  passwordError: string | null
  currentPasswordError: string | null
  isNewPasswordError: boolean
  confirmPasswordMessage: string | null
  setCurrentPasswordValue: (value: string) => void
  setNewPasswordValue: (value: string) => void
  setConfirmPasswordValue: (value: string) => void
  handlePasswordSubmit: (options?: { skipStepUp?: boolean }) => Promise<void>
}

const isStepUpError = (error: unknown): boolean =>
  isAxiosError(error) && error.response?.status === 428

export function usePasswordChange({
  setSnackbar,
  sessionsQueryKey,
  openStepUpFor,
}: UsePasswordChangeOptions): UsePasswordChangeReturn {
  const { t } = useTranslation(["settings"])
  const queryClient = useQueryClient()
  const captureOperation = useProfileSessionGuard()

  const [currentPasswordValue, setCurrentPasswordValue] = useState("")
  const [newPasswordValue, setNewPasswordValue] = useState("")
  const [confirmPasswordValue, setConfirmPasswordValue] = useState("")
  const [passwordBusy, setPasswordBusy] = useState(false)
  const [passwordError, setPasswordError] = useState<string | null>(null)
  // A broken policy rule and a server rejection of the new password belong to
  // the new-password field rather than the confirmation.
  const [passwordErrorOnNew, setPasswordErrorOnNew] = useState(false)
  const [currentPasswordError, setCurrentPasswordError] = useState<string | null>(null)

  useEffect(() => {
    setCurrentPasswordValue("")
    setNewPasswordValue("")
    setConfirmPasswordValue("")
    setPasswordBusy(false)
    setPasswordError(null)
    setPasswordErrorOnNew(false)
    setCurrentPasswordError(null)
  }, [captureOperation])

  const resolveDetailMessage = useCallback((error: unknown, fallback: string) => {
    if (isAxiosError(error)) {
      const detail = (error.response?.data as { detail?: unknown } | undefined)?.detail
      if (typeof detail === "string") return detail
      if (Array.isArray(detail)) {
        const combined = detail
          .map((item) =>
            item && typeof item === "object" && "msg" in item
              ? String((item as { msg?: unknown }).msg)
              : ""
          )
          .filter(Boolean)
          .join("; ")
        return combined || fallback
      }
    }
    return fallback
  }, [])

  const isNewPasswordError = useMemo(() => {
    if (!passwordError) return false
    return (
      passwordErrorOnNew ||
      [
        t("settings:security.password.errors.newRequired"),
        t("settings:security.password.errors.same"),
      ].includes(passwordError)
    )
  }, [passwordError, passwordErrorOnNew, t])

  const confirmPasswordMessage =
    passwordError !== null &&
    [
      t("settings:security.password.errors.confirmRequired"),
      t("settings:security.password.errors.mismatch"),
    ].includes(passwordError)
      ? passwordError
      : null

  const handlePasswordSubmit = useCallback(
    async (options?: { skipStepUp?: boolean }) => {
      const isCurrent = captureOperation()
      if (passwordBusy || !isCurrent()) return

      setCurrentPasswordError(null)
      setPasswordError(null)
      setPasswordErrorOnNew(false)
      let hasError = false

      // Validate current password
      if (!currentPasswordValue) {
        setCurrentPasswordError(t("settings:security.password.errors.currentRequired"))
        hasError = true
      }

      // Validate new password: present, within the server's policy, confirmed
      let derivedError: string | null = null
      const ruleIssue = newPasswordIssue(newPasswordValue)
      if (!newPasswordValue) {
        derivedError = t("settings:security.password.errors.newRequired")
      } else if (ruleIssue) {
        derivedError = t(ruleIssue)
        setPasswordErrorOnNew(true)
      } else if (!confirmPasswordValue) {
        derivedError = t("settings:security.password.errors.confirmRequired")
      } else if (newPasswordValue !== confirmPasswordValue) {
        derivedError = t("settings:security.password.errors.mismatch")
      }

      if (derivedError) {
        setPasswordError(derivedError)
        hasError = true
      }

      if (hasError) return

      setPasswordBusy(true)
      try {
        const { data } = await api.post<{
          ok: boolean
          revoked_sessions: number
        }>("/users/me/password", {
          current_password: currentPasswordValue,
          new_password: newPasswordValue,
        })

        if (!isCurrent()) return
        if (data?.ok) {
          setSnackbar({
            text: t("settings:security.password.updated", {
              count: data.revoked_sessions ?? 0,
              sessions: t("settings:counts.otherSessions", { count: data.revoked_sessions ?? 0 }),
            }),
            severity: "success",
          })
        }

        // Clear form
        setCurrentPasswordValue("")
        setNewPasswordValue("")
        setConfirmPasswordValue("")

        // Refresh sessions since some may have been revoked
        await queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
      } catch (error) {
        if (!isCurrent()) return
        if (!options?.skipStepUp && isStepUpError(error) && openStepUpFor) {
          openStepUpFor(async () => {
            if (!isCurrent()) return
            await handlePasswordSubmit({ skipStepUp: true })
          })
          return
        }

        // A rejected new password: the localized rule on the new-password field.
        const rejection = describePasswordRejection(error, t)
        if (rejection) {
          setPasswordError(rejection)
          setPasswordErrorOnNew(true)
          return
        }

        const message = resolveDetailMessage(error, t("settings:security.password.failed"))
        let handled = false

        if (isAxiosError(error)) {
          const detail = (error.response?.data as { detail?: unknown } | undefined)?.detail
          if (typeof detail === "string") {
            if (detail === t("settings:security.password.errors.currentInvalid")) {
              setCurrentPasswordError(detail)
              handled = true
            } else if (detail === t("settings:security.password.errors.same")) {
              setPasswordError(detail)
              handled = true
            }
          }
        }

        if (!handled) {
          setPasswordError(message)
          setSnackbar({ text: message, severity: "error" })
        }
      } finally {
        if (isCurrent()) setPasswordBusy(false)
      }
    },
    [
      captureOperation,
      confirmPasswordValue,
      currentPasswordValue,
      newPasswordValue,
      openStepUpFor,
      passwordBusy,
      queryClient,
      resolveDetailMessage,
      sessionsQueryKey,
      setSnackbar,
      t,
    ]
  )

  return {
    currentPasswordValue,
    newPasswordValue,
    confirmPasswordValue,
    passwordBusy,
    passwordError,
    currentPasswordError,
    isNewPasswordError,
    confirmPasswordMessage,
    setCurrentPasswordValue,
    setNewPasswordValue,
    setConfirmPasswordValue,
    handlePasswordSubmit,
  }
}
