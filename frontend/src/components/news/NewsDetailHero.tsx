import { useId, useMemo, useState, useEffect } from "react"
import SmartImage from "@/components/media/SmartImage"
import { cn } from "@/utils/cn"
import { useTranslation } from "react-i18next"
import { createPortal } from "react-dom"
import { X as CloseIcon, ZoomIn } from "lucide-react"
import useFocusTrap from "@/hooks/useFocusTrap"

interface NewsDetailHeroProps {
  imageUrl: string
  displayTitle: string
}

type NewsHeroFrame = {
  container: string
  image: string
  imageStyle: { objectPosition: string }
  backdrop: string
}

export function getNewsHeroFrame(heroRatio: number | null): NewsHeroFrame {
  if (heroRatio === null || !Number.isFinite(heroRatio) || heroRatio <= 0) {
    return {
      container: "h-(--h-hero-sm) min-h-80 max-h-(--layout-max-modal)",
      image: "object-cover",
      imageStyle: { objectPosition: "50% 40%" },
      backdrop: "bg-surface-hover",
    }
  }
  const r = Math.min(Math.max(heroRatio, 0.35), 4)
  if (r < 0.82)
    return {
      container: "min-h-(--min-h-hero-lg) max-h-(--h-hero-max-portrait) aspect-3/4",
      image: "object-contain object-center",
      imageStyle: { objectPosition: "center" },
      backdrop: "bg-surface-hover",
    }
  if (r < 1.18)
    return {
      container: "min-h-(--min-h-hero-md) max-h-(--h-hero-max-square) aspect-5/4",
      image: "object-cover",
      imageStyle: { objectPosition: "50% 38%" },
      backdrop: "bg-surface-hover",
    }
  if (r > 2.6)
    return {
      container: "min-h-(--min-h-hero-xs) max-h-(--h-hero-md) aspect-21/9",
      image: "object-cover",
      imageStyle: { objectPosition: "50% 46%" },
      backdrop: "bg-surface-hover",
    }
  return {
    container: "min-h-(--min-h-hero-sm) max-h-(--h-hero-max-landscape) aspect-video",
    image: "object-cover",
    imageStyle: { objectPosition: "50% 40%" },
    backdrop: "bg-surface-hover",
  }
}

export function NewsDetailHero({ imageUrl, displayTitle }: NewsDetailHeroProps) {
  const { t } = useTranslation(["news", "common"])
  const [heroRatio, setHeroRatio] = useState<number | null>(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const lightboxTitleId = useId()
  const lightboxDescId = useId()

  const lightboxRef = useFocusTrap<HTMLDivElement>({
    active: lightboxOpen,
    onDeactivate: () => setLightboxOpen(false),
  })

  useEffect(() => {
    setHeroRatio(null)
  }, [imageUrl])

  const handleHeroLoad: React.ReactEventHandler<HTMLImageElement> = (event) => {
    const img = event.currentTarget
    const w = img.naturalWidth || 0
    const h = img.naturalHeight || 0
    if (w && h) setHeroRatio(w / h)
  }

  const heroFrame = useMemo(() => getNewsHeroFrame(heroRatio), [heroRatio])

  return (
    <>
      <figure
        className="relative overflow-hidden rounded-xl border border-border-subtle bg-surface shadow-xs"
        style={{ viewTransitionName: "news-hero" }}
      >
        <div
          className={cn(
            "flex w-full items-center justify-center overflow-hidden",
            heroFrame.container,
            heroFrame.backdrop
          )}
        >
          <SmartImage
            srcRaw={imageUrl}
            alt={
              displayTitle
                ? t("news:alt.hero", { title: displayTitle })
                : t("news:alt.heroFallback")
            }
            onLoad={handleHeroLoad}
            className={cn("h-full w-full", heroFrame.image)}
            style={heroFrame.imageStyle}
            // Hero is the LCP candidate on /news/:id — override SmartImage defaults
            // (uses prop ordering).
            loading="eager"
            fetchPriority="high"
          />
        </div>
        {!displayTitle && (
          <figcaption className="border-t border-border-subtle bg-surface px-5 py-3 text-sm font-medium text-(--text-secondary)">
            {t("news:alt.heroFallback")}
          </figcaption>
        )}

        {/* Zoom button */}
        {imageUrl && (
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="absolute bottom-3 right-3 z-surface inline-flex size-11 items-center justify-center rounded-xl border border-border-subtle bg-surface text-text-primary shadow-xs transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            aria-label={t("news:actions.zoomImage")}
          >
            <ZoomIn size={16} />
          </button>
        )}
      </figure>

      {/* Keep the lightbox outside the page stacking context. */}
      {lightboxOpen &&
        imageUrl &&
        createPortal(
          <div
            ref={lightboxRef}
            className="fixed inset-0 z-modal flex items-center justify-center bg-page p-4 sm:p-8"
            role="dialog"
            aria-modal="true"
            aria-labelledby={lightboxTitleId}
            aria-describedby={lightboxDescId}
            tabIndex={-1}
          >
            <h2 id={lightboxTitleId} className="sr-only">
              {t("news:actions.zoomImage")}
            </h2>
            <p id={lightboxDescId} className="sr-only">
              {displayTitle || t("news:alt.heroFallback")}
            </p>
            {/* Scrim click to close */}
            {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
            <div className="absolute inset-0" onClick={() => setLightboxOpen(false)} />

            <button
              type="button"
              onClick={() => setLightboxOpen(false)}
              className="absolute top-4 right-4 z-surface inline-flex size-11 items-center justify-center rounded-full border border-border-subtle bg-surface text-text-primary shadow-xs transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              aria-label={t("common:buttons.close")}
            >
              <CloseIcon size={20} />
            </button>
            <SmartImage
              srcRaw={imageUrl}
              alt={displayTitle || t("news:alt.heroFallback")}
              className="relative z-base max-h-[90vh] max-w-[90vw] object-contain rounded-lg select-none"
              style={{ objectFit: "contain" }}
              responsiveWidths={[]}
              loading="eager"
              draggable={false}
            />
          </div>,
          document.body
        )}
    </>
  )
}
