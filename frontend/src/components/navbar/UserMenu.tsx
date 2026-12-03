import NotificationsBell from "@/components/feedback/NotificationsBell"
import MessengerButton from "@/components/layout/MessengerButton"
import { type User } from "@/types/User"
import { Skeleton } from "@/components/ui/Skeleton"
import { cn } from "@/utils/cn"
import { AccountMenu, type AccountMenuTranslate } from "./AccountMenu"
import { type NavbarGo } from "./useNavbarLogic"

interface UserMenuProps {
  user: User | null
  isAuth: boolean
  loading: boolean
  go: NavbarGo
  onLogout: () => void
  t: AccountMenuTranslate
  isCompact?: boolean
  prefersReducedMotion?: boolean
}

/**
 * UserMenu — messenger, notifications and the account avatar menu.
 * Every child shares the pill container's 500ms ease-premium timing.
 */
export const UserMenu = ({
  user,
  isAuth,
  loading,
  go,
  onLogout,
  t,
  isCompact = false,
  prefersReducedMotion = false,
}: UserMenuProps) => {
  const rootPlacement = isCompact ? "ml-auto gap-2" : "ml-3 flex-1 justify-end gap-3"
  const dur = prefersReducedMotion ? "duration-0" : "duration-500"
  const ease = "ease-[var(--ease-premium)]"

  if (loading) {
    return (
      <div
        className={cn("flex min-w-0 items-center whitespace-nowrap", rootPlacement)}
        role="status"
        aria-busy="true"
        aria-label={t("common:aria.loadingUserMenu")}
      >
        <Skeleton className="h-9 w-9 rounded-full" />
      </div>
    )
  }

  if (!isAuth || !user) return null

  return (
    <div
      className={cn(
        "flex min-w-0 items-center whitespace-nowrap",
        rootPlacement,
        "transition-[transform,opacity]",
        dur,
        ease
      )}
    >
      <MessengerButton />
      <NotificationsBell />
      <div className={cn("flex shrink-0 items-center", isCompact ? "ml-1" : "ml-2")}>
        <AccountMenu
          user={user}
          go={go}
          onLogout={onLogout}
          t={t}
          avatarClassName={isCompact ? "size-7" : "size-9"}
        />
      </div>
    </div>
  )
}
