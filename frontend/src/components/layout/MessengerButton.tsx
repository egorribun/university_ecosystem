import { useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { MessageSquare } from "lucide-react"
import { cn } from "@/utils/cn"
import { m } from "framer-motion"
import { useMessenger } from "@/contexts/MessengerContextCore"
import useMediaQuery from "@/hooks/useMediaQuery"
import { reducedMotionInitial, reducedMotionTransition } from "@/utils/reducedMotion"

/** Counts above this show as "99+", like the unread badges in the chat list. */
const MAX_SHOWN_UNREAD = 99

export default function MessengerButton() {
  const navigate = useNavigate()
  const { t } = useTranslation(["navigation"])
  const { unreadCount } = useMessenger()
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const shownCount = unreadCount > MAX_SHOWN_UNREAD ? `${MAX_SHOWN_UNREAD}+` : `${unreadCount}`

  return (
    <button
      type="button"
      id="global-messenger-btn"
      onClick={() => navigate({ to: "/messenger" })}
      className={cn(
        "relative nav-action-btn group focus-ring-premium",
        "text-text-primary hover:text-brand"
      )}
      data-unread={unreadCount > 0 ? "" : undefined}
      // The name contains the badge's visible count (WCAG 2.5.3 Label in Name).
      // `count` picks the plural form and `shown` is the text the badge shows.
      aria-label={
        unreadCount > 0
          ? t("navigation:aria.messengerUnread", {
              count: Math.min(unreadCount, MAX_SHOWN_UNREAD),
              shown: shownCount,
            })
          : t("navigation:aria.messenger")
      }
    >
      <MessageSquare
        className="nav-action-icon transition-transform duration-slow motion-reduce:transition-none group-hover:-rotate-6 group-hover:scale-110 motion-reduce:group-hover:rotate-0 motion-reduce:group-hover:scale-100"
        strokeWidth={2}
        aria-hidden="true"
      />
      {unreadCount > 0 && (
        <m.span
          initial={reducedMotionInitial(prefersReducedMotion, { scale: 0 })}
          animate={{ scale: 1 }}
          transition={reducedMotionTransition(prefersReducedMotion, undefined)}
          className="absolute -top-0.5 -right-0.5 flex items-center justify-center"
        >
          <span className="relative inline-flex rounded-full h-4 min-w-4 bg-(--brand-main) border-2 border-(--bg-surface) dark:border-(--bg-page) text-label-xs font-semibold text-inverse-text items-center justify-center px-0.5">
            {shownCount}
          </span>
        </m.span>
      )}
    </button>
  )
}
