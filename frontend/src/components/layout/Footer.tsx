import { useSyncExternalStore } from "react"
import { Link } from "@tanstack/react-router"
import { Mail } from "lucide-react"
// Keep the shared logo as a real immutable asset instead of an inline data URI.
// The source is just below Vite's default inline threshold, so importing it
// normally duplicates its base64 payload in every SSR logo/srcset occurrence
// (eight copies in the shell). `?url` emits one cacheable file and keeps the
// initial HTML small without changing the rendered image contract.
import guuLogo from "@/assets/guu_logo.png?url&no-inline"
import SmartImage from "@/components/media/SmartImage"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { getCampusDateKey } from "@/utils/campusTimezone"
import { useTranslation } from "react-i18next"

// MainLayout owns route visibility. The footer itself stays deterministic
// between SSR and hydration: no viewport hooks, ambient canvas, or glow layer.
const ACTIVE_OPTIONS = { exact: false } as const
// "My account" is the default Settings tab, which keeps `tab` out of the URL.
// Its link names `tab: undefined` and matches it explicitly, so it is active
// only while no other tab is selected; the General link keeps its subset match.
const ACCOUNT_SEARCH = { tab: undefined }
const ACCOUNT_ACTIVE_OPTIONS = { exact: false, explicitUndefined: true } as const

function TelegramIcon() {
  return (
    <svg
      aria-hidden="true"
      data-icon="telegram"
      focusable="false"
      viewBox="0 0 24 24"
      className="h-5 w-5"
    >
      <path
        fill="currentColor"
        d="M11.944 0A12 12 0 1 0 24 12 12.013 12.013 0 0 0 11.944 0Zm5.891 8.166-1.97 9.28c-.145.658-.537.818-1.084.51l-3-2.21-1.447 1.394a.759.759 0 0 1-.6.295l.213-3.05 5.56-5.022c.242-.213-.054-.334-.373-.121l-6.87 4.326-2.96-.924c-.642-.204-.657-.642.136-.953l11.57-4.458c.538-.194 1.006.131.825.933Z"
      />
    </svg>
  )
}

const subscribeToHydration = () => () => undefined
const getClientSnapshot = () => true
const getServerSnapshot = () => false

export default function Footer() {
  const { t } = useTranslation(["navigation"])
  const timeZone = useCampusTimezone()
  const isClient = useSyncExternalStore(subscribeToHydration, getClientSnapshot, getServerSnapshot)
  const now = new Date()
  const campusDateKey = getCampusDateKey(now, timeZone)
  const currentYear = campusDateKey
    ? Number(campusDateKey.slice(0, 4))
    : isClient
      ? now.getFullYear()
      : now.getUTCFullYear()

  return (
    <footer
      className="bg-footer @container relative overflow-hidden border-t border-border-subtle/[calc(var(--opacity-medium)*100%)] min-h-(--h-skeleton-row)"
      role="contentinfo"
    >
      <div className="relative z-surface mx-auto max-w-(--layout-max-wide) px-fluid-x py-(--space-8) @md:py-10">
        <div className="grid gap-6 @sm:grid-cols-2 @lg:grid-cols-4 @lg:gap-8">
          <div className="flex min-w-0 flex-col gap-3 @lg:col-span-2">
            <div className="flex items-center gap-3">
              {/* The light plate keeps the navy half of the mark visible in
                  dark mode; the mark fills 3/4 of it, as in the navbar. */}
              <div className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-(--brand-mark-plate) border border-border-subtle">
                <SmartImage
                  srcRaw={guuLogo}
                  alt={t("navigation:brandAlt")}
                  width={48}
                  height={48}
                  loading="lazy"
                  decoding="async"
                  className="h-8 w-8 object-contain"
                />
              </div>
              <h2 className="text-xl font-semibold tracking-tight text-[var(--text-on-footer)]">
                {t("navigation:brandName")}
              </h2>
            </div>
            <p className="max-w-(--w-label-xl) text-[var(--text-on-footer)] opacity-hover">
              {t("navigation:brandDescription")}
            </p>
            <div className="mt-4 flex gap-3">
              <a
                className="footer-social-btn min-h-11 min-w-11"
                href="https://t.me/GUUmsk"
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${t("navigation:footer.contactTelegram")} (${t("navigation:footer.opensNewTab")})`}
              >
                <TelegramIcon />
              </a>
              <a
                className="footer-social-btn min-h-11 min-w-11"
                href="mailto:inf@guu.ru"
                aria-label={t("navigation:footer.contactEmail")}
              >
                <Mail className="h-5 w-5" aria-hidden="true" />
              </a>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <h3 className="mb-1.5 text-sm font-semibold text-[var(--text-on-footer)]">
              {t("navigation:footer.navigationTitle")}
            </h3>
            <Link to="/dashboard" className="footer-link-premium" activeOptions={ACTIVE_OPTIONS}>
              {t("navigation:menu.dashboard")}
            </Link>
            <Link to="/news" className="footer-link-premium" activeOptions={ACTIVE_OPTIONS}>
              {t("navigation:menu.news")}
            </Link>
            <Link to="/schedule" className="footer-link-premium" activeOptions={ACTIVE_OPTIONS}>
              {t("navigation:menu.schedule")}
            </Link>
            <Link to="/events" className="footer-link-premium" activeOptions={ACTIVE_OPTIONS}>
              {t("navigation:menu.events")}
            </Link>
            <Link to="/map" className="footer-link-premium" activeOptions={ACTIVE_OPTIONS}>
              {t("navigation:menu.map")}
            </Link>
          </div>

          <div className="flex flex-col gap-1.5">
            <h3 className="mb-1.5 text-sm font-semibold text-[var(--text-on-footer)]">
              {t("navigation:footer.accountTitle")}
            </h3>
            {/* My account is the default Settings tab; Settings opens the
                General tab (the Settings route's `SETTINGS_TAB.GENERAL` id). */}
            <Link
              to="/settings"
              search={ACCOUNT_SEARCH}
              className="footer-link-premium"
              activeOptions={ACCOUNT_ACTIVE_OPTIONS}
            >
              {t("navigation:footer.myAccount")}
            </Link>
            <Link
              to="/settings"
              search={{ tab: "general" }}
              className="footer-link-premium"
              activeOptions={ACTIVE_OPTIONS}
            >
              {t("navigation:menu.settings")}
            </Link>
          </div>
        </div>

        <div className="mt-12 flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle/[calc(var(--opacity-medium)*100%)] pt-8">
          {/* 80% white keeps both lines at least 4.5:1 on the brand-hover
              footer (light) and the slate-950 footer (dark). */}
          <p className="text-sm text-[var(--text-on-footer)] opacity-hover">
            {t("navigation:footer.copyright", { year: currentYear })}
          </p>
          <p className="text-sm text-[var(--text-on-footer)] opacity-hover">
            {t("navigation:footer.careNote")}
          </p>
        </div>
      </div>
    </footer>
  )
}
