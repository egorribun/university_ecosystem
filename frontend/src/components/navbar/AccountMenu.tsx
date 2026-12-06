import { useMemo } from "react"
import { LogOut, Settings as SettingsIcon, UserRound } from "lucide-react"
import { ActionMenu, type ActionMenuItem } from "@/components/ui/ActionMenu"
import SmartImage from "@/components/media/SmartImage"
import Snackbar from "@/components/ui/Snackbar"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { type User } from "@/types/User"
import { parseCacheVersion } from "@/utils/cache"
import { cn } from "@/utils/cn"
import { type NavbarGo } from "./useNavbarLogic"

export const ACCOUNT_MENU_TRIGGER_ID = "navbar-account-btn"
export const ACCOUNT_MENU_ID = "navbar-account-menu"
/** Long enough to read the sign-out failure and reach the menu again. */
const LOGOUT_FEEDBACK_MS = 6_000

/**
 * Where the account menu leads. Account opens Settings on its default Account
 * tab (the router strips the default, so the URL is plain `/settings`);
 * Settings opens the General tab. The tab ids are the Settings route's
 * `SETTINGS_TAB` values; shared components cannot import that feature schema,
 * so AccountMenu.test.tsx pins the two against each other.
 */
export const ACCOUNT_MENU_TARGETS = {
  account: { to: "/settings", search: { tab: "account" } },
  settings: { to: "/settings", search: { tab: "general" } },
} as const

/** The subset of i18next's `t` the account menu calls (plain and `{ name }` interpolation). */
export type AccountMenuTranslate = {
  (key: string): string
  (key: string, options: { name: string }): string
}

interface AccountMenuProps {
  user: User
  go: NavbarGo
  onLogout: () => void
  t: AccountMenuTranslate
  /** Size classes for the avatar inside the 44px trigger. */
  avatarClassName?: string
}

/** The identity shown above the menu items: name first, then email. */
export function AccountMenuIdentity({ user }: { user: Pick<User, "full_name" | "email"> }) {
  const name = user.full_name?.trim()
  const email = user.email?.trim()
  if (!name && !email) return null
  return (
    <div className="min-w-0">
      {name ? <p className="truncate text-sm font-medium text-text-primary">{name}</p> : null}
      {email ? <p className="truncate text-xs text-text-secondary">{email}</p> : null}
    </div>
  )
}

/**
 * Header avatar that opens the account menu: Account, Settings and Sign out.
 * Built on the shared ActionMenu, so it inherits the menu-button keyboard
 * contract (arrow keys, Home/End, Escape back to the trigger) and its
 * aria-haspopup/aria-expanded/aria-controls relationships. Sign out stays
 * disabled while its sign-out is in flight, and one that did not finish says so.
 */
export function AccountMenu({
  user,
  go,
  onLogout,
  t,
  avatarClassName = "size-9",
}: AccountMenuProps) {
  const avatarCacheV = useMemo(() => {
    const raw = user.avatar_updated_at ?? user.avatar_version ?? user.updated_at ?? undefined
    return parseCacheVersion(raw)
  }, [user])

  const avatarSource = user.avatar_url || ""
  const hasAvatar = Boolean(avatarSource)
  const avatarAlt = user.full_name
    ? t("navigation:aria.profileAvatarNamed", { name: user.full_name })
    : t("navigation:aria.profileAvatar")
  const hasIdentity = Boolean(user.full_name?.trim() || user.email?.trim())
  const logoutPending = useLogoutNoticeStore((state) => state.pending)
  const logoutFailed = useLogoutNoticeStore((state) => state.failed)
  const clearLogoutFailed = useLogoutNoticeStore((state) => state.clearFailed)

  const items: ActionMenuItem[] = [
    {
      label: t("navigation:menu.account"),
      icon: <UserRound className="size-4" aria-hidden="true" />,
      onClick: () => go(ACCOUNT_MENU_TARGETS.account.to, ACCOUNT_MENU_TARGETS.account.search),
    },
    {
      label: t("navigation:menu.settings"),
      icon: <SettingsIcon className="size-4" aria-hidden="true" />,
      onClick: () => go(ACCOUNT_MENU_TARGETS.settings.to, ACCOUNT_MENU_TARGETS.settings.search),
    },
    {
      label: t("navigation:menu.logout"),
      icon: <LogOut className="size-4" aria-hidden="true" />,
      onClick: onLogout,
      disabled: logoutPending,
    },
  ]

  return (
    <>
      <ActionMenu
        items={items}
        triggerId={ACCOUNT_MENU_TRIGGER_ID}
        menuId={ACCOUNT_MENU_ID}
        ariaLabel={t("navigation:aria.accountMenu")}
        placement="bottom-end"
        // It opens over the hero card: the raised surface separates it in dark.
        surface="raised"
        menuClassName="w-64 max-w-[calc(100vw-2rem)]"
        triggerClassName="shrink-0 p-0"
        header={hasIdentity ? <AccountMenuIdentity user={user} /> : undefined}
        trigger={
          <SmartImage
            srcRaw={hasAvatar ? avatarSource : AVATAR_PLACEHOLDER_URL}
            cacheV={hasAvatar ? avatarCacheV : undefined}
            fallback={AVATAR_PLACEHOLDER_URL}
            alt={avatarAlt}
            className={cn(
              "pointer-events-none block shrink-0 rounded-full border border-border-subtle bg-surface object-cover",
              avatarClassName
            )}
          />
        }
      />
      <Snackbar
        open={logoutFailed}
        message={t("navigation:menu.logoutFailed")}
        onClose={clearLogoutFailed}
        duration={LOGOUT_FEEDBACK_MS}
      />
    </>
  )
}
