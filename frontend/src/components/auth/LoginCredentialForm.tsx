import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "@tanstack/react-router"
import { Eye, EyeOff } from "lucide-react"
import { Controller } from "react-hook-form"

import { Input } from "@/components/ui/Input"
import { Button } from "@/components/ui/Button"
import { Checkbox } from "@/components/ui/Checkbox"
import type { useLoginForm } from "@/hooks/auth/useLoginFlow"
import { API_SUBMITTED_FORM } from "@/utils/apiSubmittedForm"
import { cn } from "@/utils/cn"
import {
  AuthHeader,
  authInputClassName,
  authLabelClassName,
  authLinkClassName,
  authPrimaryButtonClassName,
} from "./AuthLayout"

type LoginCredentialFormProps = {
  form: ReturnType<typeof useLoginForm>
}

export function LoginCredentialForm({ form }: LoginCredentialFormProps) {
  // Translation keys are fully qualified (``auth:...``), so the component
  // does not need to pin a default namespace.  This keeps the presentational
  // form usable with lightweight i18n test adapters and SSR fallbacks.
  const { t } = useTranslation()
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => {
    setHydrated(true)
  }, [])
  const {
    form: {
      register,
      control,
      setFocus,
      formState: { errors },
    },
    caps,
    setCaps,
    showPassword,
    setShowPassword,
    emailSuggestion,
    applySuggestion,
    handleEmailBlur,
    // computed
    submitting,
    submitError,
    onSubmit,
  } = form
  // SSR and the first client render stay inert until the form handlers attach.
  // Gating fields as well as submit prevents input from racing RHF registration.
  const controlsDisabled = !hydrated || submitting

  // The fields are locked while a sign-in runs, so the control that sent it
  // loses focus. A failed attempt returns focus to the password, ready for
  // another try, once the fields are enabled again.
  useEffect(() => {
    if (!submitting && submitError) setFocus("password")
  }, [submitting, submitError, setFocus])

  const passwordToggleLabel = t(
    showPassword ? "auth:actions.hideCredential" : "auth:actions.showPassword"
  )

  return (
    <>
      <AuthHeader
        id="login-heading"
        title={t("auth:login.title")}
        subtitle={t("auth:login.subtitle")}
      />
      <form
        {...API_SUBMITTED_FORM}
        method="post"
        noValidate
        autoComplete="on"
        onSubmit={onSubmit}
        className="flex flex-col gap-6"
      >
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <label htmlFor="email" className={authLabelClassName}>
              {t("auth:fields.email")}
            </label>
            <Input
              id="email"
              {...register("email")}
              type="email"
              onBlur={(e) => {
                register("email").onBlur(e)
                handleEmailBlur()
              }}
              autoComplete="username"
              disabled={controlsDisabled}
              inputMode="email"
              required
              error={!!errors.email}
              aria-describedby={errors.email ? "login-email-error" : undefined}
              className={authInputClassName}
            />
            <p
              id="login-email-error"
              role={errors.email ? "alert" : undefined}
              className="text-xs text-error-text"
            >
              {errors.email ? t(errors.email.message || "auth:messages.invalidFormat") : " "}
            </p>
            {emailSuggestion ? (
              <button
                type="button"
                onClick={applySuggestion}
                disabled={controlsDisabled}
                className={cn(authLinkClassName, "self-start text-left text-sm")}
              >
                {t("auth:messages.emailSuggestion", { suggestion: emailSuggestion })}
              </button>
            ) : null}
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-4">
              <label htmlFor="password" className={authLabelClassName}>
                {t("auth:fields.password")}
              </label>
              {/* The 44px hit area overlaps the label row (negative margins) so the
                  password field keeps the same label-to-input rhythm as email. */}
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                disabled={controlsDisabled}
                className="-my-3 -mr-2 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-xs px-2 text-sm font-medium text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                title={passwordToggleLabel}
                aria-label={passwordToggleLabel}
              >
                {showPassword ? (
                  <EyeOff className="size-4" aria-hidden="true" />
                ) : (
                  <Eye className="size-4" aria-hidden="true" />
                )}
                {passwordToggleLabel}
              </button>
            </div>
            <div className="relative">
              <Input
                id="password"
                {...register("password")}
                type={showPassword ? "text" : "password"}
                onKeyUp={(event: React.KeyboardEvent) =>
                  setCaps(event.getModifierState("CapsLock"))
                }
                onKeyDown={(event: React.KeyboardEvent) =>
                  setCaps(event.getModifierState("CapsLock"))
                }
                autoComplete="current-password"
                disabled={controlsDisabled}
                required
                error={!!errors.password}
                aria-describedby={errors.password ? "login-password-error" : undefined}
                className={caps ? `${authInputClassName} pr-24` : authInputClassName}
              />
              {caps ? (
                <span className="absolute inset-y-0 right-4 flex items-center text-xs font-medium text-warning-text">
                  {t("auth:messages.capsLock")}
                </span>
              ) : null}
            </div>
            {errors.password && (
              <p id="login-password-error" role="alert" className="text-xs text-error-text">
                {t(errors.password.message || "auth:messages.passwordRequired")}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex min-h-11 items-center gap-3 text-sm text-text-primary">
            <Controller
              control={control}
              name="rememberEmail"
              render={({ field: { value, onChange, ...field } }) => (
                <Checkbox
                  {...field}
                  id="remember-email"
                  checked={!!value}
                  onCheckedChange={onChange}
                  disabled={controlsDisabled}
                  aria-label={t("auth:actions.rememberEmail")}
                />
              )}
            />
            <label htmlFor="remember-email" className="flex-1 cursor-pointer">
              {t("auth:actions.rememberEmail")}
            </label>
          </div>

          <div className="rounded-xs border border-warning-text/[calc(var(--opacity-medium)*100%)] bg-warning-bg/[calc(var(--opacity-subtle)*100%)] px-3 pb-3">
            <div className="flex min-h-11 items-center gap-3 text-sm text-text-primary">
              <Controller
                control={control}
                name="trustDevice"
                render={({ field: { value, onChange, ...field } }) => (
                  <Checkbox
                    {...field}
                    id="trust-device"
                    checked={!!value}
                    onCheckedChange={onChange}
                    disabled={controlsDisabled}
                    aria-label={t("auth:actions.trustDevice")}
                    aria-describedby="trust-device-description"
                  />
                )}
              />
              <label htmlFor="trust-device" className="flex-1 cursor-pointer font-medium">
                {t("auth:actions.trustDevice")}
              </label>
            </div>
            {/* Aligned with the label text: the 20px box plus the row's 12px gap. */}
            <p id="trust-device-description" className="pl-8 text-xs text-text-secondary">
              {t("auth:actions.trustDeviceHint")}
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div
            role={submitError ? "alert" : undefined}
            className="text-center text-sm font-medium text-error-text"
            aria-live="assertive"
          >
            {submitError}
          </div>
          <Button
            id="login-submit"
            type="submit"
            variant="solid"
            size="md"
            fullWidth
            loading={submitting}
            disabled={controlsDisabled}
            className={authPrimaryButtonClassName}
          >
            {t("auth:actions.signIn")}
          </Button>
        </div>

        {/* Links keep a 24px minimum target (WCAG 2.2 2.5.8). */}
        <div className="flex flex-col items-center gap-1 text-sm">
          <Link to="/forgot-password" className={cn(authLinkClassName, "px-1")}>
            {t("auth:login.forgot")}
          </Link>
          <p className="text-text-secondary">
            {t("auth:login.noAccount")}{" "}
            <Link to="/register" className={cn(authLinkClassName, "px-1")}>
              {t("auth:login.ctaRegister")}
            </Link>
          </p>
        </div>
      </form>
    </>
  )
}
