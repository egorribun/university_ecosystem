import { createPortal } from "react-dom"
import { useEffect, useCallback, useSyncExternalStore } from "react"
import { Link } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { X } from "lucide-react"
import { m } from "framer-motion"
import { cn } from "@/utils/cn"
import { useAppShell } from "@/contexts/AppShellContext"
import { useSwipeGesture } from "@/hooks/useSwipeGesture"
import { ACCOUNT_MENU_TARGETS } from "./AccountMenu"
import { MobileDrawerProfile } from "./MobileDrawerProfile"
import { MobileDrawerQuickActions } from "./MobileDrawerQuickActions"
import { type NavbarGo } from "./useNavbarLogic"
import { springSoft } from "@/utils/animations"
import type { User } from "@/types/User"

interface MenuLink {
  to: string
  label: string
  icon?: React.ElementType
}

interface MobileMenuProps {
  isOpen: boolean
  onClose: () => void
  menuLinks: MenuLink[]
  isActive: (to: string) => boolean
  go: NavbarGo
  user: User | null
  isAuth: boolean
  prefersReducedMotion: boolean
  drawerTrapRef: React.RefObject<HTMLDivElement | null>
}

const subscribeToNothing = () => () => {}
const getClientSnapshot = () => true
const getServerSnapshot = () => false

const drawerSpring = {
  type: "spring" as const,
  stiffness: 300,
  damping: 28,
  mass: 0.8,
}

/** Keep a swipe gesture from translating the drawer outside the viewport. */
export const getMobileDrawerOffset = (dragOffset: number): number =>
  Number.isNaN(dragOffset) ? 0 : Math.max(0, dragOffset)

/** Trigger the shell-owned notification button when it is mounted. */
export const clickGlobalNotifications = (): void => {
  const trigger = document.getElementById("global-notifications-btn")
  trigger?.click()
}

export function MobileMenu({
  isOpen,
  onClose,
  menuLinks,
  isActive,
  go,
  user,
  isAuth,
  prefersReducedMotion,
  drawerTrapRef,
}: MobileMenuProps) {
  const { t } = useTranslation(["navigation"])
  const { setOverlayState } = useAppShell()

  const handleClose = useCallback(() => onClose(), [onClose])

  const { dragOffset, handlers } = useSwipeGesture({
    direction: "right",
    threshold: 80,
    onSwipeClose: handleClose,
    enabled: isOpen,
  })

  // Lock page scrolling while open; the drawer and its scrim stay solid, so
  // the page behind is never blurred.
  useEffect(() => {
    if (isOpen) {
      setOverlayState("mobile-drawer", {
        scrollLocked: true,
        blurred: false,
      })
    } else {
      setOverlayState("mobile-drawer", null)
    }
    return () => {
      setOverlayState("mobile-drawer", null)
    }
  }, [isOpen, setOverlayState])

  // Handle Escape key globally
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isOpen && !e.defaultPrevented) {
        onClose()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [isOpen, onClose])

  const handleSearch = () => {
    onClose()
    // Trigger Cmd+K search dialog. SearchDialog listens on document; an event
    // dispatched on window never reaches document listeners.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }))
  }

  const isClient = useSyncExternalStore(subscribeToNothing, getClientSnapshot, getServerSnapshot)

  // Keep the trigger's ID reference valid without mounting a closed dialog.
  if (!isOpen || !isClient) {
    return <div id="mobile-drawer" hidden />
  }

  return createPortal(
    <>
      {/* Scrim */}
      <m.button
        type="button"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.2 }}
        className="fixed inset-0 z-overlay h-full w-full border-none p-0 cursor-default outline-none bg-(--drawer-overlay)"
        onClick={onClose}
        aria-label={t("navigation:aria.closeMenu")}
        data-testid="mobile-menu-backdrop"
        tabIndex={-1}
      />

      {/* Drawer — slides from RIGHT */}
      <m.div
        id="mobile-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mobile-drawer-title"
        aria-describedby="mobile-drawer-description"
        ref={drawerTrapRef}
        initial={{ x: "100%" }}
        animate={{ x: getMobileDrawerOffset(dragOffset) }}
        transition={prefersReducedMotion ? { duration: 0 } : drawerSpring}
        className={cn(
          "fixed inset-y-0 right-0 z-overlay flex h-dvh max-h-dvh flex-col",
          "w-(--drawer-w) max-w-(--drawer-w-max)",
          "pt-[env(safe-area-inset-top,0px)] pr-[env(safe-area-inset-right,0px)] pb-[env(safe-area-inset-bottom,0px)]",
          "border-l border-border-subtle bg-surface text-text-primary shadow-md"
        )}
        tabIndex={-1}
        {...handlers}
      >
        <h2 id="mobile-drawer-title" className="sr-only">
          {t("navigation:aria.mobileMenu")}
        </h2>
        <p id="mobile-drawer-description" className="sr-only">
          {t("navigation:aria.mobileMenuDescription")}
        </p>

        {/* Close button */}
        <div className="flex items-center justify-end px-4 pt-3 pb-1">
          <m.button
            type="button"
            whileTap={prefersReducedMotion ? undefined : { scale: 0.9 }}
            transition={prefersReducedMotion ? { duration: 0 } : springSoft}
            onClick={onClose}
            className="flex size-11 items-center justify-center rounded-xl border-none bg-transparent text-(--text-secondary) transition-[transform,opacity,background-color,color] duration-200 hover:bg-(--bg-surface-hover)/[calc(var(--opacity-soft)*100%)] hover:text-(--text-primary) cursor-pointer"
            aria-label={t("navigation:aria.closeMenu")}
          >
            <X size={20} aria-hidden="true" />
          </m.button>
        </div>

        {/* Account card — opens Settings → Account, like the account menu */}
        {isAuth && user && (
          <div className="px-2 pb-2">
            <MobileDrawerProfile
              user={user}
              onProfileClick={() => {
                onClose()
                go(ACCOUNT_MENU_TARGETS.account.to, ACCOUNT_MENU_TARGETS.account.search)
              }}
              t={t}
            />
          </div>
        )}

        {/* Quick actions */}
        <MobileDrawerQuickActions
          onSearch={handleSearch}
          onNotifications={() => {
            onClose()
            clickGlobalNotifications()
          }}
          onSettings={() => {
            onClose()
            go(ACCOUNT_MENU_TARGETS.settings.to, ACCOUNT_MENU_TARGETS.settings.search)
          }}
          prefersReducedMotion={prefersReducedMotion}
          t={t}
        />

        <div className="mx-4 my-2 h-px bg-border-subtle" aria-hidden="true" />

        {/* Navigation items */}
        <nav
          className="flex-1 overflow-y-auto px-3 py-2"
          aria-label={t("navigation:aria.mobileMenu")}
        >
          <ul className="flex flex-col gap-1">
            {menuLinks.map((item, index) => {
              const Icon = item.icon
              const active = isActive(item.to)
              // Native view-transition snapshots can intercept subsequent taps.
              return (
                <m.li
                  key={item.to}
                  initial={prefersReducedMotion ? false : { opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={
                    prefersReducedMotion
                      ? { duration: 0 }
                      : { delay: 0.05 + index * 0.03, ...springSoft }
                  }
                >
                  <Link
                    id={`mobile-nav-link-${item.to.replace(/\//g, "") || "home"}`}
                    to={item.to}
                    viewTransition={false}
                    onClick={onClose}
                    className="mobile-nav-link"
                    data-active={active || undefined}
                  >
                    {Icon && (
                      <Icon
                        className="mobile-nav-link-icon shrink-0"
                        size={18}
                        aria-hidden="true"
                      />
                    )}
                    {item.label}
                  </Link>
                </m.li>
              )
            })}
          </ul>
        </nav>

        {/* Footer */}
        <div className="border-t border-border-subtle px-6 py-4">
          <div className="text-center text-xs text-(--text-tertiary)">
            © {new Date().getFullYear()} {t("navigation:brandName")}
          </div>
        </div>
      </m.div>
    </>,
    document.body
  )
}
