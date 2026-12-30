/**
 * @fileoverview Login + MFA challenge state machines.
 *
 * Two top-level hooks live here:
 *
 *   1. ``useLoginForm()`` — react-hook-form-driven email/password
 *      login path. Owns:
 *        * caps-lock + show/hide-password UI state;
 *        * email-suggestion debounce (Levenshtein-fuzzy via
 *          ``suggestEmailDomain``) + apply;
 *        * email-only persistence via ``useLocalStorage``
 *          (key: ``auth:lastEmail``); trusted-device consent is never persisted;
 *        * ``onSubmit`` that delegates to ``AuthContext.login``; the page
 *          redirects once the user arrives, and ``useMfaFlow`` takes over
 *          when a challenge is returned;
 *
 *   2. ``useMfaFlow()`` — drives the MFA challenge views (TOTP, email OTP,
 *      and recovery codes). Splits errors into per-input vs
 *      ``general`` (banner) sources so the MfaChallengeView can render
 *      them in distinct slots. Locks recover via the
 *      ``ChallengeLockedError`` instance check.
 *
 * The flow as a whole is best verified end-to-end (Track D / Playwright
 * specs) — the unit-level kernel is the deterministic email-suggestion
 * utility (covered by ``utils/authUtils.test.ts``).
 */
import { useCallback, useEffect, useMemo, useState, type BaseSyntheticEvent } from "react"
import { useTranslation } from "react-i18next"
import { isAxiosError } from "axios"
import { useForm } from "react-hook-form"
import { valibotResolver } from "@hookform/resolvers/valibot"

import { ChallengeLockedError, useAuth } from "@/contexts/AuthContext"
import type { PendingMfaState } from "@/types/Auth"
import { resendEmailMfaChallenge } from "@/api/mfa"
import { useLocalStorage } from "@/hooks/useLocalStorage"
import { suggestEmailDomain } from "@/utils/authUtils"
import { loginSchema, type LoginValues } from "@/features/auth/schemas"
import { describeRateLimit, describeSessionLimit } from "@/features/auth/serverErrors"
import { describeMfaError } from "./describeMfaError"
import { useResendCountdown } from "./useResendCountdown"
import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"
import {
  captureActiveTelemetryContext,
  type CapturedTelemetryContext,
} from "@/utils/telemetryContext"

type ChallengeMethod = PendingMfaState["methods"][number]
type ChallengeWithAttempts = ChallengeMethod &
  Partial<{ attempt_limit: number | null; remaining_attempts: number | null }>

/**
 * State machine for the email/password login screen. Composes
 * ``react-hook-form`` (validated via
 * Valibot ``loginSchema``) with the project's ``AuthContext.login``,
 * the local ``auth:lastEmail`` key, and a
 * fuzzy email-domain suggestion (``suggestEmailDomain``).
 *
 * State transitions of interest:
 *  - submit → ``AuthContext.login`` → either a signed-in user (the login
 *    page then redirects) or a ``pendingMfa`` (which ``useMfaFlow`` then
 *    drives). Both mean the address was accepted.
 *  - email blur → ``trigger("email")`` then debounced suggestion
 *    population; ``applySuggestion()`` writes the suggested address
 *    back into the form and clears the suggestion banner.
 *
 * @returns Surface consumed by ``LoginCredentialForm``
 *   form instance + caps/showPassword UI flags + suggestion handles
 *   + activeEmail/submitting/error fields + ``onSubmit`` already
 *   wrapped by ``handleSubmit``.
 */
/**
 * The message to show for a failed auth request: a string API `detail` first.
 * A present but non-string detail uses the translated fallback; without a
 * detail, a non-empty `Error.message` is preferred over that fallback.
 */
/**
 * The server's `detail` when it sent one; otherwise `unavailable` for a failure
 * without a response or with a 5xx status, and `fallback` for a rejection.
 * A transport message ("Network Error", "Request failed with status code 502")
 * is untranslated and names no cause the user can act on, so it is never shown.
 */
export function resolveAuthErrorMessage(
  error: unknown,
  fallback: string,
  unavailable: string = fallback
): string {
  if (isAxiosError(error)) {
    const responseData: unknown = error.response?.data
    if (responseData !== null && typeof responseData === "object" && "detail" in responseData) {
      const detail = (responseData as { detail?: unknown }).detail
      if (typeof detail === "string" && detail.length > 0) return detail
    }
    const status = error.response?.status
    return status === undefined || status >= 500 ? unavailable : fallback
  }
  return error instanceof Error && error.message ? error.message : fallback
}

export function useLoginForm() {
  // Every key names its namespace explicitly ("auth:…").
  const { t } = useTranslation()
  const { login, pendingMfa } = useAuth()

  // Persistence for user convenience
  const [savedEmail, setSavedEmail] = useLocalStorage<string>("auth:lastEmail", "")
  // An address registered a moment ago in this tab comes first.
  const registeredEmail = useRegistrationNoticeStore((s) => s.email)

  // Local UI state
  const [caps, setCaps] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [emailSuggestion, setEmailSuggestion] = useState<string | null>(null)

  // React Hook Form Setup
  const form = useForm<LoginValues>({
    resolver: valibotResolver(loginSchema),
    // The server cannot read this browser's storage, so hydration starts from
    // the same empty form; the remembered address is filled in after mount.
    defaultValues: {
      email: registeredEmail ?? "",
      password: "",
      rememberEmail: false,
      trustDevice: false,
    },
    mode: "onBlur", // Validate on blur for better UX
  })

  const {
    handleSubmit,
    getValues,
    setValue,
    watch,
    setError,
    formState: { errors, isSubmitting },
    trigger,
  } = form

  const [rememberedAtMount] = useState(savedEmail)
  useEffect(() => {
    // Never over an address that is already there.
    if (!getValues("email")) {
      setValue("email", rememberedAtMount)
      setValue("rememberEmail", Boolean(rememberedAtMount))
    }
  }, [rememberedAtMount, getValues, setValue])

  // Watch values for UI logic
  const currentEmail = watch("email")

  const onSubmit = async (data: LoginValues, telemetryContext: CapturedTelemetryContext) => {
    try {
      const outcome = await telemetryContext.run(() =>
        login(data.email, data.password, !!data.trustDevice)
      )

      // Nothing was accepted, for instance because another tab took the session
      // over: say so instead of unlocking the form without a word, and keep the
      // remembered address as it is.
      if (outcome === null) {
        setError("root", { type: "server", message: t("auth:login.sessionChanged") })
        return
      }

      setSavedEmail(data.rememberEmail ? data.email : "")
    } catch (error) {
      setError("root", {
        type: "server",
        // Rejected credentials use the UI's generic copy in its current locale.
        // API details can use different wording and must not replace this message.
        // A 429 reads as on the registration and reset forms: the localized limit
        // with the Retry-After wait.
        message:
          isAxiosError(error) && error.response?.status === 401
            ? t("auth:login.error")
            : (describeRateLimit(error, t) ??
              describeSessionLimit(error, t) ??
              resolveAuthErrorMessage(
                error,
                t("auth:login.error"),
                t("auth:messages.serviceUnavailable")
              )),
      })
    }
  }

  const handleTelemetrySubmit = (event?: BaseSyntheticEvent) => {
    const telemetryContext = captureActiveTelemetryContext()
    return handleSubmit((data) => onSubmit(data, telemetryContext))(event)
  }

  const handleEmailBlur = async () => {
    // Trigger validation first
    await trigger("email")
    // Persisted legacy values can be nullish despite the string field type.
    const raw = currentEmail?.trim()
    if (!raw) return
    const suggestion = suggestEmailDomain(raw)
    setEmailSuggestion(suggestion && suggestion !== raw ? suggestion : null)
  }

  const applySuggestion = () => {
    if (!emailSuggestion) return
    setValue("email", emailSuggestion, { shouldValidate: true })
    setEmailSuggestion(null)
  }

  const activeEmail = currentEmail || savedEmail || ""
  const submitting = isSubmitting

  return {
    // Form instance
    form,
    // State
    caps,
    setCaps,
    showPassword,
    setShowPassword,
    emailSuggestion,
    applySuggestion,
    handleEmailBlur,
    // Computed
    activeEmail,
    submitting,
    submitError: errors.root?.message,
    // Actions
    onSubmit: handleTelemetrySubmit,
    // Auth context
    pendingMfa,
  }
}

/**
 * State machine for the post-login MFA challenge screen. Drives TOTP,
 * email OTP, and recovery-code paths, sharing a
 * single ``mfaBusy`` flag and a split error model:
 *  - ``mfaError`` + ``mfaErrorSource: "totp"`` — render under the
 *    OTP digit row (per-input feedback);
 *  - ``mfaError`` + ``mfaErrorSource: "general"`` — render in the
 *    page-level banner (e.g. challenge expired, account locked).
 *
 * ``ChallengeLockedError`` is the only error class that always
 * routes to the general banner regardless of which method triggered
 * it — anything else from the TOTP path stays in the per-input
 * source so the user can correct + retry without losing context.
 *
 * @returns Handles consumed by ``MfaChallengeView``: split challenge
 *   pointers (``otpChallenge`` / ``emailChallenge``), busy +
 *   error state, the two verify callbacks, and error setters for
 *   the optimistic-clear path on subsequent input.
 */
export function useMfaFlow() {
  // Every key names its namespace explicitly ("auth:…").
  const { t } = useTranslation()
  // No navigate() here: the user is not published yet when the code is accepted,
  // and leaving /login now drops the return address before the page reads it.
  const { pendingMfa, submitMfaChallenge } = useAuth()

  const [mfaBusy, setMfaBusy] = useState(false)
  const [mfaError, setMfaError] = useState<string | null>(null)
  const [mfaErrorSource, setMfaErrorSource] = useState<"totp" | "email_otp" | "general" | null>(
    null
  )

  const loginChallenge = useMemo(
    () => (pendingMfa?.reason === "login" ? pendingMfa : null),
    [pendingMfa]
  )

  const otpChallenge = useMemo(
    () => loginChallenge?.methods?.find((c) => c.method === "totp"),
    [loginChallenge]
  ) as ChallengeWithAttempts | undefined

  const initialEmailChallenge = useMemo(
    () => loginChallenge?.methods?.find((challenge) => challenge.method === "email_otp"),
    [loginChallenge]
  )
  const [emailChallenge, setEmailChallenge] = useState(initialEmailChallenge)

  useEffect(() => {
    setEmailChallenge(initialEmailChallenge)
  }, [initialEmailChallenge])

  const resendSeconds = useResendCountdown(emailChallenge?.resend_available_at)

  const generalMfaError = mfaErrorSource === "general" ? mfaError : null

  const handleOtpVerify = useCallback(
    async (code: string) => {
      if (!loginChallenge || !otpChallenge) {
        setMfaError(t("auth:mfa.errors.expired"))
        setMfaErrorSource("general")
        return
      }

      setMfaBusy(true)
      setMfaError(null)
      setMfaErrorSource(null)

      try {
        const accepted = await submitMfaChallenge({
          method: "totp",
          code,
          challengeToken: otpChallenge.challenge_token,
        })
        if (accepted !== true) {
          setMfaError(t("auth:mfa.errors.generic"))
          setMfaErrorSource("general")
        }
      } catch (error) {
        if (error instanceof ChallengeLockedError) {
          setMfaError(error.message)
          setMfaErrorSource("general")
        } else {
          setMfaError(describeMfaError(error, t, t("auth:mfa.errors.generic")))
          setMfaErrorSource("totp")
        }
      } finally {
        setMfaBusy(false)
      }
    },
    [loginChallenge, otpChallenge, submitMfaChallenge, t]
  )

  const handleEmailOtpVerify = useCallback(
    async (code: string) => {
      if (!loginChallenge || !emailChallenge) {
        setMfaError(t("auth:mfa.errors.expired"))
        setMfaErrorSource("general")
        return
      }

      setMfaBusy(true)
      setMfaError(null)
      setMfaErrorSource(null)

      try {
        const accepted = await submitMfaChallenge({
          method: "email_otp",
          code,
          challengeToken: emailChallenge.challenge_token,
        })
        if (accepted !== true) {
          setMfaError(t("auth:mfa.errors.generic"))
          setMfaErrorSource("general")
        }
      } catch (error) {
        setMfaError(describeMfaError(error, t, t("auth:mfa.errors.generic")))
        setMfaErrorSource(error instanceof ChallengeLockedError ? "general" : "email_otp")
      } finally {
        setMfaBusy(false)
      }
    },
    [emailChallenge, loginChallenge, submitMfaChallenge, t]
  )

  const handleResendEmailOtp = useCallback(async () => {
    if (!emailChallenge || resendSeconds > 0) return
    setMfaBusy(true)
    setMfaError(null)
    setMfaErrorSource(null)
    try {
      const rotated = await resendEmailMfaChallenge(emailChallenge.challenge_token)
      setEmailChallenge(rotated)
    } catch (error) {
      setMfaError(describeMfaError(error, t, t("auth:mfa.errors.generic")))
      setMfaErrorSource("general")
    } finally {
      setMfaBusy(false)
    }
  }, [emailChallenge, resendSeconds, t])

  const [showRecoveryInput, setShowRecoveryInput] = useState(false)

  const handleRecoveryVerify = useCallback(
    async (code: string) => {
      const primaryChallenge = loginChallenge?.methods?.[0]
      // A resend replaces the email challenge and invalidates its first token.
      const challengeToken =
        primaryChallenge?.method === "email_otp"
          ? emailChallenge?.challenge_token
          : primaryChallenge?.challenge_token
      if (!loginChallenge || !challengeToken) {
        setMfaError(t("auth:mfa.errors.expired"))
        setMfaErrorSource("general")
        return
      }

      setMfaBusy(true)
      setMfaError(null)
      setMfaErrorSource(null)

      try {
        const accepted = await submitMfaChallenge({
          method: "recovery_code",
          code,
          challengeToken,
        })
        if (accepted !== true) {
          setMfaError(t("auth:mfa.errors.generic"))
          setMfaErrorSource("general")
        }
      } catch (error) {
        // Every recovery failure, a locked challenge included, is a banner error.
        setMfaError(describeMfaError(error, t, t("auth:mfa.errors.generic")))
        setMfaErrorSource("general")
      } finally {
        setMfaBusy(false)
      }
    },
    [emailChallenge, loginChallenge, submitMfaChallenge, t]
  )

  return {
    loginChallenge,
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
  } as const
}
