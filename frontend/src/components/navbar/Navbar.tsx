import { lazy, Suspense, useEffect, useState } from "react"
import { cn } from "@/utils/cn"
import { WidgetErrorBoundary } from "@/components/error/WidgetErrorBoundary"
import { NavbarLogo } from "./NavbarLogo"
import { NavbarActions } from "./NavbarActions"
import { useNavbarLogic } from "./useNavbarLogic"
import { NavbarPill } from "./NavbarPill"
import { useNavbarMorph } from "./useNavbarMorph"

const loadMobileMenu = () => import("./MobileMenu")
let cachedMobileMenu = lazy(loadMobileMenu)
const getMobileMenu = () => cachedMobileMenu
const resetMobileMenu = () => {
  cachedMobileMenu = lazy(loadMobileMenu)
  return cachedMobileMenu
}
const MOBILE_DRAWER_PLACEHOLDER = <div id="mobile-drawer" hidden />
const preloadMobileMenu = () => {
  void loadMobileMenu().catch(() => undefined)
}

/**
 * Navbar — sticky, FIXED HEIGHT in all states.
 *
 * CRITICAL: The <nav> never changes height. Changing height on a sticky
 * element causes layout shift (page content jumps). Instead, the pill
 * container inside visually morphs while the nav shell stays constant.
 * This is the same technique Apple.com uses for their sticky nav.
 */
const Navbar = () => {
  const logic = useNavbarLogic()
  const {
    navRef,
    isScrolled,
    prefersReducedMotion,
    isMobile,
    markScrollFromBottom,
    isSameTarget,
    scrollToTop,
    mobileMenu,
    setMobileMenu,
    menuLinks,
    isActive,
    isAuth,
    user,
    go,
    t,
  } = logic

  const morph = useNavbarMorph(menuLinks, {
    isScrolled,
    viewport: logic.viewport,
  })

  // Keep one hysteresis-driven compact state on phone and desktop. The shell
  // retains its fixed height, so the inset phone pill cannot shift content.
  const showPill = morph.isCompact

  const [hasOpenedMobileMenu, setHasOpenedMobileMenu] = useState(false)
  const [mobileMenuAttempt, setMobileMenuAttempt] = useState(0)
  const [MobileMenu, setMobileMenuComponent] = useState(getMobileMenu)
  const shouldMountMobileMenu = mobileMenu || hasOpenedMobileMenu

  useEffect(() => {
    if (mobileMenu) setHasOpenedMobileMenu(true)
  }, [mobileMenu])

  useEffect(() => {
    if (!isMobile || hasOpenedMobileMenu) return
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
      cancelIdleCallback?: (handle: number) => void
    }
    if (typeof idleWindow.requestIdleCallback === "function") {
      const handle = idleWindow.requestIdleCallback(
        () => {
          preloadMobileMenu()
        },
        { timeout: 2_000 }
      )
      return () => {
        idleWindow.cancelIdleCallback?.(handle)
      }
    }
    const timer = window.setTimeout(() => {
      preloadMobileMenu()
    }, 200)
    return () => {
      window.clearTimeout(timer)
    }
  }, [isMobile, hasOpenedMobileMenu])

  return (
    <>
      <nav
        ref={navRef}
        style={{ boxShadow: "none" }}
        className={cn(
          "vt-navbar sticky top-0 z-(--z-navbar) w-full",
          // FIXED height — never changes, no layout shift
          "h-(--navbar-height)",
          "flex items-center justify-center",
          showPill
            ? "border-b border-transparent bg-transparent"
            : "border-b border-border-subtle bg-page"
        )}
      >
        <NavbarPill
          isCompact={showPill}
          isPhone={morph.isPhone}
          prefersReducedMotion={prefersReducedMotion}
        >
          <NavbarLogo
            t={t}
            isMobile={isMobile}
            isCompact={showPill}
            isPhone={morph.isPhone}
            prefersReducedMotion={prefersReducedMotion}
            onLogoClick={(e) => {
              if (isSameTarget("/dashboard")) {
                e.preventDefault()
                scrollToTop(prefersReducedMotion ? "auto" : "smooth")
              }
            }}
            markScrollFromBottom={markScrollFromBottom}
          />

          <NavbarActions logic={logic} morph={morph} />
        </NavbarPill>
      </nav>

      {isMobile &&
        (shouldMountMobileMenu ? (
          <WidgetErrorBoundary
            key={mobileMenuAttempt}
            widgetName="mobile-menu"
            fallback={MOBILE_DRAWER_PLACEHOLDER}
            onError={() => {
              setMobileMenu(false)
              setHasOpenedMobileMenu(false)
              setMobileMenuAttempt((attempt) => attempt + 1)
              const nextMobileMenu = resetMobileMenu()
              setMobileMenuComponent(() => nextMobileMenu)
            }}
          >
            <Suspense fallback={MOBILE_DRAWER_PLACEHOLDER}>
              <MobileMenu
                isOpen={mobileMenu}
                onClose={() => setMobileMenu(false)}
                menuLinks={menuLinks}
                isActive={isActive}
                go={go}
                user={user}
                isAuth={Boolean(isAuth)}
                prefersReducedMotion={prefersReducedMotion}
              />
            </Suspense>
          </WidgetErrorBoundary>
        ) : (
          MOBILE_DRAWER_PLACEHOLDER
        ))}
    </>
  )
}

export default Navbar
