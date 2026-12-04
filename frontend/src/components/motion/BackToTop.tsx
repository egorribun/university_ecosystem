import { useEffect, useState, useRef } from "react"
import { useTranslation } from "react-i18next"
import { m, AnimatePresence } from "framer-motion"
import { ArrowUp } from "lucide-react"
import Magnetic from "./Magnetic"
import useMediaQuery from "@/hooks/useMediaQuery"

const BASE_BOTTOM = 24 // px — default distance from viewport bottom
const FOOTER_GAP = 16 // px — gap between FAB and footer top edge

const scrollToTop = (reduceMotion: boolean): void => {
  try {
    window.scrollTo({ top: 0, behavior: reduceMotion ? "instant" : "smooth" })
  } catch {
    window.scrollTo(0, 0)
  }
}

export const disconnectBackToTopObserver = (observer: IntersectionObserver | null): void => {
  observer?.disconnect()
}

export default function BackToTop({ footerVisible = true }: { footerVisible?: boolean }) {
  const { t } = useTranslation(["common"])
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)")

  const [show, setShow] = useState(false)
  const [footerOffset, setFooterOffset] = useState(0)
  const observerRef = useRef<IntersectionObserver | null>(null)

  // Show/hide based on scroll position
  useEffect(() => {
    const onScroll = () => setShow(window.scrollY > 420)
    onScroll()
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => window.removeEventListener("scroll", onScroll)
  }, [])

  // Observe the synchronous layout footer after each visibility transition.
  useEffect(() => {
    setFooterOffset(0)
    if (!footerVisible) return

    const footer = document.querySelector<HTMLElement>('[role="contentinfo"]')
    if (!footer) return

    const thresholds = Array.from({ length: 21 }, (_, i) => i / 20)
    let active = true

    observerRef.current = new IntersectionObserver(
      ([entry]) => {
        if (!active) return
        if (!entry || !entry.isIntersecting) {
          setFooterOffset(0)
          return
        }
        // How many px of footer are visible in the viewport
        const visiblePx = window.innerHeight - entry.boundingClientRect.top
        setFooterOffset(Math.max(0, visiblePx + FOOTER_GAP))
      },
      { threshold: thresholds }
    )

    observerRef.current.observe(footer)
    return () => {
      active = false
      disconnectBackToTopObserver(observerRef.current)
      observerRef.current = null
    }
  }, [footerVisible])

  const onClick = () => scrollToTop(reduceMotion)

  return (
    <AnimatePresence>
      {/* z-sidebar: above page content, below the navbar, the bottom nav and
          every modal layer. The wrap's CSS lifts it over the bottom nav on
          phones and hides it while a modal is open. */}
      {show && (
        <div
          className="fixed right-6 z-(--z-sidebar) back-to-top-wrap"
          style={{
            bottom: BASE_BOTTOM + footerOffset,
            pointerEvents: "auto",
          }}
        >
          <Magnetic strength={0.3} disabled={reduceMotion}>
            <m.button
              type="button"
              initial={reduceMotion ? false : { opacity: 0, scale: 0.5, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.5, y: 20 }}
              transition={
                reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 400, damping: 25 }
              }
              // A flat round control on the raised surface token, like the
              // header's action buttons; 48px keeps the touch target.
              className="flex size-12 cursor-pointer items-center justify-center rounded-full border border-border-subtle bg-surface-raised text-text-primary shadow-xs transition-colors duration-fast hover:bg-surface-hover focus-ring-premium"
              whileHover={reduceMotion ? undefined : { scale: 1.1, y: -3 }}
              whileTap={reduceMotion ? undefined : { scale: 0.92 }}
              aria-label={t("common:buttons.backToTop")}
              onClick={onClick}
            >
              <ArrowUp size={20} strokeWidth={2} />
            </m.button>
          </Magnetic>
        </div>
      )}
    </AnimatePresence>
  )
}
