import { Check } from "lucide-react"
import { useTranslation } from "react-i18next"

import { PASSWORD_RULES } from "@/features/auth/schemas"
import { cn } from "@/utils/cn"

interface PasswordRequirementItem {
  id: string
  /** Translation key of the item's label. */
  label: string
  met: boolean
}

interface PasswordRequirementsProps {
  password: string
  /** Items shown after the policy's rules, such as "Passwords match". */
  extra?: readonly PasswordRequirementItem[]
  className?: string
}

/**
 * The live checklist under a new-password field: every rule of the server's
 * policy with its state. A met item shows a check mark instead of a dot, and
 * each item ends with a visually hidden "(met)" or "(not met)", so the state
 * never rests on colour alone.
 */
export function PasswordRequirements({
  password,
  extra = [],
  className,
}: PasswordRequirementsProps) {
  const { t } = useTranslation()
  const items: readonly PasswordRequirementItem[] = [
    ...PASSWORD_RULES.map((rule) => ({ id: rule.id, label: rule.label, met: rule.test(password) })),
    ...extra,
  ]

  return (
    <ul className={cn("flex flex-wrap gap-x-4 gap-y-1", className)}>
      {items.map((requirement) => (
        <li
          key={requirement.id}
          data-requirement={requirement.id}
          data-met={requirement.met}
          className={cn(
            "inline-flex items-center gap-1.5 text-xs",
            requirement.met ? "text-brand" : "text-[color:var(--text-secondary)]"
          )}
        >
          <span className="inline-flex size-3 items-center justify-center" aria-hidden="true">
            {requirement.met ? (
              <Check className="size-3" strokeWidth={3} />
            ) : (
              <span className="size-1.5 rounded-full bg-current" />
            )}
          </span>
          {t(requirement.label)}{" "}
          <span className="sr-only">
            {requirement.met
              ? t("auth:register.passwordChip.met")
              : t("auth:register.passwordChip.unmet")}
          </span>
        </li>
      ))}
    </ul>
  )
}
