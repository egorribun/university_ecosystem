import { useTranslation } from "react-i18next"
import { Spinner } from "@/components/ui/Spinner"

/**
 * Router-wide pending state, shown while a route's code or loader data is
 * still loading. `ssr: "data-only"` routes suspend during SSR as well, so the
 * server and the client render this same markup: it reads no browser-only
 * state. The spinner stops under `prefers-reduced-motion`; the status text
 * still announces the wait.
 */
export function RoutePendingState() {
  const { t } = useTranslation("system")

  return (
    <div
      role="status"
      aria-live="polite"
      data-route-pending=""
      className="flex min-h-dvh w-full items-center justify-center bg-page px-4 text-text-secondary"
    >
      <span className="inline-flex items-center gap-3 text-sm font-medium">
        <Spinner size="md" className="text-brand motion-reduce:animate-none" />
        {t("routePending.label")}
      </span>
    </div>
  )
}
