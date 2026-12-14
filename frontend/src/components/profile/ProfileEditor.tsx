import type { ReactNode, Ref } from "react"
import { useTranslation } from "react-i18next"
import { cn } from "@/utils/cn"
import type { User } from "@/types/User"
import { AchievementsEditor } from "./AchievementsEditor"
import { profilePrimaryButtonClassName, profileSecondaryButtonClassName } from "./profileUtils"

type ProfileEditorProps = {
  user: User | null
  fullName: string
  fullNameInputRef?: Ref<HTMLInputElement>
  setFullName: (val: string) => void
  email: string
  setEmail: (val: string) => void
  telegram: string
  setTelegram: (val: string) => void
  about: string
  setAbout: (val: string) => void
  recordBookNumber: string
  setRecordBookNumber: (val: string) => void
  status: string
  setStatus: (val: string) => void
  institute: string
  setInstitute: (val: string) => void
  course: string
  setCourse: (val: string) => void
  educationLevel: string
  setEducationLevel: (val: string) => void
  track: string
  setTrack: (val: string) => void
  program: string
  setProgram: (val: string) => void
  achievements: string
  setAchievements: (val: string) => void
  department: string
  setDepartment: (val: string) => void
  position: string
  setPosition: (val: string) => void
  saving: boolean
  saveDisabled?: boolean
  onSave: () => void
  onCancel: () => void
}

// Editable fields sit on the input fill with the stronger border, so they
// read as fields on the card in both themes; the read-only email below drops
// both and reads as plain, quieter text.
const controlClassName =
  "w-full rounded-md border border-border-strong bg-(--input-bg) px-3 py-2 text-sm text-text-primary placeholder:text-text-tertiary transition-colors duration-fast focus:border-brand focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"

function Field({
  id,
  label,
  hint,
  wide = false,
  children,
}: {
  id: string
  label: string
  hint?: string
  wide?: boolean
  children: ReactNode
}) {
  return (
    <div className={cn("flex flex-col gap-1.5", wide && "sm:col-span-2")}>
      <label htmlFor={id} className="text-sm font-medium text-text-primary">
        {label}
      </label>
      {children}
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-text-secondary">
          {hint}
        </p>
      )}
    </div>
  )
}

export const ProfileEditor = ({
  user,
  fullName,
  fullNameInputRef,
  setFullName,
  email,
  telegram,
  setTelegram,
  about,
  setAbout,
  recordBookNumber,
  setRecordBookNumber,
  status,
  setStatus,
  institute,
  setInstitute,
  course,
  setCourse,
  educationLevel,
  setEducationLevel,
  track,
  setTrack,
  program,
  setProgram,
  achievements,
  setAchievements,
  department,
  setDepartment,
  position,
  setPosition,
  saving,
  saveDisabled,
  onSave,
  onCancel,
}: ProfileEditorProps) => {
  const { t } = useTranslation(["profile"])

  const textInput = (
    id: string,
    value: string,
    onChange: (value: string) => void,
    maxLength: number
  ) => (
    <input
      id={id}
      type="text"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      maxLength={maxLength}
      className={controlClassName}
    />
  )
  // The name is what the rest of the app shows for the account; a blank one is
  // rejected here instead of by the server.
  const nameMissing = fullName.trim() === ""

  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field
          id="profile-full-name"
          label={t("profile:form.name")}
          hint={nameMissing ? t("auth:fieldErrors.nameInvalid") : undefined}
          wide
        >
          <input
            id="profile-full-name"
            ref={fullNameInputRef}
            type="text"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            maxLength={120}
            aria-invalid={nameMissing}
            aria-describedby={nameMissing ? "profile-full-name-hint" : undefined}
            className={controlClassName}
          />
        </Field>

        <Field
          id="profile-email"
          label={t("profile:form.email")}
          hint={t("profile:form.emailHint")}
        >
          <input
            id="profile-email"
            aria-describedby="profile-email-hint"
            type="email"
            value={email}
            readOnly
            className={cn(
              controlClassName,
              "read-only:cursor-not-allowed read-only:border-border-subtle read-only:bg-transparent read-only:text-text-secondary"
            )}
          />
        </Field>

        <Field
          id="profile-telegram"
          label={t("profile:form.telegram")}
          hint={t("profile:form.telegramHint")}
        >
          <input
            id="profile-telegram"
            aria-describedby="profile-telegram-hint"
            type="text"
            value={telegram}
            onChange={(e) => setTelegram(e.target.value)}
            maxLength={128}
            className={controlClassName}
          />
        </Field>

        {user?.role === "teacher" && (
          <>
            <Field id="profile-department" label={t("profile:form.department")}>
              {textInput("profile-department", department, setDepartment, 256)}
            </Field>
            <Field id="profile-position" label={t("profile:form.position")}>
              {textInput("profile-position", position, setPosition, 256)}
            </Field>
          </>
        )}

        {user?.role === "student" && (
          <>
            <Field id="profile-about" label={t("profile:form.about")} wide>
              <textarea
                id="profile-about"
                value={about}
                onChange={(e) => setAbout(e.target.value)}
                maxLength={4096}
                rows={3}
                className={cn(controlClassName, "min-h-20 resize-y")}
              />
            </Field>
            <Field id="profile-record-book-number" label={t("profile:form.recordBookNumber")}>
              {textInput("profile-record-book-number", recordBookNumber, setRecordBookNumber, 64)}
            </Field>
            <Field id="profile-status" label={t("profile:form.status")}>
              {textInput("profile-status", status, setStatus, 256)}
            </Field>
            <Field id="profile-institute" label={t("profile:form.institute")}>
              {textInput("profile-institute", institute, setInstitute, 512)}
            </Field>
            <Field id="profile-course" label={t("profile:form.course")}>
              {textInput("profile-course", course, setCourse, 64)}
            </Field>
            <Field id="profile-education-level" label={t("profile:form.educationLevel")}>
              {textInput("profile-education-level", educationLevel, setEducationLevel, 128)}
            </Field>
            <Field id="profile-track" label={t("profile:form.track")}>
              {textInput("profile-track", track, setTrack, 256)}
            </Field>
            <Field id="profile-program" label={t("profile:form.program")} wide>
              {textInput("profile-program", program, setProgram, 512)}
            </Field>
            {/* Each record gets its own fields, so the stored
                `name | issuer | date` text never shows and the group grows
                with its content. */}
            <div
              role="group"
              aria-labelledby="profile-achievements-label"
              className="flex flex-col gap-1.5 sm:col-span-2"
            >
              <p
                id="profile-achievements-label"
                className="m-0 text-sm font-medium text-text-primary"
              >
                {t("profile:form.achievements")}
              </p>
              <AchievementsEditor
                value={achievements}
                onChange={setAchievements}
                controlClassName={controlClassName}
              />
            </div>
          </>
        )}
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <button
          type="button"
          onClick={onSave}
          disabled={saving || saveDisabled || nameMissing}
          className={profilePrimaryButtonClassName}
        >
          {saving ? t("profile:form.saving") : t("profile:form.save")}
        </button>
        <button type="button" onClick={onCancel} className={profileSecondaryButtonClassName}>
          {t("profile:form.cancel")}
        </button>
      </div>
    </div>
  )
}
