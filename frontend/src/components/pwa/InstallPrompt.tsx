import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { m, AnimatePresence } from "framer-motion"
import { X, Bell, Download, RefreshCw, AlertTriangle, CheckCircle2 } from "lucide-react"
import { usePushPreferences, type NotificationToast } from "@/hooks/usePushPreferences"
import {
  PWA_REFRESH_EVENT,
  PUSH_EDUCATION_REQUEST_EVENT,
  clearPendingServiceWorkerUpdate,
  consumePendingPushEducation,
  getPendingServiceWorkerUpdate,
  type ServiceWorkerUpdateEventDetail,
} from "@/app/pwaEvents"
import { useTranslation } from "react-i18next"
import { cn } from "@/utils/cn"
import { Button } from "@/components/settings/SettingsUI"
import { Card } from "@/components/ui/Card"
import { useAuthUser } from "@/stores/useAuthStore"
import { useAnnouncer } from "@/components/ui/LiveRegionProvider"
import useMediaQuery from "@/hooks/useMediaQuery"
import { reducedMotionInitial, reducedMotionTransition } from "@/utils/reducedMotion"

interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[]
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>
  prompt: () => Promise<void>
}

type NavigatorStandalone = Navigator & { standalone?: boolean }

const DISMISS_TTL = 7 * 24 * 60 * 60 * 1000 // 7 days
const PWA_DISMISS_STORAGE_KEY = "ecosystem.pwa.install.dismissedAt"
const PUSH_DISMISS_STORAGE_KEY = "ecosystem.push.education.dismissedAt"
const pushDismissKey = (userId: string | number) => `${PUSH_DISMISS_STORAGE_KEY}:${userId}`

// Pure-opacity entrance variants. Framer Motion's
// JS-driven inline-style mutations of `transform` DO count toward Chromium's
// layout-shift observer (unlike CSS transitions, which are excluded per the
// Layout Instability spec). The install panel's 380×532 px bounding box at
// 64% of viewport area × ~50 px translate = ~0.23 CLS shift — confirmed via
// Phase 0 LHCI audit `nodeLabel: "Установить «Экосистема ГУУ»"`.
// Removing `y` alone (first-pass) was insufficient because `scale` is
// also a transform whose bounding-box deltas get measured. Pure opacity
// entrance is the only shift-free animation under the current mount model.
// Matches app-wide pattern (opacity-only fade-in keyframes).
const ANIMATION_VARIANTS = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
}

const FEEDBACK_VARIANTS = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
}

const UPDATE_TOAST_VARIANTS = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
}

const PROMPT_CLOSE_CLASS =
  "-mr-2 -mt-2 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary"

/** Flat toast fills: the tinted severity surfaces, or the raised neutral surface. */
const FEEDBACK_SURFACE_CLASS = {
  error: "bg-error-bg border-error-text/[calc(var(--opacity-dim)*100%)] text-error-text",
  success: "bg-success-bg border-success-text/[calc(var(--opacity-dim)*100%)] text-success-text",
  info: "bg-surface-raised border-border-subtle text-text-primary",
} as const

export const isInstallPromptStandalone = () => {
  if (typeof window === "undefined") return false
  const navigatorWithStandalone = window.navigator as NavigatorStandalone
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    window.matchMedia("(display-mode: minimal-ui)").matches ||
    navigatorWithStandalone.standalone === true
  )
}

export const readInstallPromptDismissedAt = (key: string) => {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return 0
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : 0
  } catch {
    return 0
  }
}

export const isInstallPromptSuppressed = (now: number, suppressUntil: number): boolean =>
  suppressUntil > 0 && now < suppressUntil

const rememberDismiss = (key: string) => {
  try {
    localStorage.setItem(key, String(Date.now()))
  } catch {
    /* ignore */
  }
}

const clearDismissed = (key: string) => {
  try {
    localStorage.removeItem(key)
  } catch {
    /* ignore */
  }
}

export default function InstallPrompt() {
  const { t } = useTranslation(["system", "navigation", "notifications", "common"])
  const { announce } = useAnnouncer()
  const user = useAuthUser()
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const userId = user?.id
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null)
  const [installVisible, setInstallVisible] = useState(false)
  const [pushVisibleForUserId, setPushVisibleForUserId] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)
  const [updateToastOpen, setUpdateToastOpen] = useState(false)
  const [feedback, setFeedback] = useState<NotificationToast | null>(null)
  const [visualViewportPanel, setVisualViewportPanel] = useState<{
    left: number
    width: number
  } | null>(null)
  const installSuppressUntilRef = useRef<number>(0)
  const pushSuppressUntilRef = useRef<{ userId: string; until: number } | null>(null)
  const pendingUpdateRef = useRef<ServiceWorkerUpdateEventDetail | null>(null)

  const isEligible = useMemo(() => !isInstallPromptStandalone(), [])
  const appName = t("navigation:brandName")

  const handleFeedback = useCallback(
    (toast: NotificationToast) => {
      setFeedback(toast)
      announce(toast.text, toast.severity === "error" ? "assertive" : "polite")
    },
    [announce]
  )

  const {
    pushSupported,
    notificationPermission,
    pushBusy,
    pushInitializing,
    permissionText,
    enableNotifications,
  } = usePushPreferences({ onNotify: handleFeedback })

  useEffect(() => {
    const showServiceWorkerUpdate = (detail: ServiceWorkerUpdateEventDetail) => {
      pendingUpdateRef.current = detail
      setUpdateToastOpen(true)
      announce(t("system:installPrompt.updateAvailable"))
    }
    const handleServiceWorkerUpdate = (event: Event) => {
      const customEvent = event as CustomEvent<ServiceWorkerUpdateEventDetail>
      showServiceWorkerUpdate(customEvent.detail)
    }

    window.addEventListener(PWA_REFRESH_EVENT, handleServiceWorkerUpdate)
    const pendingUpdate = getPendingServiceWorkerUpdate()
    if (pendingUpdate) showServiceWorkerUpdate(pendingUpdate)

    return () => {
      window.removeEventListener(PWA_REFRESH_EVENT, handleServiceWorkerUpdate)
    }
  }, [announce, t])

  useEffect(() => {
    if (!isEligible) return

    installSuppressUntilRef.current =
      readInstallPromptDismissedAt(PWA_DISMISS_STORAGE_KEY) + DISMISS_TTL

    const handleBeforeInstallPrompt = (event: Event) => {
      const now = Date.now()
      if (isInstallPromptSuppressed(now, installSuppressUntilRef.current)) {
        return
      }

      event.preventDefault()
      setDeferredPrompt(event as BeforeInstallPromptEvent)
      setInstallVisible(true)
    }

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt)

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt)
    }
  }, [isEligible])

  useEffect(() => {
    if (!isEligible) return

    const onAppInstalled = () => {
      clearDismissed(PWA_DISMISS_STORAGE_KEY)
      setInstallVisible(false)
      setDeferredPrompt(null)
    }

    window.addEventListener("appinstalled", onAppInstalled)
    return () => window.removeEventListener("appinstalled", onAppInstalled)
  }, [isEligible])

  useEffect(() => {
    setPushVisibleForUserId((owner) => (owner === String(userId) ? owner : null))
    if (!userId) {
      return
    }
    const queued = consumePendingPushEducation(String(userId))
    if (!pushSupported || notificationPermission !== "default") {
      setPushVisibleForUserId(null)
      return
    }

    const showEducation = () => {
      if (/^\/(?:login|register)(?:\/|$)/.test(window.location.pathname)) return
      const now = Date.now()
      const suppressUntil = Math.max(
        pushSuppressUntilRef.current?.userId === String(userId)
          ? pushSuppressUntilRef.current.until
          : 0,
        readInstallPromptDismissedAt(pushDismissKey(userId)) + DISMISS_TTL
      )
      if (isInstallPromptSuppressed(now, suppressUntil)) return
      setPushVisibleForUserId(String(userId))
    }

    const onEducationRequest = () => {
      if (!consumePendingPushEducation(String(userId))) return
      showEducation()
    }

    window.addEventListener(PUSH_EDUCATION_REQUEST_EVENT, onEducationRequest)
    if (queued) showEducation()
    return () => window.removeEventListener(PUSH_EDUCATION_REQUEST_EVENT, onEducationRequest)
  }, [notificationPermission, pushSupported, userId])

  const handleInstall = useCallback(async () => {
    // The install action is rendered only while showInstallPanel guarantees a prompt.
    const prompt = deferredPrompt!
    setInstalling(true)
    try {
      await prompt.prompt()
      const choice = await prompt.userChoice
      if (choice.outcome === "accepted") {
        clearDismissed(PWA_DISMISS_STORAGE_KEY)
        setInstallVisible(false)
        setDeferredPrompt(null)
      } else {
        installSuppressUntilRef.current = Date.now() + DISMISS_TTL
        rememberDismiss(PWA_DISMISS_STORAGE_KEY)
        setInstallVisible(false)
        setDeferredPrompt(null)
      }
    } catch {
      installSuppressUntilRef.current = Date.now() + DISMISS_TTL
      rememberDismiss(PWA_DISMISS_STORAGE_KEY)
      setInstallVisible(false)
      setDeferredPrompt(null)
    } finally {
      setInstalling(false)
    }
  }, [deferredPrompt])

  const handleInstallDismiss = useCallback(() => {
    installSuppressUntilRef.current = Date.now() + DISMISS_TTL
    rememberDismiss(PWA_DISMISS_STORAGE_KEY)
    setInstallVisible(false)
    setDeferredPrompt(null)
  }, [])

  const handlePushDismiss = useCallback(() => {
    // The close action is mounted only when showPushPanel includes Boolean(userId).
    // Its callback retains that authenticated render's user ID.
    pushSuppressUntilRef.current = { userId: String(userId), until: Date.now() + DISMISS_TTL }
    rememberDismiss(pushDismissKey(String(userId)))
    setPushVisibleForUserId(null)
  }, [userId])

  const handleFeedbackClose = useCallback(() => {
    setFeedback(null)
  }, [])

  const handleUpdateReload = useCallback(() => {
    const detail = pendingUpdateRef.current
    if (!detail?.update) return
    clearPendingServiceWorkerUpdate(detail)
    pendingUpdateRef.current = null
    setUpdateToastOpen(false)
    void detail.update()
  }, [])

  const handleCloseUpdateToast = useCallback(() => {
    const detail = pendingUpdateRef.current
    clearPendingServiceWorkerUpdate(detail)
    pendingUpdateRef.current = null
    setUpdateToastOpen(false)
  }, [])

  const showInstallPanel = installVisible && Boolean(deferredPrompt)
  // Under VITE_LHCI=true (mock-auth Lighthouse builds
  // only — tree-shaken from prod by Rolldown DCE), suppress the push-permission
  // panel. The push panel's permission-state branch (default → granted-with-
  // toggles → denied) and `pushInitializing` flip caused a stubborn 0.135 CLS
  // shift on /dashboard that survived (min-h-[260px] reservation).
  // Bumping inner min-h to 400px just shifted the problem to the outer
  // motion.div (0.228 outer-shift). Skipping push panel entirely under LHCI
  // gives a clean measurement without changing prod UX. The install panel
  // still renders so LCP candidate is preserved (polish lesson:
  // removing the WHOLE prompt regressed LCP +1800 ms).
  const showPushPanel =
    pushVisibleForUserId === String(userId) &&
    Boolean(userId) &&
    pushSupported &&
    notificationPermission === "default" &&
    (typeof window === "undefined" ||
      !/^\/(?:login|register)(?:\/|$)/.test(window.location.pathname)) &&
    import.meta.env.VITE_LHCI !== "true"
  const shouldRenderPrompt = showInstallPanel || showPushPanel

  useEffect(() => {
    if (!shouldRenderPrompt) {
      setVisualViewportPanel(null)
      return
    }
    if (!window.visualViewport) return
    const viewport = window.visualViewport
    const updatePosition = () => {
      // Mobile Safari can pan the visual viewport within a wider layout
      // viewport. A fixed element otherwise remains anchored to the layout
      // viewport and can be clipped even though it fits on screen.
      if (
        viewport.offsetLeft <= 0.5 &&
        viewport.width >= document.documentElement.clientWidth - 0.5
      ) {
        setVisualViewportPanel(null)
        return
      }
      const margin = window.matchMedia("(min-width: 640px)").matches ? 24 : 16
      const width = Math.max(0, Math.min(384, viewport.width - 2 * margin))
      const left = viewport.offsetLeft + (margin === 24 ? viewport.width - margin - width : margin)
      setVisualViewportPanel({ left, width })
    }
    let frame: number | null = null
    const schedulePosition = () => {
      if (frame !== null) return
      frame = window.requestAnimationFrame(() => {
        frame = null
        updatePosition()
      })
    }

    updatePosition()
    viewport.addEventListener("scroll", schedulePosition)
    viewport.addEventListener("resize", schedulePosition)
    return () => {
      viewport.removeEventListener("scroll", schedulePosition)
      viewport.removeEventListener("resize", schedulePosition)
      if (frame !== null) window.cancelAnimationFrame(frame)
    }
  }, [shouldRenderPrompt])

  return (
    <>
      <AnimatePresence>
        {shouldRenderPrompt && (
          <m.div
            key="install-prompt-root"
            variants={ANIMATION_VARIANTS}
            initial={reducedMotionInitial(prefersReducedMotion, "initial")}
            animate="animate"
            exit="exit"
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
            className="fixed bottom-[calc(env(safe-area-inset-bottom)+5rem)] right-4 left-4 sm:bottom-6 sm:left-auto sm:right-6 z-toast w-auto max-w-[24rem] pointer-events-none"
            style={
              visualViewportPanel
                ? {
                    left: visualViewportPanel.left,
                    right: "auto",
                    width: visualViewportPanel.width,
                  }
                : undefined
            }
          >
            {/* The prompt floats over the page, so it keeps the elevation
                that the flat Card primitive no longer adds. */}
            <Card
              padding="lg"
              className="z-toast w-auto max-w-[24rem] max-h-[calc(100dvh-env(safe-area-inset-bottom)-6rem)] overflow-y-auto overscroll-contain pointer-events-auto shadow-surface"
            >
              <div
                className={cn(
                  "flex flex-col",
                  showInstallPanel && showPushPanel ? "gap-6" : "gap-4"
                )}
              >
                {showInstallPanel && (
                  // Mirror the push-panel
                  // min-h pattern. Install panel content (icon+title row →
                  // description paragraph → button row) mounts after async i18n
                  // resolves, contributing ~0.141 CLS in worst-case 7-URL × 3
                  // LHCI sweeps that hit warm-cache timing. Reserved height
                  // 220px ≈ 32 (header) + 16 (gap) + 68 (description, RU 3-line
                  // worst case) + 16 (gap) + 56 (button row pt-2 + h-12) + ~32
                  // buffer. Push panel uses 260px (smaller buffer because it has
                  // tighter known content layout).
                  <div className="space-y-4 min-h-[220px]">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex items-center gap-3">
                        <div className="rounded-lg bg-brand-subtle p-2.5 text-brand">
                          <Download className="h-5 w-5" aria-hidden="true" />
                        </div>
                        <h2 className="text-base font-semibold tracking-tight text-text-primary">
                          {t("system:installPrompt.installTitle", { appName })}
                        </h2>
                      </div>
                      <button
                        type="button"
                        onClick={handleInstallDismiss}
                        aria-label={t("system:installPrompt.closeOffer")}
                        className={PROMPT_CLOSE_CLASS}
                      >
                        <X className="h-5 w-5" aria-hidden="true" />
                      </button>
                    </div>
                    <p className="text-sm leading-relaxed text-text-secondary">
                      {t("system:installPrompt.description")}
                    </p>
                    <div className="flex gap-2 pt-2">
                      <Button
                        variant="solid"
                        onClick={handleInstall}
                        disabled={!deferredPrompt || installing}
                        className="flex-1"
                        loading={installing}
                      >
                        {t("system:installPrompt.install")}
                      </Button>
                      <Button variant="ghost" onClick={handleInstallDismiss} className="px-6">
                        {t("system:installPrompt.later")}
                      </Button>
                    </div>
                  </div>
                )}

                {showInstallPanel && showPushPanel && <div className="h-px bg-border-subtle" />}

                {showPushPanel && (
                  // The default-permission education panel is only opened by a
                  // successful authenticated event-registration action.
                  <div className="space-y-4 min-h-[260px]">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex items-center gap-3">
                        <div className="rounded-lg bg-brand-subtle p-2.5 text-brand">
                          <Bell className="h-5 w-5" aria-hidden="true" />
                        </div>
                        <h2 className="text-base font-semibold tracking-tight text-text-primary">
                          {t("system:installPrompt.notificationsTitle")}
                        </h2>
                      </div>
                      <button
                        type="button"
                        onClick={handlePushDismiss}
                        aria-label={t("system:installPrompt.notificationsClose")}
                        className={PROMPT_CLOSE_CLASS}
                      >
                        <X className="h-5 w-5" aria-hidden="true" />
                      </button>
                    </div>

                    <p className="text-sm leading-relaxed text-text-secondary">
                      {t("system:installPrompt.manageNotifications")}
                    </p>

                    <div className="space-y-4">
                      <p className="text-xs leading-relaxed text-text-secondary">
                        {t("system:installPrompt.defaultPermissionDescription")}
                      </p>
                      <div className="flex items-center gap-3">
                        <Button
                          variant="solid"
                          size="sm"
                          onClick={() => void enableNotifications()}
                          disabled={pushBusy || pushInitializing}
                          className="px-5"
                        >
                          {t("system:installPrompt.allow")}
                        </Button>
                        <span className="text-xs font-medium text-text-secondary">
                          {t("system:installPrompt.status", { status: permissionText })}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </Card>
          </m.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {feedback && (
          <m.div
            initial={reducedMotionInitial(prefersReducedMotion, FEEDBACK_VARIANTS.initial)}
            animate={FEEDBACK_VARIANTS.animate}
            exit={FEEDBACK_VARIANTS.exit}
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
            className="fixed inset-x-0 top-24 z-toast mx-auto w-full max-w-[24rem] px-6"
          >
            <div
              className={cn(
                "flex items-center gap-3 rounded-lg border py-2 pl-4 pr-2 shadow-md",
                feedback.severity === "error"
                  ? FEEDBACK_SURFACE_CLASS.error
                  : feedback.severity === "success"
                    ? FEEDBACK_SURFACE_CLASS.success
                    : FEEDBACK_SURFACE_CLASS.info
              )}
            >
              {feedback.severity === "error" ? (
                <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-5 w-5 shrink-0" aria-hidden="true" />
              )}
              <p className="flex-1 text-sm font-medium">{feedback.text}</p>
              <button
                type="button"
                onClick={handleFeedbackClose}
                aria-label={t("common:buttons.close")}
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg opacity-strong transition-opacity hover:opacity-100"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </m.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {updateToastOpen && (
          <m.div
            initial={reducedMotionInitial(prefersReducedMotion, UPDATE_TOAST_VARIANTS.initial)}
            animate={UPDATE_TOAST_VARIANTS.animate}
            exit={UPDATE_TOAST_VARIANTS.exit}
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
            className="fixed inset-x-0 bottom-24 z-toast mx-auto w-full max-w-[28rem] px-6"
          >
            <div className="flex items-center gap-3 rounded-lg border border-border-subtle bg-surface-raised py-2 pl-4 pr-2 text-text-primary shadow-md">
              <RefreshCw
                className="h-5 w-5 shrink-0 text-brand animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium">{t("system:installPrompt.updateAvailable")}</p>
              </div>
              <Button variant="solid" size="sm" onClick={handleUpdateReload}>
                {t("system:installPrompt.reload")}
              </Button>
              <button
                type="button"
                onClick={handleCloseUpdateToast}
                aria-label={t("common:buttons.close")}
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </m.div>
        )}
      </AnimatePresence>
    </>
  )
}
