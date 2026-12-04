import SmartImage from "@/components/media/SmartImage"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import { parseCacheVersion } from "@/utils/cache"
import { useMemo } from "react"
import type { User } from "@/types/User"

interface MobileDrawerProfileProps {
  user: User
  onProfileClick: () => void
  t: (key: string) => string
}

/** Drawer identity card; it opens the account section in Settings. */
export function MobileDrawerProfile({ user, onProfileClick, t }: MobileDrawerProfileProps) {
  const avatarCacheV = useMemo(() => {
    const raw = user.avatar_updated_at ?? user.avatar_version ?? user.updated_at ?? undefined
    return parseCacheVersion(raw)
  }, [user])

  const avatarSource = user.avatar_url || ""
  const hasAvatar = Boolean(avatarSource)
  const roleKey = user.role === "admin" ? "admin" : user.role === "teacher" ? "teacher" : "student"
  const accountLabel = t("navigation:menu.account")

  return (
    <button
      type="button"
      onClick={onProfileClick}
      className="flex w-full cursor-pointer items-center gap-4 rounded-xl border-none bg-transparent p-4 text-left transition-colors duration-200 hover:bg-(--bg-surface-hover)"
      aria-label={user.full_name ? `${accountLabel}: ${user.full_name}` : accountLabel}
    >
      <SmartImage
        srcRaw={hasAvatar ? avatarSource : AVATAR_PLACEHOLDER_URL}
        cacheV={hasAvatar ? avatarCacheV : undefined}
        fallback={AVATAR_PLACEHOLDER_URL}
        alt={user.full_name || t("navigation:aria.profileAvatar")}
        className="block h-12 w-12 shrink-0 rounded-full border border-border-subtle object-cover"
      />
      <div className="flex min-w-0 flex-col">
        <span className="truncate text-base font-semibold text-(--text-primary)">
          {user.full_name}
        </span>
        {user.role && (
          <span className="mt-0.5 text-xs text-(--text-secondary)">
            {t(`navigation:role.${roleKey}`)}
          </span>
        )}
      </div>
    </button>
  )
}
