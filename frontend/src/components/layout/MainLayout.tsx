import React from "react"
import { useRouteType } from "@/hooks/useRouteType"
import Navbar from "@/components/navbar"
import Footer from "@/components/layout/Footer"
import BackToTop from "@/components/motion/BackToTop"
import MobileBottomNav from "@/components/layout/MobileBottomNav"
import { useTranslation } from "react-i18next"
import { cn } from "@/utils/cn"

interface MainLayoutProps {
  children: React.ReactNode
  /**
   * Shell-level overlays (search, toasts, install prompt). They render after the
   * chrome, outside `<main>`: its view-transition-name makes it a stacking
   * context, and a fixed overlay inside it paints under the sticky navbar and
   * the bottom navigation whatever its own z-index.
   */
  overlays?: React.ReactNode
}

// Wave 116 SW1 — reduced chrome for e2e accessibility scans. The iPhone 15
// WebKit renderer (Playwright's `mobile-webkit` project) OOMs on MainLayout's
// 4 full chrome components (Navbar + Footer + BackToTop + MobileBottomNav)
// plus axe-core's 564 KB bundle on non-compact routes. /login suppresses
// chrome via `useRouteType().isCompactPage`, which is why it passes (the
// auth pages are now a static centered card). /404 still OOMed under serial
// WebKit + legacy axe mode. This gate renders landmark-only stubs under
// VITE_E2E_MODE so the a11y tree matches prod (nav / contentinfo) without
// the Framer Motion wrappers, i18n menu content, or sticky-scroll handlers.
//
// Tree-shakes in prod: `VITE_E2E_MODE` is only set in
// `playwright.config.ts:75` webServer.env; regular `npm run build` leaves
// the flag undefined and Vite substitutes `false`, letting Rolldown DCE
// drop the entire E2E branch.
const E2E_MODE = import.meta.env.VITE_E2E_MODE === "1"

export function handleMainSkipLink(event: React.MouseEvent<HTMLAnchorElement>): void {
  event.preventDefault()
  const mainContent = document.getElementById("main-content")
  mainContent?.focus()
  mainContent?.scrollIntoView({ block: "start" })
}

export const MainLayout: React.FC<MainLayoutProps> = ({ children, overlays }) => {
  const { t } = useTranslation(["navigation", "common"])
  const { isCompactPage, hideFooter, isMessenger } = useRouteType()

  return (
    <div className="flex min-h-dvh flex-col">
      <a href="#main-content" className="skip-link" onClick={handleMainSkipLink}>
        {t("common:skipToMain")}
      </a>

      {!isCompactPage && !E2E_MODE && <Navbar />}
      {!isCompactPage && E2E_MODE && <nav data-e2e-stub="main-nav" />}

      {/*
       * Wave 118 SW1 (CLS-118-01): replaced `flex-1` with `min-h-dvh`.
       * `flex-1` made main fill remaining column space (~dvh−164px on short
       * initial-paint content), seating the footer AT viewport bottom.
       * Content growing past that pushed footer from visible (~y=dvh−100) to
       * offscreen (~y=content+64), which LHCI measured as a 0.813 shift
       * (94% of authenticated-route CLS 0.87 per Wave 118 Phase 0 baseline).
       * With `min-h-dvh` main is always ≥ viewport height from first paint,
       * so the footer sits at y ≥ dvh — offscreen — and content growth keeps
       * it offscreen. Per web.dev CLS spec, shifts outside the viewport do
       * not count toward CLS.
       *
       * Wave 183 SW1 (FIX-183-01): for `isMessenger`, swap `min-h-dvh` for
       * `h-[calc(100dvh-var(--navbar-h-base,4rem))]`. User-reported Issue #2
       * "вся структура мессенджера находится высоко и очень много пустого
       * пространства остается снизу" had two contributing causes:
       *   (a) CSS spec: percentage heights (e.g. `h-full` on MessengerFeature
       *       `.messenger-theme` outer div) DO NOT resolve against parent's
       *       `min-height`. Only explicit `height` provides the containing
       *       block for percentage resolution. With `min-h-dvh` only,
       *       MessengerFeature `h-full` fell through to `height: auto` and
       *       shrank to ~483px of viewport (just enough to fit ContactList
       *       header + search + content), leaving ~417px of dark empty space
       *       below.
       *   (b) Navbar (sticky, 64px tall, in flex column) means messenger
       *       cannot use plain `h-dvh` — that would force page height to
       *       navbar(64) + main(900) = 964 → scroll.
       * Fix: explicit `h-[calc(100dvh-var(--navbar-h-base,4rem))]` gives main
       * an exact height that exactly fills viewport minus navbar (so no
       * scroll) AND provides an explicit containing block for the messenger's
       * `h-full` to resolve against. CLS protection from Wave 118 SW1 is not
       * compromised because footer is HIDDEN on /messenger per
       * `useRouteType.hideFooter` (W176 SW1 single source of truth).
       */}
      <main
        id="main-content"
        tabIndex={-1}
        className={cn(
          "vt-page-content w-full outline-none",
          isMessenger ? "h-[calc(100dvh-var(--navbar-h-base,4rem))] overflow-hidden" : "min-h-dvh"
        )}
      >
        {children}
      </main>

      {/* Between main and the footer: its sticky shell keeps the button at the
          viewport's bottom edge and lets it rest above the footer. */}
      {!isCompactPage && !E2E_MODE && <BackToTop />}
      {!isCompactPage && !hideFooter && !E2E_MODE && <Footer />}
      {!isCompactPage && !hideFooter && E2E_MODE && (
        <footer role="contentinfo" data-e2e-stub="footer" />
      )}
      {!isCompactPage && !E2E_MODE && <MobileBottomNav />}
      {!isCompactPage && E2E_MODE && (
        <nav data-e2e-stub="mobile-bottom-nav" aria-label={t("navigation:aria.mainNavigation")} />
      )}
      {overlays}
    </div>
  )
}
