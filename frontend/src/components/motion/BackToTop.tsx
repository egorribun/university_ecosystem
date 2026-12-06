import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { ArrowUp } from "lucide-react"
import useMediaQuery from "@/hooks/useMediaQuery"

/** Scroll distance (px) past which the control appears. */
const SHOW_AFTER = 420

const scrollToTop = (reduceMotion: boolean): void => {
  try {
    window.scrollTo({ top: 0, behavior: reduceMotion ? "instant" : "smooth" })
  } catch {
    window.scrollTo(0, 0)
  }
}

/**
 * Scroll-to-top control. MainLayout renders it between `<main>` and the
 * footer as a zero-height sticky shell: the button stays at the viewport's
 * bottom edge (above the phone bottom nav) and, at the end of the page, rests
 * above the footer instead of covering it. It is always mounted; the
 * `data-state` attribute drives a short CSS fade with a small rise
 * (`.back-to-top` in tailwind.css), and the hidden shell is inert.
 */
export default function BackToTop() {
  const { t } = useTranslation(["common"])
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const [show, setShow] = useState(false)

  useEffect(() => {
    const onScroll = () => setShow(window.scrollY > SHOW_AFTER)
    onScroll()
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => window.removeEventListener("scroll", onScroll)
  }, [])

  return (
    <div className="back-to-top-wrap" data-state={show ? "visible" : "hidden"} inert={!show}>
      {/* A flat round control on the raised surface, like the header's action
          buttons; 48px keeps the touch target. */}
      <button
        type="button"
        className="back-to-top absolute bottom-6 right-6 flex size-12 cursor-pointer items-center justify-center rounded-full border border-border-subtle bg-surface-raised text-text-secondary shadow-xs hover:border-border-strong hover:bg-surface-hover hover:text-text-primary focus-ring-premium"
        aria-label={t("common:buttons.backToTop")}
        onClick={() => scrollToTop(reduceMotion)}
      >
        <ArrowUp size={20} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  )
}
