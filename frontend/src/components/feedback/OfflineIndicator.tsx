import { useEffect, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { WifiOff, Wifi } from "lucide-react"
import { useTranslation } from "react-i18next"
import { cn } from "@/utils/cn"
import { TIMEOUTS } from "@/config/timeouts"

let layoutOfflineBannerCount = 0
const layoutOfflineBannerListeners = new Set<() => void>()

function notifyLayoutOfflineBannerListeners(): void {
  for (const listener of layoutOfflineBannerListeners) {
    listener()
  }
}

export function registerLayoutOfflineBanner(): () => void {
  layoutOfflineBannerCount += 1
  notifyLayoutOfflineBannerListeners()
  return () => {
    layoutOfflineBannerCount = Math.max(0, layoutOfflineBannerCount - 1)
    notifyLayoutOfflineBannerListeners()
  }
}

function subscribeLayoutOfflineBanner(listener: () => void): () => void {
  layoutOfflineBannerListeners.add(listener)
  return () => {
    layoutOfflineBannerListeners.delete(listener)
  }
}

function getLayoutOfflineBannerSnapshot(): boolean {
  return layoutOfflineBannerCount > 0
}

/**
 * Displays a toast notification when the user goes offline.
 * Uses the browser's online/offline events for detection.
 */
export function OfflineIndicator() {
  const [mounted, setMounted] = useState(false)
  const [statusReady, setStatusReady] = useState(false)
  const [isOffline, setIsOffline] = useState(false)
  // Keep the initial browser render deterministic for hydration while making
  // the initial connection state the source of truth for visibility.
  const [show, setShow] = useState(isOffline)
  const hasLayoutOfflineBanner = useSyncExternalStore(
    subscribeLayoutOfflineBanner,
    getLayoutOfflineBannerSnapshot,
    getLayoutOfflineBannerSnapshot
  )
  const { t } = useTranslation("system")

  useEffect(() => {
    setMounted(true)
    // Check initial state
    const initialOffline = typeof navigator !== "undefined" && !navigator.onLine
    setIsOffline(initialOffline)
    if (initialOffline) {
      setShow(true)
    }

    const handleOnline = () => {
      setIsOffline(false)
      setShow(true) // Briefly show "back online" message
    }

    const handleOffline = () => {
      setIsOffline(true)
      setShow(true)
    }

    window.addEventListener("online", handleOnline)
    window.addEventListener("offline", handleOffline)

    return () => {
      window.removeEventListener("online", handleOnline)
      window.removeEventListener("offline", handleOffline)
    }
  }, [])

  useEffect(() => {
    // The listeners already run, but publish text only after the region exists.
    if (mounted) setStatusReady(true)
  }, [mounted])

  // Hide after showing online state
  useEffect(() => {
    if (!isOffline && show) {
      const timer = setTimeout(() => setShow(false), TIMEOUTS.OFFLINE_INDICATOR)
      return () => clearTimeout(timer)
    }
  }, [isOffline, show])

  // Leave server and pre-hydration markup unchanged, but keep the client
  // status region mounted even when there is no visible toast.
  if (!mounted || typeof document === "undefined") return null

  // Avoid rendering a duplicate offline toast when Layout's top offline banner
  // is already active in the document; always show the "back online" recovery
  // toast and standalone renders (e.g. routes without Layout).
  const layoutBannerPresent = isOffline && hasLayoutOfflineBanner

  return createPortal(
    <div role="status" aria-live="polite" aria-atomic="true">
      {statusReady && show && !layoutBannerPresent && (
        <div
          data-testid="offline-indicator-toast"
          className={cn(
            // Centred by auto margins between both edges, so the entrance
            // slide owns the transform alone.
            "fixed inset-x-0 bottom-[calc(var(--bottom-nav-h)+var(--safe-area-bottom)+1rem)] md:bottom-6 z-toast mx-auto w-fit",
            "flex items-center gap-2 rounded-lg px-4 py-2.5",
            "text-sm font-medium shadow-md border",
            "transition-opacity duration-slow ease-out animate-fade-in motion-reduce:transition-none motion-reduce:animate-none",
            isOffline
              ? "bg-(--warning-bg) border-(--warning-text)/[calc(var(--opacity-dim)*100%)] text-(--warning-text)"
              : "bg-(--success-bg) border-(--success-text)/[calc(var(--opacity-dim)*100%)] text-(--success-text)"
          )}
        >
          {isOffline ? (
            <>
              <WifiOff className="h-4 w-4" aria-hidden="true" />
              <span>{t("offlineIndicator.offline")}</span>
            </>
          ) : (
            <>
              <Wifi className="h-4 w-4" aria-hidden="true" />
              <span>{t("offlineIndicator.online")}</span>
            </>
          )}
        </div>
      )}
    </div>,
    document.body
  )
}
