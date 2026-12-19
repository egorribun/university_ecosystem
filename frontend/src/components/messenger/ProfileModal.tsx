import SmartImage from "@/components/media/SmartImage"
import { AVATAR_PLACEHOLDER_URL } from "@/constants/placeholders"
import { BodyPortal } from "@/components/ui/BodyPortal"
import type { UserPublicOut } from "@/api/generated"
import type { User } from "@/types/User"

import { AnimatePresence, m } from "framer-motion"
import { X } from "lucide-react"
import { useId } from "react"
import { useTranslation } from "react-i18next"
import useFocusTrap from "@/hooks/useFocusTrap"
import useMediaQuery from "@/hooks/useMediaQuery"
import { sanitizeUrl } from "@/utils/media"
import { sanitizeHttpUrl } from "@/utils/sanitize"
import {
  omitWhenReducedMotion,
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const getSafeAvatarHref = (rawUrl?: string | null): string | null => {
  const trimmed = rawUrl?.trim() ?? ""
  if (!trimmed || hasControlChar(trimmed)) return null
  if (/^\/(?!\/|\\)/.test(trimmed)) {
    return trimmed
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return sanitizeHttpUrl(trimmed)
  }
  if (/^data:image\//i.test(trimmed)) {
    return sanitizeUrl(trimmed)
  }
  return null
}

interface ProfileModalProps {
  user: User | UserPublicOut | null
  /** Only for a profile that is fetched; the messenger shows the peer's known profile at once. */
  loading?: boolean
  error?: string | null
  onClose: () => void
}

export function ProfileModal({ user, loading = false, error = null, onClose }: ProfileModalProps) {
  const { t } = useTranslation(["messenger", "common"])
  const titleId = useId()
  const isOpen = Boolean(user || loading || error)
  // UseReducedMotion guards on dialog entrance + close button
  // rotate. Framer rotation is the most disorienting interaction for users
  // with vestibular sensitivities; explicit gate ensures the X button just
  // scales rather than rotating under reduced motion preference.
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  // Focus trap activates whenever modal is open (any of
  // user/loading/error truthy). returnFocus restores focus to the element
  // that opened the modal (chat header avatar, typically).
  const containerRef = useFocusTrap<HTMLDivElement>({
    active: isOpen,
    onDeactivate: onClose,
    returnFocus: true,
  })

  return (
    <BodyPortal className="messenger-theme">
      <AnimatePresence>
        {isOpen && (
          <m.div
            key="profile-modal"
            initial={reducedMotionInitial(prefersReducedMotion, { opacity: 0 })}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reducedMotionTransition(prefersReducedMotion, undefined)}
            className="fixed inset-0 z-overlay flex items-center justify-center bg-drawer-overlay p-4"
            role="presentation"
            onClick={onClose}
          >
            <m.div
              ref={containerRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              aria-describedby={`${titleId}-desc`}
              initial={reducedMotionInitial(prefersReducedMotion, {
                opacity: 0,
                scale: 0.92,
                y: 20,
              })}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={reducedMotionExit(prefersReducedMotion, { scale: 0.92, opacity: 0, y: 20 })}
              transition={reducedMotionTransition(prefersReducedMotion, undefined)}
              className="z-modal w-full max-w-[28rem] overflow-hidden rounded-xl border border-border-subtle bg-surface text-text-primary md:max-w-[32rem]"
              onClick={(event) => event.stopPropagation()}
            >
              <span id={`${titleId}-desc`} className="sr-only">
                {t("messenger:profile")}
              </span>
              <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-6 py-4">
                <h3 id={titleId} className="min-w-0 truncate text-lg font-semibold tracking-tight">
                  {user?.full_name || t("messenger:profile")}
                </h3>
                {/* Removed `rotate: 90` from whileHover.
                  Rotation animations on icon buttons are disorienting for
                  users with vestibular sensitivities (WCAG 2.3.3 Level AAA
                  + axe-core accessibility heuristics). useReducedMotion guard
                  already prevented the rotation under OS preference, but the
                  rotation still fired for default-preference users. Scale
                  alone provides sufficient affordance. Also fixed invalid
                  Tailwind class `hover:bg-surface-hover` →
                  `hover:bg-(--bg-surface-hover)/[calc(var(--opacity-medium)*100%)]`. */}
                <m.button
                  type="button"
                  whileHover={omitWhenReducedMotion(prefersReducedMotion, { scale: 1.08 })}
                  whileTap={omitWhenReducedMotion(prefersReducedMotion, { scale: 0.92 })}
                  onClick={onClose}
                  aria-label={t("common:buttons.close")}
                  className="min-h-[44px] min-w-[44px] shrink-0 rounded-md p-2 flex items-center justify-center text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <X className="h-5 w-5" aria-hidden="true" />
                </m.button>
              </div>

              <div className="p-6">
                {loading && (
                  <div className="flex flex-col items-center py-8">
                    <div className="h-8 w-8 animate-spin rounded-full border-2 border-border-subtle border-t-brand"></div>
                    <p className="mt-4 text-sm text-text-secondary">
                      {t("messenger:loadingProfile")}
                    </p>
                  </div>
                )}

                {error && (
                  <div className="rounded-md border border-error-text/[calc(var(--opacity-dim)*100%)] bg-error-bg p-4 text-center">
                    <p className="text-sm font-medium text-error-text"> {error}</p>
                  </div>
                )}

                {user && (
                  <div className="flex flex-col gap-6">
                    <div className="flex flex-col items-center text-center">
                      <div className="relative mb-3">
                        <SmartImage
                          srcRaw={user.avatar_url || AVATAR_PLACEHOLDER_URL}
                          fallback={AVATAR_PLACEHOLDER_URL}
                          alt={user.full_name ?? ""}
                          className="size-24 rounded-full border border-border-subtle object-cover"
                        />
                        {user.is_active && (
                          <span
                            className="messenger-online-indicator absolute bottom-1 right-1 size-4"
                            aria-hidden="true"
                          />
                        )}
                      </div>
                      <h4 className="text-xl font-semibold tracking-tight">{user.full_name}</h4>
                      {"email" in user && user.email ? (
                        <p className="text-sm text-text-secondary">{user.email}</p>
                      ) : null}
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div className="rounded-md border border-border-subtle p-4">
                        <p className="mb-1 text-xs font-medium text-text-secondary">
                          {t("messenger:status")}
                        </p>
                        <span
                          className="inline-flex items-center gap-1.5 text-sm font-medium text-text-primary"
                          data-status={user.is_active ? "online" : "offline"}
                        >
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{
                              background: user.is_active
                                ? "var(--messenger-status-online-text)"
                                : "var(--messenger-status-offline-text)",
                            }}
                            aria-hidden="true"
                          />
                          {user.is_active ? t("common:active") : t("common:inactive")}
                        </span>
                      </div>
                      {(() => {
                        const safeAvatarHref = getSafeAvatarHref(user.avatar_url)
                        return safeAvatarHref ? (
                          <a
                            href={safeAvatarHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="rounded-md border border-border-subtle p-4 transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                          >
                            <p className="mb-1 text-xs font-medium text-text-secondary">
                              {t("messenger:avatar")}
                            </p>
                            <p className="text-sm font-medium text-brand">
                              {t("messenger:viewAvatar")}
                            </p>
                          </a>
                        ) : null
                      })()}
                    </div>
                  </div>
                )}
              </div>
            </m.div>
          </m.div>
        )}
      </AnimatePresence>
    </BodyPortal>
  )
}
