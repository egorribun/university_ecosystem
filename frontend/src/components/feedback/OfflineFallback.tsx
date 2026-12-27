import { useEffect } from "react"
import { m } from "framer-motion"
import { useTranslation } from "react-i18next"
import { useNavigate } from "@tanstack/react-router"
import { WifiOff, Home as HomeIcon, RotateCw as RefreshIcon } from "lucide-react"
import { Button } from "@/components/ui/Button"
import useMediaQuery from "@/hooks/useMediaQuery"
import { cn } from "@/utils/cn"
import { reducedMotionInitial, reducedMotionTransition } from "@/utils/reducedMotion"

interface OfflineFallbackProps {
  onRetry?: () => void
}

/**
 * Retries by itself once the browser reports the connection again. TanStack
 * Query resumes only what it saw go offline, not what failed in a page that was
 * opened without a connection.
 */
function useRetryWhenBackOnline(onRetry: (() => void) | undefined) {
  useEffect(() => {
    if (!onRetry) return
    const retry = () => onRetry()
    window.addEventListener("online", retry)
    return () => window.removeEventListener("online", retry)
  }, [onRetry])
}

/**
 * For a card or a strip with content that was never loaded and cannot be now.
 * Silent for screen readers: the app's offline banner announces the state once.
 */
export function NoConnection({
  onRetry,
  className,
}: OfflineFallbackProps & { className?: string }) {
  const { t } = useTranslation("common")
  useRetryWhenBackOnline(onRetry)

  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-3", className)}>
      <p className="text-sm font-medium text-text-primary">{t("common:statuses.noConnection")}</p>
      {onRetry && (
        <Button type="button" size="sm" variant="outline" onClick={() => onRetry()}>
          {t("common:statuses.tryAgain")}
        </Button>
      )}
    </div>
  )
}

export function OfflineFallback({ onRetry }: OfflineFallbackProps) {
  const { t } = useTranslation("system")
  const navigate = useNavigate()
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  useRetryWhenBackOnline(onRetry)

  return (
    <div className="flex flex-col items-center justify-center px-4 py-20 text-center">
      <m.div
        initial={reducedMotionInitial(prefersReducedMotion, { scale: 0.8, opacity: 0 })}
        animate={{ scale: 1, opacity: 1 }}
        transition={reducedMotionTransition(prefersReducedMotion, {
          type: "spring",
          stiffness: 200,
          damping: 20,
        })}
        className="mb-6 flex h-16 w-16 items-center justify-center rounded-full bg-warning-bg text-warning-text"
      >
        <WifiOff size={32} aria-hidden="true" />
      </m.div>

      <m.h1
        initial={reducedMotionInitial(prefersReducedMotion, { y: 20, opacity: 0 })}
        animate={{ y: 0, opacity: 1 }}
        transition={reducedMotionTransition(prefersReducedMotion, { delay: 0.1 })}
        className="mb-3 text-2xl font-semibold tracking-tight text-text-primary"
      >
        {t("offlineFallback.title")}
      </m.h1>

      <m.p
        initial={reducedMotionInitial(prefersReducedMotion, { y: 20, opacity: 0 })}
        animate={{ y: 0, opacity: 1 }}
        transition={reducedMotionTransition(prefersReducedMotion, { delay: 0.2 })}
        className="mb-8 max-w-[28rem] leading-relaxed text-(--text-secondary)"
      >
        {t("offlineFallback.description")}
      </m.p>

      <m.div
        initial={reducedMotionInitial(prefersReducedMotion, { y: 20, opacity: 0 })}
        animate={{ y: 0, opacity: 1 }}
        transition={reducedMotionTransition(prefersReducedMotion, { delay: 0.3 })}
        className="flex flex-col gap-3 sm:flex-row"
      >
        <Button
          variant="solid"
          onClick={() => (onRetry ? onRetry() : window.location.reload())}
          leadingIcon={<RefreshIcon size={18} />}
        >
          {t("offlineFallback.retry")}
        </Button>
        <Button
          variant="outline"
          onClick={() => navigate({ to: "/" })}
          leadingIcon={<HomeIcon size={18} />}
        >
          {t("offlineFallback.backHome")}
        </Button>
      </m.div>
    </div>
  )
}
