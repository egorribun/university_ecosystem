import { useState, useEffect, useContext, useRef, type FormEvent } from "react"
import axios, { type ApiRequestConfig } from "@/api/client"
import { useAuthStore } from "@/stores/useAuthStore"
import {
  CommittedAuthBootstrapContext,
  useAuthBootstrapPending,
} from "@/contexts/AuthBootstrapContext"
import { Link } from "@tanstack/react-router"
import { useTranslation, Trans } from "react-i18next"
import "@/styles/tokens/auth.css"
import { m, AnimatePresence } from "framer-motion"
import {
  AuthHeader,
  AuthLayout,
  authInputClassName,
  authLabelClassName,
  authLinkClassName,
  authPrimaryButtonClassName,
} from "@/components/auth/AuthLayout"
import { Button } from "@/components/ui/Button"
import { Input } from "@/components/ui/Input"
import useMediaQuery from "@/hooks/useMediaQuery"
import { cn } from "@/utils/cn"
import { CheckCircle2 } from "lucide-react"
import { useForm } from "react-hook-form"
import { valibotResolver } from "@hookform/resolvers/valibot"

import { suggestEmailDomain } from "@/utils/authUtils"
import { resetPasswordSchema, type ResetPasswordValues } from "@/features/auth/schemas"
import { describeRateLimit } from "@/features/auth/serverErrors"
import {
  captureActiveTelemetryContext,
  type CapturedTelemetryContext,
} from "@/utils/telemetryContext"
import { reducedMotionInitial } from "@/utils/reducedMotion"

const FORGOT_URL = "/password/forgot"
const RESEND_COOLDOWN_SEC = 30

export default function ForgotPassword() {
  // Every key names its namespace explicitly ("auth:…").
  const { t } = useTranslation()
  const bootstrapPending = useAuthBootstrapPending()
  const user = useAuthStore((state) => state.user)
  const committedBootstrap = useContext(CommittedAuthBootstrapContext)
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => {
    setHydrated(true)
  }, [])
  // useMediaQuery is jsdom- and SSR-safe; reduced motion renders every view in
  // its final state.
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const [emailSuggestion, setEmailSuggestion] = useState<string | null>(null)
  const [cooldown, setCooldown] = useState(0)
  const [isSuccess, setIsSuccess] = useState(false)
  const [requestError, setRequestError] = useState<string | null>(null)
  // The control that had focus leaves with its view, so focus moves to the
  // screen title, which stays, instead of falling back to the page.
  const headingRef = useRef<HTMLHeadingElement>(null)

  const {
    register,
    handleSubmit,
    setValue,
    watch,
    trigger,
    formState: { errors, isSubmitting, isValid },
    reset,
  } = useForm<ResetPasswordValues>({
    resolver: valibotResolver(resetPasswordSchema),
    mode: "onChange",
  })

  // SSR and the first client render stay inert until the form handlers attach.
  const controlsDisabled = !hydrated || isSubmitting

  // Watch email for suggestions and UI logic
  const email = watch("email")

  useEffect(() => {
    if (!cooldown) return
    const id = setInterval(() => setCooldown((s) => Math.max(0, s - 1)), 1000)
    return () => clearInterval(id)
  }, [cooldown])

  const onBlurEmail = async () => {
    await trigger("email")
    if (email) {
      // A suggestion always differs from the typed address (known domains yield null).
      setEmailSuggestion(suggestEmailDomain(email))
    }
  }

  const onSubmit = async (
    data: ResetPasswordValues,
    telemetryContext: CapturedTelemetryContext
  ) => {
    // Validation is asynchronous; the owning bootstrap or identity may have changed.
    if (
      useAuthStore.getState().user !== null ||
      (committedBootstrap &&
        (!committedBootstrap.current.active || committedBootstrap.current.pending))
    )
      return
    setRequestError(null)
    // A 429 is reported at once instead of retried behind Retry-After.
    const requestOptions: ApiRequestConfig = { skipRateLimitQueue: true }
    try {
      await telemetryContext.run(() =>
        axios.post(FORGOT_URL, { email: data.email }, requestOptions)
      )
      setCooldown(RESEND_COOLDOWN_SEC)
      setIsSuccess(true)
      headingRef.current?.focus()
    } catch (error) {
      // Neither message depends on the account, so none reveals whether it
      // exists: the server limits every address before it looks one up.
      setRequestError(describeRateLimit(error, t) ?? t("common:errors.generic"))
    }
  }

  const handleTelemetrySubmit = (event: FormEvent<HTMLFormElement>) => {
    if (bootstrapPending || useAuthStore.getState().user !== null) {
      event.preventDefault()
      return
    }
    const telemetryContext = captureActiveTelemetryContext()
    return handleSubmit((data) => onSubmit(data, telemetryContext))(event)
  }

  const resetRequest = () => {
    setIsSuccess(false)
    headingRef.current?.focus()
    reset()
    // Reachable only once the cooldown has run out, so it is already 0.
    setEmailSuggestion(null)
  }

  return (
    <AuthLayout screen="forgot-password" labelledBy="forgot-heading">
      <m.div
        data-auth-entrance=""
        initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0, y: 20 })}
        animate={{ opacity: 1, y: 0 }}
      >
        <AuthHeader
          id="forgot-heading"
          title={t("auth:forgot.title")}
          subtitle={isSuccess ? t("auth:forgot.successSent") : t("auth:forgot.subtitle")}
          headingRef={headingRef}
          headingTabIndex={-1}
        />

        <AnimatePresence mode="wait">
          {isSuccess ? (
            <m.div
              key="success"
              data-auth-view="success"
              initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0, scale: 0.95 })}
              animate={{ opacity: 1, scale: 1 }}
              className="flex flex-col gap-6"
            >
              <CheckCircle2 className="mx-auto size-10 text-success-text" aria-hidden="true" />
              <div className="flex flex-col gap-2 text-center">
                <p className="text-sm text-text-secondary">
                  <Trans
                    ns="auth"
                    i18nKey="forgot.success"
                    values={{ email }}
                    components={{
                      strong: <span className="font-semibold text-text-primary" />,
                    }}
                  />
                </p>
                <p className="text-xs text-text-secondary">{t("auth:forgot.successHint")}</p>
              </div>

              <div className="flex flex-col gap-2">
                <Button
                  id="forgot-back-to-login"
                  as={Link}
                  to="/login"
                  variant="solid"
                  size="md"
                  fullWidth
                  className={authPrimaryButtonClassName}
                >
                  {t("auth:actions.backToLogin")}
                </Button>
                <Button
                  id="forgot-another-attempt"
                  variant="ghost"
                  size="md"
                  fullWidth
                  onClick={resetRequest}
                  disabled={cooldown > 0}
                  className="rounded-xs font-medium tracking-normal"
                >
                  {t("auth:forgot.enterAnother")}
                  {cooldown > 0 ? ` ${t("auth:forgot.cooldownSuffix", { seconds: cooldown })}` : ""}
                </Button>
              </div>
            </m.div>
          ) : (
            <m.div
              key="form"
              data-auth-view="form"
              initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0 })}
              animate={{ opacity: 1 }}
            >
              <form
                onSubmit={handleTelemetrySubmit}
                autoComplete="on"
                noValidate
                className="flex flex-col gap-6"
              >
                <div className="flex flex-col gap-2">
                  <label htmlFor="forgot-email-input" className={authLabelClassName}>
                    {t("auth:fields.email")}
                  </label>
                  <Input
                    id="forgot-email-input"
                    {...register("email", { onBlur: onBlurEmail })}
                    type="email"
                    autoComplete="email"
                    error={!!errors.email}
                    aria-describedby={errors.email?.message ? "forgot-email-error" : undefined}
                    disabled={controlsDisabled}
                    className={authInputClassName}
                  />
                  {errors.email?.message ? (
                    <p id="forgot-email-error" role="alert" className="text-xs text-error-text">
                      {t(errors.email.message)}
                    </p>
                  ) : null}

                  {emailSuggestion && (
                    <m.div
                      data-testid="email-suggestion-motion"
                      initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0, x: -10 })}
                      animate={{ opacity: 1, x: 0 }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setValue("email", emailSuggestion, { shouldValidate: true })
                          setEmailSuggestion(null)
                        }}
                        className={cn(authLinkClassName, "text-left text-sm")}
                        // The confirmation names the field's address, so the
                        // field must keep the one that is being sent.
                        disabled={controlsDisabled}
                      >
                        {t("auth:messages.emailSuggestion", {
                          suggestion: emailSuggestion,
                        })}
                      </button>
                    </m.div>
                  )}
                </div>

                {requestError ? (
                  <p role="alert" className="text-sm text-error-text">
                    {requestError}
                  </p>
                ) : null}

                <Button
                  id="forgot-submit-btn"
                  type="submit"
                  variant="solid"
                  size="md"
                  fullWidth
                  className={authPrimaryButtonClassName}
                  // Keep validation enforced after hydration and during submission.
                  disabled={controlsDisabled || !isValid || bootstrapPending || user !== null}
                  loading={isSubmitting || bootstrapPending}
                >
                  {t("auth:forgot.sendLink")}
                </Button>

                <p className="text-center text-sm">
                  <Link to="/login" className={cn(authLinkClassName, "px-1")}>
                    {t("auth:actions.backToLogin")}
                  </Link>
                </p>
              </form>
            </m.div>
          )}
        </AnimatePresence>
      </m.div>
    </AuthLayout>
  )
}
