import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { m, AnimatePresence } from "framer-motion"
import { useTranslation } from "react-i18next"
import { WifiOff } from "lucide-react"
import { useRouter } from "@tanstack/react-router"
import type { AnyRouter } from "@tanstack/router-core"
import { APP_HYDRATED_EVENT } from "@/app/hydration"
import { registerLayoutOfflineBanner } from "./feedback/OfflineIndicator"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { fadeVariants } from "@/utils/animations"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

type LayoutProps = {
  children: ReactNode
}

// React subscribes and reads the client snapshot only in a browser.
const subscribeToAppHydration = (onStoreChange: () => void) => {
  window.addEventListener(APP_HYDRATED_EVENT, onStoreChange)
  return () => window.removeEventListener(APP_HYDRATED_EVENT, onStoreChange)
}

const getAppHydrationSnapshot = () => window.__APP_HYDRATED === true
const getServerAppHydrationSnapshot = () => false

const Layout = ({ children }: LayoutProps) => {
  const appHydrated = useSyncExternalStore(
    subscribeToAppHydration,
    getAppHydrationSnapshot,
    getServerAppHydrationSnapshot
  )
  // Absent only outside a RouterProvider (isolated component renders).
  const router: AnyRouter | undefined = useRouter({ warn: false })
  // A route change renders its page while the router still reports the page
  // it is leaving as resolved. The first page of a document has no other page
  // behind it, whether it was server-rendered, rendered on the client after
  // hydration (`ssr: false` and `data-only` routes), or mounted only once its
  // suspended content resumed. Framer Motion reads `initial` once, so capture
  // the answer at mount.
  const [mountedByNavigation] = useState(() => {
    if (!router) return false
    const { location, resolvedLocation } = router.state
    return resolvedLocation !== undefined && resolvedLocation.pathname !== location.pathname
  })
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const isOnline = useOnlineStatus()
  useEffect(() => registerLayoutOfflineBanner(), [])
  const { t } = useTranslation("system")
  const isLhci = import.meta.env.VITE_LHCI === "true"
  // A fading page stays clickable while it is still translucent, and
  // `MotionConfig reducedMotion="user"` keeps opacity animations, so reduced
  // motion skips the entrance entirely.
  const animateEntrance = appHydrated && mountedByNavigation && !prefersReducedMotion && !isLhci

  // (a11y/ARIA): switched `<m.main id="main">` to
  // `<m.div>` to fix duplicate main landmark — MainLayout already
  // provides `<main id="main-content">` at the page level. The inner
  // `id="main"` was orphan in production (only `tests/accessibility/skipLink.test.tsx`
  // referenced it via fixture HTML; production skip link points at
  // `#main-content`). Closes axe `landmark-no-duplicate-main` +
  // `landmark-main-is-top-level` + `landmark-unique` violations on /schedule
  // (and same global issue on every page using PageLayout — 10+ callsites).
  return (
    <m.div
      data-scroll-root
      tabIndex={-1}
      // The server and hydration snapshots stay visible for the first document.
      // Later client route mounts retain the composed entrance animation.
      initial={animateEntrance ? "hidden" : false}
      animate="visible"
      exit="exit"
      variants={fadeVariants}
      className="box-border min-h-screen w-full bg-page text-text-primary"
    >
      <AnimatePresence>
        {!isOnline && (
          <m.div
            data-testid="offline-banner"
            role="status"
            aria-live="polite"
            initial={reducedMotionInitial(prefersReducedMotion, { height: 0, opacity: 0 })}
            animate={{ height: "auto", opacity: 1 }}
            exit={reducedMotionExit(prefersReducedMotion, { height: 0, opacity: 0 })}
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
            className="sticky top-0 z-sticky flex w-full items-center justify-center gap-2 bg-warning-bg py-1 text-badge font-semibold text-warning-text"
          >
            <WifiOff className="size-(--size-icon-sm)" aria-hidden="true" />
            <span>{t("offlineIndicator.offline")}</span>
          </m.div>
        )}
      </AnimatePresence>
      {children}
    </m.div>
  )
}

export default Layout
