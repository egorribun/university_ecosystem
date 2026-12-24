import { createPortal } from "react-dom"
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react"
import { useTranslation } from "react-i18next"
import { RotateCcw } from "lucide-react"
import { resendEmailMfaChallenge } from "@/api/mfa"
import { isAlreadySignedOutResponse } from "@/api/signedOutResponse"
import { authInputClassName, authPrimaryButtonClassName } from "@/components/auth/AuthLayout"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import { useAuth, ChallengeLockedError } from "@/contexts/AuthContext"
import { describeMfaError } from "@/hooks/auth/describeMfaError"
import { useResendCountdown } from "@/hooks/auth/useResendCountdown"
import useFocusTrap from "@/hooks/useFocusTrap"
import type { PendingMfaState, SubmitMfaChallengePayload } from "@/types/Auth"
import { cn } from "@/utils/cn"
import { OtpEntry } from "./OtpEntry"

type StepUpDialogProps = {
  open: boolean
  onClose: () => void
  title?: string
  description?: string
  onCompleted?: () => void
  onChallengeReset?: () => void
}

type Challenge = PendingMfaState["methods"][number]
type ChallengeMethod = Challenge | null

type ChallengeWithAttempts = NonNullable<ChallengeMethod> &
  Partial<{ attempt_limit: number | null; remaining_attempts: number | null }>

const secondaryActionClassName =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-xs px-3 text-sm font-medium text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed disabled:opacity-medium"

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
  const { requireMfa, submitMfaChallenge, endExpiredSession } = useAuth()
  const [pending, setPending] = useState<PendingMfaState | null>(null)
  const [verifying, setVerifying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The factor the user switched to; until then the account's default shows.
  const [chosenMethod, setChosenMethod] = useState<Challenge["method"] | null>(null)
  // A resend replaces the email challenge and invalidates its first token.
  const [resentEmail, setResentEmail] = useState<Challenge | null>(null)
  const [resending, setResending] = useState(false)
  const [showRecovery, setShowRecovery] = useState(false)
  const [recoveryCode, setRecoveryCode] = useState("")
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const recoveryErrorId = useId()
  const recoveryInputRef = useRef<HTMLInputElement>(null)
  // A resend that settles after the dialog was closed must not seed the next opening.
  const resendEpochRef = useRef(0)
  const isClient = useSyncExternalStore(subscribeToNothing, getClientSnapshot, getServerSnapshot)
  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open && isClient,
    escapeDeactivates: false,
    returnFocus: true,
  })

  const methods = pending?.methods ?? []
  const defaultChallenge =
    methods.find((candidate) => candidate.method === pending?.default_method) ?? methods[0] ?? null
  const shownChallenge =
    methods.find((candidate) => candidate.method === chosenMethod) ?? defaultChallenge
  const challenge: ChallengeMethod =
    shownChallenge?.method === "email_otp" && resentEmail ? resentEmail : shownChallenge
  const otherChallenge = methods.find((candidate) => candidate.method !== challenge?.method)
  const resendSeconds = useResendCountdown(
    challenge?.method === "email_otp" ? challenge.resend_available_at : null
  )
  const refreshChallenges = useCallback(async () => {
    const result = await requireMfa()
    setPending(result)
    return result
  }, [requireMfa])

  useEffect(() => {
    if (!open) {
      resendEpochRef.current += 1
      setPending(null)
      setError(null)
      setVerifying(false)
      setChosenMethod(null)
      setResentEmail(null)
      setResending(false)
      setShowRecovery(false)
      setRecoveryCode("")
      setRecoveryError(null)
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
          setError(describeMfaError(err, t, t("mfa.stepUp.requestFailed")))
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
              setError(describeMfaError(refreshError, t, t("mfa.stepUp.requestFailed")))
            }
          }
        } else {
          setError(describeMfaError(err, t, t("mfa.stepUp.verifyFailed")))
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

  const handleResend = useCallback(async () => {
    // The button exists only beside an email challenge whose wait has passed.
    const emailChallenge = challenge!
    const epoch = resendEpochRef.current
    setResending(true)
    setError(null)
    try {
      const rotated = await resendEmailMfaChallenge(emailChallenge.challenge_token)
      if (epoch === resendEpochRef.current) setResentEmail(rotated)
    } catch (err) {
      if (epoch !== resendEpochRef.current) return
      if (isAlreadySignedOutResponse(err)) {
        endExpiredSession()
        return
      }
      setError(describeMfaError(err, t, t("mfa.errors.generic")))
    } finally {
      if (epoch === resendEpochRef.current) setResending(false)
    }
  }, [challenge, endExpiredSession, t])

  const handleRecoverySubmit = async (event: FormEvent) => {
    event.preventDefault()
    const code = recoveryCode.trim()
    if (!code) {
      setRecoveryError(t("mfa.recovery.required"))
      return
    }
    setRecoveryError(null)
    // The recovery code redeems the challenge on screen, with its current token.
    await handleSubmit({
      method: "recovery_code",
      code,
      challengeToken: challenge!.challenge_token,
    })
  }

  const openRecovery = () => {
    setError(null)
    setShowRecovery(true)
  }

  const closeRecovery = () => {
    setError(null)
    setRecoveryCode("")
    setRecoveryError(null)
    setShowRecovery(false)
  }

  const switchMethod = (method: Challenge["method"]) => {
    setError(null)
    setChosenMethod(method)
  }

  // The link that opens the code field is removed with the OTP view, so focus
  // moves to the field instead of falling back to the page.
  useEffect(() => {
    if (showRecovery) recoveryInputRef.current?.focus()
  }, [showRecovery])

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
              {challenge && showRecovery ? (
                <form className="flex flex-col gap-4" noValidate onSubmit={handleRecoverySubmit}>
                  <div className="flex flex-col gap-1 text-center">
                    <h3 className="text-base font-semibold text-text-primary">
                      {t("mfa.recovery.heading")}
                    </h3>
                    <p className="text-sm text-text-secondary">{t("mfa.recovery.description")}</p>
                  </div>
                  <Input
                    ref={recoveryInputRef}
                    type="text"
                    placeholder="XXXX-XXXX-XXXX-XXXX"
                    autoComplete="one-time-code"
                    disabled={verifying}
                    error={Boolean(recoveryError)}
                    aria-describedby={recoveryError ? recoveryErrorId : undefined}
                    className={cn(authInputClassName, "text-center font-mono tracking-widest")}
                    aria-label={t("mfa.recovery.inputLabel")}
                    value={recoveryCode}
                    onChange={(event) => {
                      setRecoveryCode(event.target.value)
                      setRecoveryError(null)
                      setError(null)
                    }}
                  />
                  {recoveryError ? (
                    <p
                      id={recoveryErrorId}
                      role="alert"
                      className="text-center text-xs text-error-text"
                    >
                      {recoveryError}
                    </p>
                  ) : null}
                  {error ? (
                    <p role="alert" className="text-center text-xs font-medium text-error-text">
                      {error}
                    </p>
                  ) : null}
                  <Button
                    type="submit"
                    disabled={verifying}
                    loading={verifying}
                    variant="solid"
                    size="md"
                    fullWidth
                    className={authPrimaryButtonClassName}
                  >
                    {t("mfa.recovery.submit")}
                  </Button>
                  <button
                    type="button"
                    className={cn(secondaryActionClassName, "self-center")}
                    onClick={closeRecovery}
                  >
                    {t("mfa.recovery.useOtp")}
                  </button>
                </form>
              ) : challenge ? (
                <>
                  <OtpEntry
                    key={challenge.method}
                    method={challenge.method}
                    loading={verifying}
                    error={error}
                    helperText={helperText}
                    onErrorClear={() => setError(null)}
                    onSubmit={handleOtpSubmit}
                  />
                  <div className="flex flex-col items-center gap-1">
                    {challenge.method === "email_otp" ? (
                      <button
                        type="button"
                        className={secondaryActionClassName}
                        disabled={verifying || resending || resendSeconds > 0}
                        onClick={() => void handleResend()}
                      >
                        <RotateCcw className="size-4" aria-hidden="true" />
                        {resendSeconds > 0
                          ? t("mfa.email.resendIn", { seconds: resendSeconds })
                          : t("mfa.email.resend")}
                      </button>
                    ) : null}
                    {otherChallenge ? (
                      <button
                        type="button"
                        className={secondaryActionClassName}
                        disabled={verifying}
                        onClick={() => switchMethod(otherChallenge.method)}
                      >
                        {t(`mfa.otp.methods.${otherChallenge.method}`)}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={secondaryActionClassName}
                      disabled={verifying}
                      onClick={openRecovery}
                    >
                      {t("mfa.recovery.useRecovery")}
                    </button>
                  </div>
                </>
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
