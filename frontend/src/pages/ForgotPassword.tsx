import { useState, useEffect, useContext, type FormEvent } from "react"
import axios from "@/api/client"
import { useAuthStore } from "@/stores/useAuthStore"
import {
  CommittedAuthBootstrapContext,
  useAuthBootstrapPending,
} from "@/contexts/AuthBootstrapContext"
import { Link } from "@tanstack/react-router"
import { useTranslation, Trans } from "react-i18next"
import "@/styles/tokens/auth.css"
import { Button, TextField, SectionCard, Chip } from "@/components/settings"
import { m, AnimatePresence } from "framer-motion"
import { AuthBackdrop } from "@/components/auth/AuthBackdrop"
import useMediaQuery from "@/hooks/useMediaQuery"
import { ChevronLeft, Send as SendIcon, CheckCircle2 } from "lucide-react"
import { useForm } from "react-hook-form"
import { valibotResolver } from "@hookform/resolvers/valibot"

import { suggestEmailDomain } from "@/utils/authUtils"
import { resetPasswordSchema, type ResetPasswordValues } from "@/features/auth/schemas"
import {
  captureActiveTelemetryContext,
  type CapturedTelemetryContext,
} from "@/utils/telemetryContext"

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
  // Wave 186 SW3 — useReducedMotion via project's useMediaQuery (jsdom-safe
  // per W184 SW6). Drops AuthBackdrop blur on mobile/reduced-motion.
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const [emailSuggestion, setEmailSuggestion] = useState<string | null>(null)
  const [cooldown, setCooldown] = useState(0)
  const [isSuccess, setIsSuccess] = useState(false)
  const [requestFailed, setRequestFailed] = useState(false)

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
    defaultValues: {
      email: "",
    },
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
    setRequestFailed(false)
    try {
      await telemetryContext.run(() => axios.post(FORGOT_URL, { email: data.email }))
      setCooldown(RESEND_COOLDOWN_SEC)
      setIsSuccess(true)
    } catch {
      // Keep the response generic so an operational failure does not reveal
      // whether an account exists, while allowing the user to retry.
      setRequestFailed(true)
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
    reset()
    // Reachable only once the cooldown has run out, so it is already 0.
    setEmailSuggestion(null)
  }

  return (
    <div className="auth-theme min-h-screen bg-page text-text-primary flex items-center justify-center p-6 relative overflow-hidden">
      {/* Wave 186 SW3 — Replaces inline glow blocks (~5 lines duplicated
          per Forgot/Reset) with AuthBackdrop component. Teal/cyan ambient
          orbs scoped under .auth-theme. */}
      <AuthBackdrop prefersReducedMotion={prefersReducedMotion} />

      <m.div
        initial={prefersReducedMotion ? false : { opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-(--layout-max-dialog) z-modal"
      >
        <SectionCard className="p-8 sm:p-10 border-glass-border shadow-glass backdrop-blur-2xl rounded-4xl">
          <div className="space-y-8">
            <div className="text-center space-y-2">
              <h1 className="text-3xl font-black tracking-tight text-text-primary sm:text-4xl">
                {t("auth:forgot.title")}
              </h1>
              <p className="text-sm text-(--text-secondary) font-medium">
                {isSuccess ? t("auth:forgot.successSent") : t("auth:forgot.subtitle")}
              </p>
            </div>

            <AnimatePresence mode="wait">
              {isSuccess ? (
                <m.div
                  key="success"
                  initial={prefersReducedMotion ? false : { opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  className="space-y-6 pt-4"
                >
                  <div className="flex justify-center">
                    <div className="h-20 w-20 rounded-lg bg-success-bg/[calc(var(--opacity-dim)*100%)] flex items-center justify-center text-success-text">
                      <CheckCircle2 className="h-10 w-10" />
                    </div>
                  </div>
                  <div className="text-center space-y-4">
                    <p className="text-body-sm leading-relaxed text-(--text-secondary)">
                      <Trans
                        ns="auth"
                        i18nKey="forgot.success"
                        values={{ email }}
                        components={{
                          strong: <span className="font-extrabold text-text-primary" />,
                        }}
                      />
                    </p>
                    <p className="text-xs font-bold text-brand uppercase tracking-widest opacity-strong">
                      {t("auth:forgot.successHint")}
                    </p>
                  </div>

                  <div className="space-y-3 pt-4">
                    <Button
                      id="forgot-back-to-login"
                      as={Link}
                      to="/login"
                      variant="solid"
                      className="w-full h-12 rounded-lg"
                    >
                      {t("auth:actions.backToLogin")}
                    </Button>
                    <Button
                      id="forgot-another-attempt"
                      variant="ghost"
                      onClick={resetRequest}
                      disabled={cooldown > 0}
                      className="w-full text-(--text-secondary) hover:text-text-primary"
                    >
                      {t("auth:forgot.enterAnother")}
                      {cooldown > 0
                        ? ` ${t("auth:forgot.cooldownSuffix", { seconds: cooldown })}`
                        : ""}
                    </Button>
                  </div>
                </m.div>
              ) : (
                <m.div
                  key="form"
                  initial={prefersReducedMotion ? false : { opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="space-y-6"
                >
                  <form onSubmit={handleTelemetrySubmit} autoComplete="on" className="space-y-6">
                    <div className="space-y-3">
                      <TextField
                        id="forgot-email-input"
                        label={t("auth:fields.email")}
                        {...register("email")}
                        value={email}
                        type="email"
                        onBlur={onBlurEmail}
                        fullWidth
                        autoComplete="email"
                        error={!!errors.email}
                        helperText={errors.email?.message ? t(errors.email.message) : ""}
                        disabled={controlsDisabled}
                        className="rounded-lg h-14"
                      />

                      {emailSuggestion && (
                        <m.div
                          data-testid="email-suggestion-motion"
                          initial={prefersReducedMotion ? false : { opacity: 0, x: -10 }}
                          animate={{ opacity: 1, x: 0 }}
                        >
                          <Chip
                            label={t("auth:messages.emailSuggestion", {
                              suggestion: emailSuggestion,
                            })}
                            onClick={() => {
                              setValue("email", emailSuggestion, { shouldValidate: true })
                              setEmailSuggestion(null)
                            }}
                            color="primary"
                            className="cursor-pointer hover:bg-brand/[calc(var(--opacity-subtle)*100%)] transition-colors"
                          />
                        </m.div>
                      )}
                    </div>

                    {requestFailed ? (
                      <p role="alert" className="text-body-sm text-error-text">
                        {t("common:errors.generic")}
                      </p>
                    ) : null}

                    <div className="space-y-4 pt-2">
                      <Button
                        id="forgot-submit-btn"
                        type="submit"
                        variant="solid"
                        className="w-full h-14 rounded-lg text-base font-black shadow-premium hover:shadow-glass hover:-translate-y-0.5 active:translate-y-0"
                        // Keep validation enforced after hydration and during submission.
                        disabled={controlsDisabled || !isValid || bootstrapPending || user !== null}
                        loading={isSubmitting || bootstrapPending}
                        startIcon={<SendIcon className="h-5 w-5" />}
                      >
                        {t("auth:forgot.sendLink")}
                      </Button>

                      <div className="pt-2 text-center">
                        <Link
                          to="/login"
                          className="inline-flex items-center gap-2 text-sm font-bold text-(--text-secondary) hover:text-brand transition-colors group"
                        >
                          <ChevronLeft className="h-4 w-4 transition-transform group-hover:-translate-x-1" />
                          {t("auth:actions.backToLogin")}
                        </Link>
                      </div>
                    </div>
                  </form>
                </m.div>
              )}
            </AnimatePresence>
          </div>
        </SectionCard>
      </m.div>
    </div>
  )
}
