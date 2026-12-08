import { createPortal } from "react-dom"
import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { useTranslation } from "react-i18next"
import { useAuth, ChallengeLockedError } from "@/contexts/AuthContext"
import useFocusTrap from "@/hooks/useFocusTrap"
import { resolveAuthErrorMessage } from "@/hooks/auth/useLoginFlow"
import type { PendingMfaState, SubmitMfaChallengePayload } from "@/types/Auth"
import { OtpEntry } from "./OtpEntry"

type StepUpDialogProps = {
  open: boolean
  onClose: () => void
  title?: string
  description?: string
  onCompleted?: () => void
  onChallengeReset?: () => void
}

type ChallengeMethod = PendingMfaState["methods"][number] | null

type ChallengeWithAttempts = NonNullable<ChallengeMethod> &
  Partial<{ attempt_limit: number | null; remaining_attempts: number | null }>

const NOOP_CALLBACK = () => undefined
const subscribeToNothing = () => () => {}
const getClientSnapshot = () => true
const getServerSnapshot = () => false

export const StepUpDialog = ({
  open,
  onClose,
  title,
  description,
  onCompleted = NOOP_CALLBACK,
  onChallengeReset = NOOP_CALLBACK,
}: StepUpDialogProps) => {
  const { t } = useTranslation(["auth", "common"])
  const { requireMfa, submitMfaChallenge } = useAuth()
  const [pending, setPending] = useState<PendingMfaState | null>(null)
  const [verifying, setVerifying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const isClient = useSyncExternalStore(subscribeToNothing, getClientSnapshot, getServerSnapshot)
  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open && isClient,
    escapeDeactivates: false,
    returnFocus: true,
  })

  const challenge: ChallengeMethod = pending
    ? (pending.methods.find((candidate) => candidate.method === pending.default_method) ??
      pending.methods[0] ??
      null)
    : null
  const refreshChallenges = useCallback(async () => {
    const result = await requireMfa()
    setPending(result)
    return result
  }, [requireMfa])

  useEffect(() => {
    if (!open) {
      setPending(null)
      setError(null)
      setVerifying(false)
      return
    }

    let cancelled = false
    void (async () => {
      try {
        const result = await refreshChallenges()
        if (!cancelled && !result) {
          setError(t("mfa.stepUp.requestFailed"))
        } else if (!cancelled) {
          setError(null)
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            resolveAuthErrorMessage(
              err,
              t("mfa.stepUp.requestFailed"),
              t("messages.serviceUnavailable")
            )
          )
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [open, refreshChallenges, t])

  // Handle Escape key globally
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && open && !e.defaultPrevented) {
        onClose()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [open, onClose])

  const handleSubmit = useCallback(
    async (payload: SubmitMfaChallengePayload) => {
      setVerifying(true)
      setError(null)
      try {
        const accepted = await submitMfaChallenge(payload)
        if (accepted !== true) {
          setError(t("mfa.stepUp.verifyFailed"))
          return
        }
        onCompleted()
        onClose()
      } catch (err) {
        if (err instanceof ChallengeLockedError) {
          setError(err.message)
          if (err.refreshable) {
            try {
              const refreshed = await refreshChallenges()
              if (refreshed) {
                onChallengeReset()
              }
            } catch (refreshError) {
              setError(
                resolveAuthErrorMessage(
                  refreshError,
                  t("mfa.stepUp.requestFailed"),
                  t("messages.serviceUnavailable")
                )
              )
            }
          }
        } else {
          setError(
            resolveAuthErrorMessage(
              err,
              t("mfa.stepUp.verifyFailed"),
              t("messages.serviceUnavailable")
            )
          )
        }
      } finally {
        setVerifying(false)
      }
    },
    [onChallengeReset, onClose, onCompleted, refreshChallenges, submitMfaChallenge, t]
  )

  const handleOtpSubmit = useCallback(
    async (code: string) => {
      // OtpEntry is mounted only while a challenge exists.
      await handleSubmit({
        method: challenge!.method,
        code,
        challengeToken: challenge!.challenge_token,
      })
    },
    [challenge, handleSubmit]
  )

  const formatRemainingAttempts = useCallback(
    (challenge: ChallengeMethod | null) => {
      if (!challenge) return null
      const meta = challenge as ChallengeWithAttempts
      const limit = typeof meta.attempt_limit === "number" ? meta.attempt_limit : null
      const remaining = typeof meta.remaining_attempts === "number" ? meta.remaining_attempts : null
      if (!limit || limit <= 0 || remaining === null) {
        return null
      }
      return t("mfa.otp.attemptsRemaining", { count: Math.max(remaining, 0) })
    },
    [t]
  )

  const helperText = formatRemainingAttempts(challenge)

  if (!open || !isClient) return null

  return createPortal(
    <>
      <button
        type="button"
        className="fixed inset-0 z-overlay flex items-center justify-center p-4 bg-drawer-overlay border-none w-full h-full text-left outline-none cursor-default"
        onClick={onClose}
        aria-label={t("common:buttons.close")}
        tabIndex={-1}
        data-testid="step-up-backdrop"
      />

      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="step-up-dialog-title"
        aria-describedby="step-up-dialog-description"
        className="fixed inset-0 z-overlay flex items-center justify-center pointer-events-none"
      >
        <div
          className="mx-4 w-full max-w-[24rem] rounded-xl border border-border-subtle bg-surface text-text-primary pointer-events-auto"
          // Removed onKeyDown, handled by useEffect
          tabIndex={-1}
        >
          <h2
            id="step-up-dialog-title"
            className="px-6 pt-6 pb-2 text-lg font-semibold tracking-tight text-text-primary"
          >
            {title ?? t("mfa.stepUp.title")}
          </h2>
          <div className="px-6 py-4">
            <div className="flex flex-col gap-6 mt-2">
              <p id="step-up-dialog-description" className="text-sm text-(--text-secondary)">
                {description ?? t("mfa.stepUp.description")}
              </p>
              {challenge ? (
                <OtpEntry
                  method={challenge.method}
                  loading={verifying}
                  error={error}
                  helperText={helperText}
                  onErrorClear={() => setError(null)}
                  onSubmit={handleOtpSubmit}
                />
              ) : error ? (
                <p role="alert" className="text-sm font-medium text-error-text">
                  {error}
                </p>
              ) : (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex flex-col items-center justify-center gap-2 py-6"
                >
                  <div
                    aria-hidden="true"
                    className="h-6 w-6 animate-spin motion-reduce:animate-none rounded-full border-2 border-border-subtle border-t-brand"
                  />
                  <span className="text-xs text-text-secondary">
                    {t("common:statuses.loading")}
                  </span>
                </div>
              )}
            </div>
          </div>
          <div className="flex gap-2 justify-end px-6 pb-6 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-medium text-text-primary transition-colors duration-fast hover:bg-surface-hover"
            >
              {t("common:buttons.cancel")}
            </button>
          </div>
        </div>
      </div>
    </>,
    document.body
  )
}
