import { useTranslation } from "react-i18next"

import { ProgressBar } from "@/components/ui/ProgressBar"
import { cn } from "@/utils/cn"

/**
 * How much of the bar each of the analyser's five scores fills, weakest (0)
 * to strongest (4), so even the weakest shows a sliver.
 */
const PASSWORD_STRENGTH_PERCENT = [10, 30, 55, 75, 100] as const

/** The bar's colour: weak scores warn in red, a medium one in amber. */
function passwordStrengthTone(score: number): "error" | "warning" | "success" {
  if (score < 2) return "error"
  if (score < 3) return "warning"
  return "success"
}

const TONE_CLASS_NAMES = {
  error: "bg-error-text",
  warning: "bg-warning-text",
  success: "bg-success-text",
} as const

/** A zxcvbn score as one of the five levels, or null for none or an unknown one. */
function strengthLevel(score: number | null): number | null {
  if (score === null || !Number.isInteger(score)) return null
  return score >= 0 && score < PASSWORD_STRENGTH_PERCENT.length ? score : null
}

interface PasswordStrengthMeterProps {
  /** The new password; the meter's row exists once it is not empty. */
  password: string
  /** The analyser's score (0–4), or null while it loads or after it failed. */
  score: number | null
  className?: string
}

/**
 * The strength meter under a new-password field, shared by registration and
 * password reset: a bar coloured by the score and a "Password strength: level"
 * row. The row appears with the first typed character and stays invisible
 * until the lazily loaded analyser scores the password, so the score only
 * fills it in and never moves the fields and buttons below it.
 */
export function PasswordStrengthMeter({ password, score, className }: PasswordStrengthMeterProps) {
  const { t } = useTranslation()
  if (!password) return null

  const level = strengthLevel(score)
  const label =
    level === null
      ? null
      : [
          t("auth:register.passwordStrengthLevel.veryWeak"),
          t("auth:register.passwordStrengthLevel.weak"),
          t("auth:register.passwordStrengthLevel.medium"),
          t("auth:register.passwordStrengthLevel.good"),
          t("auth:register.passwordStrengthLevel.excellent"),
        ][level]

  return (
    <div
      data-password-strength={level ?? "pending"}
      className={cn("flex flex-col gap-1", level === null && "invisible", className)}
    >
      {/* The bar pictures the level the text row states; assistive technology
          reads the row, so the bar is hidden from it rather than named. */}
      <ProgressBar
        value={level === null ? null : PASSWORD_STRENGTH_PERCENT[level]}
        aria-hidden="true"
        className="h-1.5"
        barClassName={level === null ? undefined : TONE_CLASS_NAMES[passwordStrengthTone(level)]}
      />
      <div className="flex items-center justify-between gap-4 text-xs">
        <span className="text-text-secondary">{t("auth:register.passwordStrength")}</span>
        {/* A no-break space keeps the row's height until a level exists. */}
        <span className="font-medium text-text-primary">{label ?? "\u00a0"}</span>
      </div>
    </div>
  )
}
