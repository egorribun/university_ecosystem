import { useEffect, useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { RotateCcw } from "lucide-react"

import { OtpEntry } from "@/components/mfa/OtpEntry"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import type { useMfaFlow } from "@/hooks/auth/useLoginFlow"
import { cn } from "@/utils/cn"
import {
  AuthHeader,
  AuthLayout,
  authInputClassName,
  authLinkClassName,
  authPrimaryButtonClassName,
} from "./AuthLayout"

type MfaChallengeViewProps = {
  activeEmail: string
  mfa: ReturnType<typeof useMfaFlow>
}

const secondaryActionClassName =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-xs px-3 text-sm font-medium text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed disabled:opacity-medium"

/** Multi-factor verification screen supporting email OTP, authenticator TOTP, and recovery codes. */
export function MfaChallengeView({ activeEmail, mfa }: MfaChallengeViewProps) {
  const { t } = useTranslation("auth")
  const [recoveryCode, setRecoveryCode] = useState("")
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const recoveryErrorId = useId()

  const {
    otpChallenge,
    emailChallenge,
    resendSeconds,
    mfaBusy,
    mfaError,
    mfaErrorSource,
    generalMfaError,
    setMfaError,
    setMfaErrorSource,
    handleOtpVerify,
    handleEmailOtpVerify,
    handleResendEmailOtp,
    showRecoveryInput,
    setShowRecoveryInput,
    handleRecoveryVerify,
  } = mfa

  const clearEmailError =
    mfaErrorSource === "email_otp" && mfaError
      ? () => {
          setMfaError(null)
          setMfaErrorSource(null)
        }
      : undefined
  const clearTotpError =
    mfaErrorSource === "totp" && mfaError
      ? () => {
          setMfaError(null)
          setMfaErrorSource(null)
        }
      : undefined

  // The recovery link that opens the code field is removed with the OTP view,
  // so focus moves to the field instead of falling back to the page.
  const recoveryInputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    // The field, and so the ref, exists only while the recovery input is shown.
    recoveryInputRef.current?.focus()
  }, [showRecoveryInput])

  return (
    <AuthLayout screen="mfa" labelledBy="mfa-heading">
      <AuthHeader
        id="mfa-heading"
        title={t("mfa.verifyTitle")}
        subtitle={t("mfa.verifySubtitle", {
          email: activeEmail || t("mfa.unknownEmail"),
        })}
      />

      <div className="flex flex-col gap-6">
        {generalMfaError ? (
          <div
            role="alert"
            aria-live="assertive"
            className="rounded-xs border border-error-text/[calc(var(--opacity-medium)*100%)] bg-error-bg/[calc(var(--opacity-dim)*100%)] px-4 py-3 text-sm font-medium text-error-text"
          >
            {generalMfaError}
          </div>
        ) : null}

        {showRecoveryInput ? (
          <form
            className="flex flex-col gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault()
              const value = recoveryCode.trim()
              if (!value) {
                setRecoveryError(t("mfa.recovery.required"))
                return
              }
              setRecoveryError(null)
              handleRecoveryVerify(value)
            }}
          >
            <div className="flex flex-col gap-1 text-center">
              <h2 className="text-base font-semibold text-text-primary">
                {t("mfa.recovery.heading")}
              </h2>
              <p className="text-sm text-text-secondary">{t("mfa.recovery.description")}</p>
            </div>
            <Input
              ref={recoveryInputRef}
              type="text"
              placeholder="XXXX-XXXX-XXXX-XXXX"
              autoComplete="one-time-code"
              disabled={mfaBusy}
              error={Boolean(recoveryError)}
              aria-describedby={recoveryError ? recoveryErrorId : undefined}
              className={cn(authInputClassName, "text-center font-mono tracking-widest")}
              aria-label={t("mfa.recovery.inputLabel")}
              value={recoveryCode}
              onChange={(event) => {
                setRecoveryCode(event.target.value)
                if (recoveryError) setRecoveryError(null)
              }}
            />
            {recoveryError ? (
              <p id={recoveryErrorId} role="alert" className="text-center text-xs text-error-text">
                {recoveryError}
              </p>
            ) : null}
            <Button
              type="submit"
              disabled={mfaBusy}
              loading={mfaBusy}
              variant="solid"
              size="md"
              fullWidth
              className={authPrimaryButtonClassName}
            >
              {t("mfa.recovery.submit")}
            </Button>
            <button
              type="button"
              className={cn(authLinkClassName, "self-center text-sm")}
              onClick={() => {
                setRecoveryCode("")
                setRecoveryError(null)
                setShowRecoveryInput(false)
              }}
            >
              {t("mfa.recovery.useOtp")}
            </button>
          </form>
        ) : (
          <>
            {emailChallenge ? (
              <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-1 text-center">
                  <h2 className="text-base font-semibold text-text-primary">
                    {t("mfa.email.title")}
                  </h2>
                  <p className="text-sm text-text-secondary">
                    {t("mfa.email.sentTo", {
                      hint: emailChallenge.delivery_hint ?? activeEmail,
                    })}
                  </p>
                </div>
                <OtpEntry
                  method="email_otp"
                  loading={mfaBusy}
                  error={mfaErrorSource === "email_otp" ? mfaError : null}
                  helperText={t("mfa.email.expires")}
                  onErrorClear={clearEmailError}
                  onSubmit={handleEmailOtpVerify}
                />
                <button
                  type="button"
                  className={secondaryActionClassName}
                  disabled={mfaBusy || resendSeconds > 0}
                  onClick={handleResendEmailOtp}
                >
                  <RotateCcw className="size-4" aria-hidden="true" />
                  {resendSeconds > 0
                    ? t("mfa.email.resendIn", { seconds: resendSeconds })
                    : t("mfa.email.resend")}
                </button>
              </div>
            ) : null}

            {otpChallenge && (
              <>
                {emailChallenge && (
                  <div className="flex items-center gap-3 text-xs text-text-secondary">
                    <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
                    <span>{t("mfa.or")}</span>
                    <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
                  </div>
                )}

                {/* A sibling of the email section, or the only one under the title. */}
                <OtpEntry
                  method="totp"
                  loading={mfaBusy}
                  error={mfaErrorSource === "totp" ? mfaError : null}
                  helperText={null}
                  titleLevel={2}
                  initialFocus={!emailChallenge}
                  onErrorClear={clearTotpError}
                  onSubmit={handleOtpVerify}
                />
              </>
            )}

            {otpChallenge || emailChallenge ? (
              <button
                type="button"
                className={cn(authLinkClassName, "self-center text-sm")}
                onClick={() => setShowRecoveryInput(true)}
                id="use-recovery-code-toggle"
              >
                {t("mfa.recovery.useRecovery")}
              </button>
            ) : null}

            {!otpChallenge && !emailChallenge && (
              <div className="rounded-xs border border-warning-text/[calc(var(--opacity-medium)*100%)] bg-warning-bg/[calc(var(--opacity-subtle)*100%)] px-4 py-3 text-sm font-medium text-warning-text">
                {t("mfa.noMethods")}
              </div>
            )}
          </>
        )}

        <button
          type="button"
          onClick={() => window.location.reload()}
          className={cn(secondaryActionClassName, "self-center")}
        >
          {t("mfa.startOver")}
        </button>
      </div>
    </AuthLayout>
  )
}
