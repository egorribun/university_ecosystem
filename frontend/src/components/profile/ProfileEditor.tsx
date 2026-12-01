import type { Ref } from "react"
import { useTranslation } from "react-i18next"
import type { User } from "@/types/User"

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

  return (
    <div className="profile-card profile-panel profile-panel--primary profile-panel--editor profile-edit w-full rounded-xl sm:rounded-2xl p-4 sm:p-6 md:p-8 lg:p-10">
      <div className="flex flex-col gap-4 sm:gap-5">
        {/* Name Field */}
        <div className="flex flex-col gap-1.5 sm:gap-2">
          <label
            htmlFor="profile-full-name"
            className="text-xs sm:text-sm font-bold text-text-primary"
          >
            {t("profile:form.name")}
          </label>
          <input
            id="profile-full-name"
            ref={fullNameInputRef}
            type="text"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            maxLength={120}
            className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-(--glass-border) bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary)/[calc(var(--opacity-medium)*100%)] focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
          />
        </div>

        {/* Email Field */}
        <div className="flex flex-col gap-1.5 sm:gap-2">
          <label htmlFor="profile-email" className="text-xs sm:text-sm font-bold text-text-primary">
            {t("profile:form.email")}
          </label>
          <input
            id="profile-email"
            aria-describedby="profile-email-hint"
            type="email"
            value={email}
            readOnly
            className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) read-only:cursor-not-allowed read-only:opacity-75 focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
          />
          <p id="profile-email-hint" className="text-label-xs xs:text-xs text-text-secondary">
            {t("profile:form.emailHint")}
          </p>
        </div>

        {/* Telegram Field */}
        <div className="flex flex-col gap-1.5 sm:gap-2">
          <label
            htmlFor="profile-telegram"
            className="text-xs sm:text-sm font-bold text-text-primary"
          >
            {t("profile:form.telegram")}
          </label>
          <input
            id="profile-telegram"
            aria-describedby="profile-telegram-hint"
            type="text"
            value={telegram}
            onChange={(e) => setTelegram(e.target.value)}
            className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
          />
          <p id="profile-telegram-hint" className="text-label-xs xs:text-xs text-text-secondary">
            {t("profile:form.telegramHint")}
          </p>
        </div>

        {/* Teacher Fields */}
        {user?.role === "teacher" && (
          <>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-department"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.department")}
              </label>
              <input
                id="profile-department"
                type="text"
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-position"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.position")}
              </label>
              <input
                id="profile-position"
                type="text"
                value={position}
                onChange={(e) => setPosition(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
              />
            </div>
          </>
        )}

        {/* Student Fields */}
        {user?.role === "student" && (
          <>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-about"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.about")}
              </label>
              <textarea
                id="profile-about"
                value={about}
                onChange={(e) => setAbout(e.target.value)}
                rows={3}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast resize-y min-h-20"
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-record-book-number"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.recordBookNumber")}
              </label>
              <input
                id="profile-record-book-number"
                type="text"
                value={recordBookNumber}
                onChange={(e) => setRecordBookNumber(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-status"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.status")}
              </label>
              <input
                id="profile-status"
                type="text"
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-institute"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.institute")}
              </label>
              <input
                id="profile-institute"
                type="text"
                value={institute}
                onChange={(e) => setInstitute(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-course"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.course")}
              </label>
              <input
                id="profile-course"
                type="text"
                value={course}
                onChange={(e) => setCourse(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-education-level"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.educationLevel")}
              </label>
              <input
                id="profile-education-level"
                type="text"
                value={educationLevel}
                onChange={(e) => setEducationLevel(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-track"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.track")}
              </label>
              <input
                id="profile-track"
                type="text"
                value={track}
                onChange={(e) => setTrack(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-program"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.program")}
              </label>
              <input
                id="profile-program"
                type="text"
                value={program}
                onChange={(e) => setProgram(e.target.value)}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast"
              />
            </div>
            <div className="flex flex-col gap-1.5 sm:gap-2">
              <label
                htmlFor="profile-achievements"
                className="text-xs sm:text-sm font-bold text-text-primary"
              >
                {t("profile:form.achievements")}
              </label>
              <textarea
                id="profile-achievements"
                value={achievements}
                onChange={(e) => setAchievements(e.target.value)}
                rows={2}
                className="w-full px-3 sm:px-4 py-2 sm:py-3 text-sm sm:text-base rounded-lg sm:rounded-xl border border-glass-border bg-(--bg-surface) text-text-primary placeholder:text-(--text-secondary) focus:outline-none focus:ring-2 focus:ring-(--brand-main) focus:border-transparent transition-all duration-fast resize-y min-h-12 sm:min-h-16"
              />
            </div>
          </>
        )}

        {/* Action Buttons */}
        <div className="flex flex-col sm:flex-row gap-3 sm:gap-4 items-stretch sm:items-center pt-2">
          <button
            type="button"
            onClick={onSave}
            disabled={saving || saveDisabled}
            className="w-full sm:w-auto py-2.5 sm:py-3 px-6 sm:px-8 rounded-lg sm:rounded-xl bg-(--primary-main) text-[var(--text-inverse)] font-extrabold tracking-wide text-sm sm:text-base shadow-surface hover:shadow-surface-strong transition-all duration-base hover:-translate-y-0.5 hover:scale-(--scale-hover-subtle) active:scale-95 disabled:opacity-medium disabled:cursor-not-allowed disabled:transform-none disabled:shadow-none border border-(--primary-main)/[calc(var(--opacity-dim)*100%)]"
          >
            {saving ? t("profile:form.saving") : t("profile:form.save")}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="w-full sm:w-auto py-(--space-3) px-(--space-8) rounded-lg sm:rounded-xl border-2 border-glass-border bg-transparent hover:bg-(--bg-surface)-accent text-text-primary font-extrabold tracking-wide text-sm sm:text-base transition-all duration-base hover:-translate-y-0.5 hover:scale-[1.01] active:scale-[0.98]"
          >
            {t("profile:form.cancel")}
          </button>
        </div>
      </div>
    </div>
  )
}
