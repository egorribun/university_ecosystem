import { m } from "framer-motion"
import { Menu, X } from "lucide-react"
import { type NavbarLogicResult } from "./useNavbarLogic"
import { type NavbarMorphState } from "./useNavbarMorph"
import NotificationsBell from "@/components/feedback/NotificationsBell"
import MessengerButton from "@/components/layout/MessengerButton"
import { AccountMenu } from "./AccountMenu"
import { DesktopNav } from "./DesktopNav"
import { UserMenu } from "./UserMenu"
import { NavbarOverflowMenu } from "./NavbarOverflowMenu"

interface NavbarActionsProps {
  logic: NavbarLogicResult
  morph: NavbarMorphState
}

export const NavbarActions = ({ logic, morph }: NavbarActionsProps) => {
  const {
    isMobile,
    mobileMenu,
    setMobileMenu,
    isAuth,
    user,
    loading,
    onLogout,
    go,
    isActive,
    isSameTarget,
    scrollToTop,
    markScrollFromBottom,
    prefersReducedMotion,
    t,
    burgerBtnRef,
  } = logic

  const { isCompact, priorityLinks, overflowLinks } = morph

  if (isMobile) {
    const isAuthenticated = Boolean(isAuth && user)
    return (
      <div className="ml-auto flex items-center gap-(--nav-action-gap)">
        {isAuthenticated && !loading ? (
          <>
            <MessengerButton />
            <NotificationsBell />
            <AccountMenu user={user!} go={go} onLogout={onLogout} t={t} avatarClassName="size-8" />
          </>
        ) : loading ? (
          <div
            aria-busy="true"
            className="size-11 shrink-0 rounded-full bg-(--bg-surface-hover) animate-pulse motion-reduce:animate-none"
          />
        ) : null}
        <button
          type="button"
          className="nav-action-btn cursor-pointer text-text-primary"
          onClick={() => setMobileMenu((v) => !v)}
          aria-label={mobileMenu ? t("navigation:aria.closeMenu") : t("navigation:aria.openMenu")}
          aria-expanded={mobileMenu}
          aria-controls="mobile-drawer"
          ref={burgerBtnRef}
        >
          <div className="relative flex items-center justify-center nav-action-icon">
            <m.div
              initial={false}
              animate={{
                opacity: mobileMenu ? 0 : 1,
                rotate: mobileMenu ? 90 : 0,
                scale: mobileMenu ? 0.5 : 1,
              }}
              transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.2 }}
              className="absolute inset-0 flex items-center justify-center"
            >
              <Menu
                className="nav-action-icon stroke-(--text-primary)"
                strokeWidth={2.5}
                aria-hidden="true"
              />
            </m.div>
            <m.div
              initial={false}
              animate={{
                opacity: mobileMenu ? 1 : 0,
                rotate: mobileMenu ? 0 : -90,
                scale: mobileMenu ? 1 : 0.5,
              }}
              transition={prefersReducedMotion ? { duration: 0 } : { duration: 0.2 }}
              className="absolute inset-0 flex items-center justify-center"
            >
              <X
                className="nav-action-icon stroke-(--text-primary)"
                strokeWidth={2.5}
                aria-hidden="true"
              />
            </m.div>
          </div>
        </button>
      </div>
    )
  }

  return (
    <>
      <DesktopNav
        menuLinks={priorityLinks}
        isActive={isActive}
        isSameTarget={isSameTarget}
        scrollToTop={scrollToTop}
        markScrollFromBottom={markScrollFromBottom}
        prefersReducedMotion={prefersReducedMotion}
        isCompact={isCompact}
      />
      {overflowLinks.length > 0 && (
        <NavbarOverflowMenu
          items={overflowLinks}
          isActive={isActive}
          go={go}
          prefersReducedMotion={prefersReducedMotion}
          isCompact={isCompact}
        />
      )}
      <UserMenu
        user={user}
        isAuth={!!isAuth}
        loading={loading}
        go={go}
        onLogout={onLogout}
        t={t}
        isCompact={isCompact}
        prefersReducedMotion={prefersReducedMotion}
      />
    </>
  )
}
