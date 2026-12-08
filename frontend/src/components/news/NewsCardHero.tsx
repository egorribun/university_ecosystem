import SmartImage from "@/components/media/SmartImage"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import { formatCampusDateTime } from "@/utils/campusTimezone"
import { cn } from "@/utils/cn"
import { formatRelativeTime } from "@/utils/date"
import { getNewsHeroId, clearNewsHeroId } from "@/utils/newsTransition"
import { Cloud, FileText as ArticleIcon } from "lucide-react"
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { useTranslation } from "react-i18next"

interface NewsCardHeroProps {
  id?: string
  image_url?: string
  title?: string
  created_at: string
  /** Set by parent on pointerdown for forward view-transition morphing */
  transitioning?: boolean
  /** First card in grid — promotes hero image to LCP candidate (Wave 113 PERF-113-01) */
  priority?: boolean
}

const subscribeToHydration = () => () => undefined
const getClientSnapshot = () => true
const getServerSnapshot = () => false

const NewsCardHero = ({
  id,
  image_url,
  title,
  created_at,
  transitioning,
  priority,
}: NewsCardHeroProps) => {
  const { t, i18n } = useTranslation(["news", "common"])
  const isOnline = useOnlineStatus()
  const isClient = useSyncExternalStore(subscribeToHydration, getClientSnapshot, getServerSnapshot)
  const timeZone = useCampusDisplayTimezone()
  const [ready, setReady] = useState(!image_url)
  const containerRef = useRef<HTMLDivElement>(null)

  const src = useMemo(() => image_url || "", [image_url])
  useEffect(() => {
    setReady(!src)
  }, [src])

  /* ── Back-nav view transition: set VT name via DOM ref in layout phase ──
     useIsomorphicLayoutEffect fires synchronously after DOM commit before paint/snapshot.
     Only the FIRST matching card gets the name — clearNewsHeroId() prevents duplicates.
     setTimeout(0) removes name AFTER VT snapshot is captured — prevents stale
     names from colliding with forward-nav transitioning prop. */
  useIsomorphicLayoutEffect(() => {
    const el = containerRef.current
    if (!el || !id) return
    const heroId = getNewsHeroId()
    if (heroId !== id) return

    el.style.viewTransitionName = "news-hero"
    clearNewsHeroId()

    const cleanup = setTimeout(() => {
      el.style.viewTransitionName = ""
    }, 0)
    return () => {
      clearTimeout(cleanup)
      el.style.viewTransitionName = ""
    }
  }, [id])
  const onLoad = useCallback(() => setReady(true), [])

  const isoDate = useMemo(() => {
    if (!created_at) return ""
    const parsed = new Date(created_at)
    return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString()
  }, [created_at])
  const dateLocale = i18n.language === "ru" ? "ru-RU" : "en-US"
  const label = useMemo(
    () => (created_at ? formatCampusDateTime(created_at, dateLocale, timeZone) : ""),
    [created_at, dateLocale, timeZone]
  )
  const relativeLabel = useMemo(
    () => (isClient && created_at ? formatRelativeTime(created_at, dateLocale) : ""),
    [isClient, created_at, dateLocale]
  )
  const timeLabel = isClient ? relativeLabel : label

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full overflow-hidden bg-surface-hover"
      style={transitioning ? { viewTransitionName: "news-hero" } : undefined}
    >
      {/* Loading shimmer — pulses only while loading. Tailwind's pulse keyframe
          sets just the 50% opacity, so a pulse left running after the image
          loaded would keep washing the photo out at up to half strength. */}
      <div
        className={cn(
          "absolute inset-0 bg-input-mix transition-opacity duration-base",
          ready
            ? "opacity-0 pointer-events-none"
            : "animate-pulse opacity-100 motion-reduce:animate-none"
        )}
        data-testid="card-hero-shimmer"
        aria-hidden="true"
      />

      {src ? (
        <SmartImage
          srcRaw={src}
          alt={title ? t("news:alt.hero", { title }) : t("news:alt.heroFallback")}
          sizes="(min-width: 75rem) 33vw, (min-width: 40rem) 50vw, 100vw"
          className="absolute inset-0 h-full w-full object-cover"
          onLoad={onLoad}
          onError={onLoad}
          // First-card LCP override (Wave 113 PERF-113-01).
          {...(priority ? { loading: "eager" as const, fetchPriority: "high" as const } : {})}
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-xl border border-border-subtle bg-surface text-brand">
            <ArticleIcon className="h-7 w-7" />
          </div>
        </div>
      )}

      {/* Date badge — bottom-left */}
      <div className="absolute bottom-3 left-3 z-decor flex flex-wrap items-center gap-2">
        {isoDate && (
          <time
            dateTime={isoDate}
            title={label}
            className="rounded-full border border-border-subtle bg-surface px-3 py-1 text-xs font-medium text-text-primary"
          >
            {timeLabel}
          </time>
        )}
        {!isOnline && (
          <div className="flex items-center gap-1 rounded-full bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning-text">
            <Cloud size={11} />
            <span>{t("common:statuses.cached")}</span>
          </div>
        )}
      </div>
    </div>
  )
}

export default memo(NewsCardHero)
