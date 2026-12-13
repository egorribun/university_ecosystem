import type { RefObject } from "react"
import { useTranslation } from "react-i18next"
import { Copy } from "lucide-react"
import { DetailRow } from "./DetailRow"
import type { User } from "@/types/User"

type ProfileDetailsProps = {
  user: User | null
  onEmailClick?: () => void
  onTelegramClick?: () => void
  copyDisabled?: boolean
  emailButtonRef?: RefObject<HTMLButtonElement | null>
  telegramButtonRef?: RefObject<HTMLButtonElement | null>
}

// The 44px target overlaps the row through a negative block margin, so the
// Email and Telegram rows keep the same label-to-value gap as the text rows.
const copyButtonClassName =
  "-mx-1 -my-2.5 inline-flex min-h-11 max-w-full items-center gap-2 rounded-md px-1 text-left text-base text-text-primary transition-colors duration-fast hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:cursor-not-allowed disabled:opacity-medium"

/** Contact and academic data of the Account tab as a plain definition list. */
export const ProfileDetails = ({
  user,
  onEmailClick,
  onTelegramClick,
  copyDisabled,
  emailButtonRef,
  telegramButtonRef,
}: ProfileDetailsProps) => {
  const { t } = useTranslation(["profile"])
  const isStudent = user?.role === "student"
  const isTeacher = user?.role === "teacher"
  const telegram = user?.profile_detail?.telegram

  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
      <DetailRow
        label={t("profile:form.email")}
        value={
          user?.email ? (
            <button
              ref={emailButtonRef}
              type="button"
              onClick={onEmailClick}
              disabled={copyDisabled}
              title={t("profile:aria.copyEmail")}
              className={copyButtonClassName}
            >
              <span className="truncate">{user.email}</span>
              <Copy className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden="true" />
            </button>
          ) : (
            <span className="text-text-secondary">{t("profile:placeholders.email")}</span>
          )
        }
      />
      {telegram ? (
        <DetailRow
          label={t("profile:form.telegram")}
          value={
            <button
              ref={telegramButtonRef}
              type="button"
              onClick={onTelegramClick}
              disabled={copyDisabled}
              title={t("profile:aria.copyTelegram")}
              className={copyButtonClassName}
            >
              <span className="truncate">{telegram}</span>
              <Copy className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden="true" />
            </button>
          }
        />
      ) : null}
      {/* The rows follow the fields the editor offers each role, so a view never
          shows an empty row the user has no way to fill in. */}
      {isStudent ? (
        <>
          <DetailRow label={t("profile:labels.course")} value={user.education_path?.course} />
          <DetailRow
            label={t("profile:labels.recordBook")}
            value={user.education_path?.record_book_number}
          />
          <DetailRow label={t("profile:labels.institute")} value={user.education_path?.institute} />
          <DetailRow
            label={t("profile:labels.educationLevel")}
            value={user.education_path?.education_level}
          />
          <DetailRow label={t("profile:labels.track")} value={user.education_path?.track} />
          <DetailRow label={t("profile:labels.program")} value={user.education_path?.program} />
          <DetailRow
            wide
            label={t("profile:labels.about")}
            value={
              user.profile_detail?.about || (
                <span className="text-text-secondary">{t("profile:placeholders.about")}</span>
              )
            }
          />
        </>
      ) : null}
      {isTeacher ? (
        <>
          <DetailRow
            label={t("profile:labels.department")}
            value={user.profile_detail?.department}
          />
          <DetailRow label={t("profile:labels.position")} value={user.profile_detail?.position} />
        </>
      ) : null}
    </dl>
  )
}
