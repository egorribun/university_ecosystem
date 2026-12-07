import { useState, useMemo, useEffect, useRef, type FormEvent } from "react"
import { Link, useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Eye, EyeOff } from "lucide-react"
import { useForm, Controller } from "react-hook-form"
import { valibotResolver } from "@hookform/resolvers/valibot"
import "@/styles/tokens/auth.css"

import api, { type ApiRequestConfig } from "@/api/client"
import {
  AuthHeader,
  AuthLayout,
  authInputClassName,
  authLabelClassName,
  authLinkClassName,
  authPrimaryButtonClassName,
} from "@/components/auth/AuthLayout"
import { PasswordRequirements } from "@/components/auth/PasswordRequirements"
import { Input } from "@/components/ui/Input"
import { Select } from "@/components/ui/Select"
import { Button } from "@/components/ui/Button"
import { suggestEmailDomain } from "@/utils/authUtils"
import { cn } from "@/utils/cn"
import { registerSchema, type RegisterValues } from "@/features/auth/schemas"
import { describeAuthSubmitError, type AuthField } from "@/features/auth/serverErrors"
import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"
import { API_SUBMITTED_FORM } from "@/utils/apiSubmittedForm"
import { analyzePasswordStrength } from "@/utils/passwordStrength"
import {
  captureActiveTelemetryContext,
  type CapturedTelemetryContext,
} from "@/utils/telemetryContext"

export const resolveRegistrationEmailErrorKey = (message?: string): string =>
  message || "auth:messages.invalidFormat"

const SERVER_ERROR_FIELDS: readonly AuthField[] = [
  "full_name",
  "role",
  "email",
  "invite_code",
  "password",
]

const Register = () => {
  // Every key names its namespace explicitly ("auth:…").
  const { t, i18n } = useTranslation()
  const passwordStrengthLanguage = i18n.resolvedLanguage ?? i18n.language
  const navigate = useNavigate()
  const rememberRegisteredEmail = useRegistrationNoticeStore((s) => s.remember)
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => {
    setHydrated(true)
  }, [])
  const [showPass, setShowPass] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [capsPass, setCapsPass] = useState(false)
  const [capsConfirm, setCapsConfirm] = useState(false)
  const [strength, setStrength] = useState<number | null>(null)
  const [emailSuggestion, setEmailSuggestion] = useState<string | null>(null)

  const {
    register,
    handleSubmit,
    control,
    watch,
    setValue,
    setError,
    setFocus,
    formState: { errors, isSubmitting },
  } = useForm<RegisterValues>({
    resolver: valibotResolver(registerSchema),
    defaultValues: {
      full_name: "",
      email: "",
      role: "student",
      invite_code: "",
      password: "",
      confirmPassword: "",
    },
    mode: "onBlur",
  })

  // SSR and the first client render stay inert until the form handlers attach.
  const controlsDisabled = !hydrated || isSubmitting

  // The form is locked while a registration runs, so the control that sent it
  // loses focus. A rejection moves focus to the first field the server named,
  // or back to the submit button, once the form is enabled again.
  const submitButtonRef = useRef<HTMLButtonElement>(null)
  const focusAfterRejection = useRef<AuthField | "submit" | null>(null)
  useEffect(() => {
    const target = focusAfterRejection.current
    if (isSubmitting || target === null) return
    focusAfterRejection.current = null
    if (target === "submit") submitButtonRef.current?.focus()
    else setFocus(target)
  }, [isSubmitting, setFocus])

  // Watch fields for UI logic
  const role = watch("role")
  const password = watch("password")
  const email = watch("email")
  const confirmPassword = watch("confirmPassword")

  // The checklist shows the policy's rules and whether the confirmation matches.
  const matchOk = confirmPassword.length > 0 && password === confirmPassword
  const needsInvite = role === "teacher" || role === "admin"

  // The field's own blur handler validates it (mode "onBlur").
  const handleEmailBlur = () => {
    if (email) {
      // A suggestion always differs from the typed address (known domains yield null).
      setEmailSuggestion(suggestEmailDomain(email))
    }
  }

  // Password strength calculation
  useEffect(() => {
    if (!password) {
      setStrength(null)
      return
    }
    let active = true

    const checkStrength = async () => {
      try {
        const strengthScore = (await analyzePasswordStrength(password, passwordStrengthLanguage))
          .score
        if (active) setStrength(strengthScore)
      } catch {
        if (active) setStrength(null)
      }
    }
    void checkStrength()
    return () => {
      active = false
    }
  }, [password, passwordStrengthLanguage])

  const onSubmit = async (data: RegisterValues, telemetryContext: CapturedTelemetryContext) => {
    // A 429 is reported at once instead of retried behind Retry-After.
    const requestOptions: ApiRequestConfig = { skipRateLimitQueue: true }
    try {
      await telemetryContext.run(() =>
        api.post(
          "/auth/register",
          {
            full_name: data.full_name,
            email: data.email,
            password: data.password,
            role: data.role,
            invite_code: data.invite_code,
          },
          requestOptions
        )
      )
      // The login page confirms the registration and fills in the address.
      rememberRegisteredEmail(data.email.trim())
      navigate({ to: "/login" })
    } catch (error: unknown) {
      const failure = describeAuthSubmitError(error, "register", t, t("auth:register.error"))
      for (const field of SERVER_ERROR_FIELDS) {
        const message = failure.fields[field]
        if (message) setError(field, { type: "server", message })
      }
      if (failure.form) setError("root", { type: "server", message: failure.form })
      focusAfterRejection.current =
        SERVER_ERROR_FIELDS.find((field) => failure.fields[field]) ?? "submit"
    }
  }

  const handleTelemetrySubmit = (event: FormEvent<HTMLFormElement>) => {
    const telemetryContext = captureActiveTelemetryContext()
    return handleSubmit((data) => onSubmit(data, telemetryContext))(event)
  }

  const passwordStrengthPercent = useMemo(() => {
    if (strength === null) return null
    return [10, 30, 55, 75, 100][strength]
  }, [strength])

  const passwordStrengthLabel = useMemo(() => {
    if (strength === null) return null
    return [
      t("auth:register.passwordStrengthLevel.veryWeak"),
      t("auth:register.passwordStrengthLevel.weak"),
      t("auth:register.passwordStrengthLevel.medium"),
      t("auth:register.passwordStrengthLevel.good"),
      t("auth:register.passwordStrengthLevel.excellent"),
    ][strength]
  }, [strength, t])

  const inviteHint = needsInvite
    ? t("auth:register.inviteRequired")
    : t("auth:register.inviteOptional")

  const passwordToggleClassName =
    "absolute inset-y-0 right-1 flex min-h-11 min-w-11 items-center justify-center rounded-xs text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"

  return (
    <AuthLayout screen="register" labelledBy="register-heading">
      <AuthHeader
        id="register-heading"
        title={t("auth:register.title")}
        subtitle={t("auth:register.hero.description")}
      />
      {/* The longest auth form keeps a tighter rhythm (6px label to field, 14px
          between fields) so the whole card fits a 1440x900 screen. */}
      <form
        {...API_SUBMITTED_FORM}
        method="post"
        onSubmit={handleTelemetrySubmit}
        autoComplete="on"
        className="flex flex-col gap-5"
        noValidate
      >
        <div className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="full_name" className={authLabelClassName}>
              {t("auth:fields.name")}
            </label>
            <Input
              id="full_name"
              {...register("full_name")}
              autoComplete="name"
              disabled={controlsDisabled}
              error={!!errors.full_name}
              aria-describedby={errors.full_name ? "register-name-error" : undefined}
              placeholder={t("auth:register.namePlaceholder") ?? undefined}
              className={authInputClassName}
            />
            {errors.full_name && (
              <p id="register-name-error" role="alert" className="text-xs text-error-text">
                {errors.full_name.type === "server"
                  ? errors.full_name.message
                  : t(errors.full_name.message || "auth:validation.nameMinLength")}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              id="register-role-label"
              htmlFor="register-role-trigger"
              className={authLabelClassName}
            >
              {t("auth:fields.role")}
            </label>
            <Controller
              control={control}
              name="role"
              render={({ field }) => (
                <Select
                  id="register-role"
                  aria-labelledby="register-role-label"
                  aria-describedby={
                    errors.role
                      ? "register-role-description register-role-error"
                      : "register-role-description"
                  }
                  value={field.value}
                  onValueChange={field.onChange}
                  options={[
                    { value: "student", label: t("auth:register.role.student") },
                    { value: "teacher", label: t("auth:register.role.teacher") },
                    { value: "admin", label: t("auth:register.role.admin") },
                  ]}
                  disabled={controlsDisabled}
                  placeholder={t("auth:fields.role")}
                  // Same control radius as the inputs: not a pill among rectangles.
                  triggerClassName={authInputClassName}
                />
              )}
            />
            <p id="register-role-description" className="text-xs text-text-secondary">
              {inviteHint}
            </p>
            {errors.role?.message ? (
              <p id="register-role-error" role="alert" className="text-xs text-error-text">
                {errors.role.message}
              </p>
            ) : null}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="email" className={authLabelClassName}>
              {t("auth:fields.email")}
            </label>
            <Input
              id="email"
              {...register("email")}
              type="email"
              inputMode="email"
              autoComplete="email"
              onBlur={(e) => {
                register("email").onBlur(e)
                handleEmailBlur()
              }}
              disabled={controlsDisabled}
              error={!!errors.email}
              aria-describedby={errors.email ? "register-email-error" : undefined}
              placeholder="name@university.edu"
              className={authInputClassName}
            />
            {/* Empty until there is an error, and then out of the flex flow,
                so the email field keeps the same rhythm as the others. */}
            <p
              id="register-email-error"
              role={errors.email ? "alert" : undefined}
              className="text-xs text-error-text empty:hidden"
            >
              {errors.email?.type === "server"
                ? errors.email.message
                : errors.email
                  ? t(resolveRegistrationEmailErrorKey(errors.email.message))
                  : null}
            </p>
            {emailSuggestion ? (
              <button
                type="button"
                disabled={controlsDisabled}
                className={cn(authLinkClassName, "self-start text-left text-sm")}
                onClick={() => {
                  setValue("email", emailSuggestion, { shouldValidate: true })
                  setEmailSuggestion(null)
                }}
              >
                {t("auth:messages.emailSuggestion", { suggestion: emailSuggestion })}
              </button>
            ) : null}
          </div>

          {needsInvite ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="invite_code" className={authLabelClassName}>
                {t("auth:fields.inviteCode")}
              </label>
              <Input
                id="invite_code"
                {...register("invite_code")}
                autoComplete="one-time-code"
                disabled={controlsDisabled}
                error={!!errors.invite_code}
                aria-describedby={errors.invite_code ? "register-invite-error" : undefined}
                placeholder="ABCD-1234"
                className={authInputClassName}
              />
              {errors.invite_code && (
                <p id="register-invite-error" role="alert" className="text-xs text-error-text">
                  {errors.invite_code.type === "server"
                    ? errors.invite_code.message
                    : t(errors.invite_code.message || "auth:validation.inviteCodeRequired")}
                </p>
              )}
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="password" className={authLabelClassName}>
              {t("auth:fields.password")}
            </label>
            <div className="relative">
              <Input
                id="password"
                {...register("password")}
                type={showPass ? "text" : "password"}
                onKeyUp={(event: React.KeyboardEvent) =>
                  setCapsPass(event.getModifierState("CapsLock"))
                }
                onKeyDown={(event: React.KeyboardEvent) =>
                  setCapsPass(event.getModifierState("CapsLock"))
                }
                autoComplete="new-password"
                disabled={controlsDisabled}
                error={!!errors.password}
                className={cn(authInputClassName, "pr-14")}
                aria-describedby={`register-password-hint${errors.password ? " register-password-error" : ""}`}
              />
              <button
                type="button"
                onClick={() => setShowPass((v) => !v)}
                disabled={controlsDisabled}
                className={passwordToggleClassName}
                aria-label={
                  t(showPass ? "auth:actions.hideCredential" : "auth:actions.showPassword") ??
                  undefined
                }
              >
                {showPass ? (
                  <EyeOff className="size-5" aria-hidden="true" />
                ) : (
                  <Eye className="size-5" aria-hidden="true" />
                )}
              </button>
            </div>
            <p id="register-password-hint" className="text-xs text-[color:var(--text-secondary)]">
              {t("auth:register.policyHint")}
            </p>
            {/* The meter's row appears with the first typed character and stays
                invisible until the lazily loaded analyser scores the password.
                The score then only fills the row in, so it never moves the
                fields and the submit button below it, which a phone could
                otherwise push off-screen after the user scrolled to it. */}
            {password ? (
              <div
                className={cn(
                  "flex flex-col gap-1",
                  passwordStrengthPercent === null && "invisible"
                )}
              >
                <div className="h-1.5 w-full rounded-full bg-surface-hover">
                  {passwordStrengthPercent !== null ? (
                    <div
                      className="h-full rounded-full bg-brand transition-all duration-base"
                      style={{ width: `${passwordStrengthPercent}%` }}
                    />
                  ) : null}
                </div>
                {/* A no-break space keeps one line's height until a label exists. */}
                <p className="text-xs text-[color:var(--text-secondary)]">
                  {passwordStrengthLabel || "\u00a0"}
                </p>
              </div>
            ) : null}
            <PasswordRequirements
              password={password}
              extra={[{ id: "match", label: "auth:register.passwordChip.match", met: matchOk }]}
            />
            {capsPass && (
              <p className="text-xs font-medium text-warning-text">{t("auth:messages.capsLock")}</p>
            )}
            {errors.password && (
              <p id="register-password-error" role="alert" className="text-xs text-error-text">
                {errors.password.type === "server"
                  ? errors.password.message
                  : t(errors.password.message || "auth:validation.passwordMinLength")}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="confirmPassword" className={authLabelClassName}>
              {t("auth:fields.confirmPassword")}
            </label>
            <div className="relative">
              <Input
                id="confirmPassword"
                {...register("confirmPassword")}
                type={showConfirm ? "text" : "password"}
                onKeyUp={(event: React.KeyboardEvent) =>
                  setCapsConfirm(event.getModifierState("CapsLock"))
                }
                onKeyDown={(event: React.KeyboardEvent) =>
                  setCapsConfirm(event.getModifierState("CapsLock"))
                }
                autoComplete="new-password"
                disabled={controlsDisabled}
                error={!!errors.confirmPassword}
                className={cn(authInputClassName, "pr-14")}
                aria-describedby={
                  errors.confirmPassword ? "register-confirm-password-error" : undefined
                }
              />
              <button
                type="button"
                onClick={() => setShowConfirm((v) => !v)}
                disabled={controlsDisabled}
                className={passwordToggleClassName}
                aria-label={
                  (showConfirm
                    ? t("auth:confirmationVisibility.hide")
                    : t("auth:confirmationVisibility.show")) ?? undefined
                }
              >
                {showConfirm ? (
                  <EyeOff className="size-5" aria-hidden="true" />
                ) : (
                  <Eye className="size-5" aria-hidden="true" />
                )}
              </button>
            </div>
            {capsConfirm && (
              <p className="text-xs font-medium text-warning-text">{t("auth:messages.capsLock")}</p>
            )}
            {errors.confirmPassword && (
              <p
                id="register-confirm-password-error"
                role="alert"
                className="text-xs text-error-text"
              >
                {t(errors.confirmPassword.message || "auth:validation.confirmPasswordRequired")}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          {errors.root?.message && (
            <div
              role="alert"
              className="text-center text-sm font-medium text-error-text"
              aria-live="assertive"
            >
              {errors.root.message}
            </div>
          )}
          <Button
            ref={submitButtonRef}
            id="register-submit"
            type="submit"
            variant="solid"
            size="md"
            fullWidth
            loading={isSubmitting}
            disabled={controlsDisabled}
            className={authPrimaryButtonClassName}
          >
            {t("auth:actions.signUp")}
          </Button>
        </div>

        <p className="text-center text-sm text-text-secondary">
          {t("auth:register.haveAccount")}{" "}
          <Link to="/login" className={cn(authLinkClassName, "px-1")}>
            {t("auth:register.ctaLogin")}
          </Link>
        </p>
      </form>
    </AuthLayout>
  )
}

export default Register
