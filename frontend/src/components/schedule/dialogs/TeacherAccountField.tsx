import { useQuery } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import { teacherAccountsQueryOptions } from "@/api/hooks/teacherSchedule"
import { Select } from "@/components/ui/Select"
import { useAuth } from "@/contexts/AuthContext"

/** The choice "no account"; a listbox option cannot hold an empty value. */
const NONE = "none"

interface TeacherAccountFieldProps {
  id: string
  /** The dialog holding the field is open. */
  active: boolean
  value: string | null | undefined
  /** `fullName` is the chosen account's name, to fill the teacher field with. */
  onChange: (accountId: string | null, fullName?: string) => void
}

/**
 * The optional account of the lesson's teacher. An administrator picks any
 * teacher, a teacher only themselves; the server decides which.
 */
export function TeacherAccountField({ id, active, value, onChange }: TeacherAccountFieldProps) {
  const { t } = useTranslation("schedule")
  const { user } = useAuth()
  const accounts = useQuery({
    ...teacherAccountsQueryOptions(user ? String(user.id) : null),
    enabled: active && user !== null,
  })
  const listed = accounts.data ?? []
  const options = [
    { value: NONE, label: t("schedule:form.noAccount") },
    ...listed.map((account) => ({
      value: account.id,
      label: account.full_name ? `${account.full_name} (${account.email})` : account.email,
    })),
  ]
  // A link this viewer may not choose, or one whose account no longer teaches.
  if (value && !listed.some((account) => account.id === value)) {
    options.push({ value, label: t("schedule:form.otherAccount") })
  }

  return (
    <div>
      <label
        id={`${id}-label`}
        htmlFor={`${id}-trigger`}
        className="mb-2 block text-sm font-medium text-text-primary"
      >
        {t("schedule:form.teacherAccount")}
      </label>
      <Select
        id={id}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
        value={value || NONE}
        onValueChange={(next) => {
          if (next === NONE) onChange(null)
          else onChange(next, listed.find((account) => account.id === next)?.full_name)
        }}
        options={options}
      />
      <p id={`${id}-hint`} className="mt-1 text-xs text-text-secondary">
        {t("schedule:form.teacherAccountHint")}
      </p>
      {accounts.isError && (
        <p role="alert" className="mt-1 text-sm text-error-text">
          {t("schedule:form.teacherAccountsError")}
        </p>
      )}
    </div>
  )
}
