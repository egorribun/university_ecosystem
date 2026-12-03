import { MapPin } from "lucide-react"
import { useTranslation } from "react-i18next"
import FadeSection from "@/components/motion/FadeSection"

/**
 * MapHeader — unified page header matching News/Schedule/Events/Activity pattern.
 * Icon: h-11 w-11, hidden on mobile. Badge: inline in h1 at 0.6em.
 * FIX-109-05: aligned to cross-page header standard (Wave 73 pattern).
 */
export function MapHeader() {
  const { t } = useTranslation("map")

  return (
    <header className="mb-6 sm:mb-8">
      <FadeSection delay="60ms" className="flex items-center gap-2 sm:gap-3">
        <div className="hidden sm:flex h-11 w-11 items-center justify-center rounded-lg border border-border-subtle bg-surface text-text-primary shrink-0">
          <MapPin size={20} strokeWidth={2.2} />
        </div>
        <h1 className="text-2xl font-semibold tracking-tight text-text-primary">
          {t("page.title")}
          <span
            className="ml-2 inline-flex items-center justify-center rounded-full border border-border-subtle bg-surface px-2 py-0.5 align-middle font-medium text-(--map-badge-text) leading-none"
            style={{ fontSize: "0.6em" }}
          >
            {t("page.badge")}
          </span>
        </h1>
      </FadeSection>
    </header>
  )
}
