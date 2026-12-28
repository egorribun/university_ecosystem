import { memo, useId, useMemo, useState, type CSSProperties } from "react"

import { Link, useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { m, AnimatePresence } from "framer-motion"
import { Sparkles } from "lucide-react"

import { Badge } from "@/components/ui/Badge"
import { Button } from "@/components/ui/Button"
import { Card } from "@/components/ui/Card"
import { NoConnection } from "@/components/feedback/OfflineFallback"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { Skeleton } from "@/components/ui/Skeleton"
import useMediaQuery from "@/hooks/useMediaQuery"
import { cn } from "@/utils/cn"
import { useDashboardEvents, prefetchDashboardEvents } from "@/hooks/useDashboardEvents"
import { useMinuteClock } from "@/hooks/useMinuteClock"
import type { DashboardEvent } from "@/hooks/useDashboardEvents"
import { prefetchEventsListQuery, EVENTS_PAGE_SIZE } from "@/api/hooks/events"
import { useLanguage } from "@/contexts/LanguageContext"
import { useQueryClient } from "@tanstack/react-query"
import { toDate } from "@/utils/date"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { formatCampusDate, getCampusDateKey, shiftCampusDateKey } from "@/utils/campusTimezone"
import { DateBullet } from "./DateBullet"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

interface EventsCardProps {
  className?: string
  style?: CSSProperties
  "data-fade"?: string
  "data-pop"?: string
  queryResult?: ReturnType<typeof useDashboardEvents>
}

/**
 * The first and last campus calendar day an event covers. A missing, invalid
 * or earlier end leaves it on its start day, and an end at exactly midnight
 * belongs to the day before.
 */
function getEventDays(
  start: Date,
  endsAt: string | undefined,
  timeZone: string
): { first: string; last: string } {
  const first = getCampusDateKey(start, timeZone)!
  const end = endsAt ? toDate(endsAt) : null
  if (end === null || isNaN(end.getTime()) || end.getTime() <= start.getTime()) {
    return { first, last: first }
  }
  return { first, last: getCampusDateKey(new Date(end.getTime() - 1), timeZone)! }
}

export function prepareOnKey(event: { key: string }, callback: () => void) {
  if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
    callback()
  }
}

type EventsCardPresentationProps = Omit<EventsCardProps, "queryResult"> & {
  queryResult: ReturnType<typeof useDashboardEvents>
}

function EventsCardWithQuery(props: Omit<EventsCardProps, "queryResult">) {
  const queryResult = useDashboardEvents()
  return <EventsCardContent {...props} queryResult={queryResult} />
}

export const EventsCard = memo(function EventsCard(props: EventsCardProps) {
  const { queryResult, ...presentationProps } = props
  if (queryResult) {
    return <EventsCardContent {...presentationProps} queryResult={queryResult} />
  }
  return <EventsCardWithQuery {...presentationProps} />
})

const EventsCardContent = memo(function EventsCardContent({
  className,
  style,
  queryResult: dashboardEventsQuery,
  ...props
}: EventsCardPresentationProps) {
  const { t } = useTranslation(["dashboard", "common"])
  const navigate = useNavigate()
  const dateDescriptionId = useId()
  const { language } = useLanguage()
  const queryClient = useQueryClient()
  const timeZone = useCampusTimezone()
  const clock = useMinuteClock()
  const campusToday = getCampusDateKey(new Date(clock), timeZone)
  // Migrated from framer-motion's `useReducedMotion()` (jsdom-
  // incompat Gotcha) to project's `useMediaQuery` DEFAULT export.
  // Behaviour preserved: hook returns boolean (was `boolean | null`).
  const prefersReduced = useMediaQuery("(prefers-reduced-motion: reduce)")
  const [eventsScope, setEventsScope] = useState<"today" | "week">("today")

  const events: DashboardEvent[] = useMemo(
    () => dashboardEventsQuery.data ?? [],
    [dashboardEventsQuery.data]
  )
  const isOnline = useOnlineStatus()
  const offline =
    !isOnline &&
    events.length === 0 &&
    (dashboardEventsQuery.isPending || dashboardEventsQuery.isError)
  const loadingEvents = !offline && dashboardEventsQuery.isPending && events.length === 0
  // A failed fetch must not read as "no events today" (same contract as ScheduleCard).
  const eventsQueryFailed = !offline && dashboardEventsQuery.isError

  const prefetchEventsList = () => {
    void prefetchDashboardEvents(queryClient)
    void prefetchEventsListQuery(queryClient, {
      language,
      is_active: true,
      limit: EVENTS_PAGE_SIZE,
    })
  }

  // An event is listed on every campus day it covers, not only the day it starts.
  const datedEvents = useMemo(() => {
    if (!campusToday || !timeZone) return []

    return events
      .filter((e) => e.starts_at)
      .map((e) => ({ ...e, d: toDate(e.starts_at!) }))
      .filter((e) => !isNaN(e.d.getTime()))
      .map((e) => ({ ...e, days: getEventDays(e.d, e.ends_at, timeZone) }))
      .sort((a, b) => a.d.getTime() - b.d.getTime())
  }, [events, timeZone, campusToday])

  const todayEvents = useMemo(() => {
    if (!campusToday) return []

    return datedEvents
      .filter((e) => e.days.first <= campusToday && e.days.last >= campusToday)
      .slice(0, 6)
  }, [datedEvents, campusToday])

  const weekEvents = useMemo(() => {
    if (!campusToday) return []
    const end = shiftCampusDateKey(campusToday, 8)

    return datedEvents.filter((e) => e.days.first < end && e.days.last >= campusToday).slice(0, 6)
  }, [datedEvents, campusToday])

  const scopedEvents = eventsScope === "today" ? todayEvents : weekEvents

  return (
    <Card
      className={cn("refetch-shimmer p-6 md:p-7", className)}
      padding="none"
      aria-busy={loadingEvents}
      data-refetching={dashboardEventsQuery.isFetching && !dashboardEventsQuery.isLoading}
      style={style}
      {...props}
    >
      <div className="relative z-base space-y-5">
        {/* Like the schedule and news cards, the link wraps under the title when
            both do not fit (a narrow phone, or the three-column desktop grid)
            instead of being squeezed until its label is clipped. */}
        <div className="relative z-base flex flex-wrap items-center justify-between gap-3">
          <h2
            className="font-semibold text-text-primary"
            style={{ fontSize: "clamp(1.35rem, 2.5vw, 1.75rem)" }}
          >
            {t("dashboard:events.heading")}
          </h2>
          <Button
            as={Link}
            to="/events"
            size="sm"
            variant="outline"
            className="whitespace-nowrap px-5"
            aria-label={t("dashboard:aria.viewAllEvents")}
            onPointerDown={prefetchEventsList}
            onKeyDown={(event) => {
              prepareOnKey(event, prefetchEventsList)
            }}
          >
            {t("dashboard:viewAll")}
          </Button>
        </div>

        {/* Scope toggle — segment control, inline-flex so it doesn't stretch */}
        <div className="mb-4 inline-flex items-center gap-1 rounded-lg bg-(--bg-surface-hover) p-1">
          {(["today", "week"] as const).map((scope) => (
            <button
              key={scope}
              type="button"
              className={cn(
                "min-h-11 min-w-11 rounded-md px-4 py-1.5 text-sm font-medium transition-colors duration-base focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-1",
                eventsScope === scope
                  ? "bg-brand-solid text-on-brand"
                  : "text-text-secondary hover:text-text-primary"
              )}
              onClick={() => setEventsScope(scope)}
              aria-pressed={eventsScope === scope}
            >
              {t(`dashboard:scope.${scope}`)}
            </button>
          ))}
        </div>

        {loadingEvents && (
          <div className="space-y-3" role="presentation">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="flex flex-col gap-2 rounded-lg bg-(--bg-surface-hover) px-4 py-3 opacity-medium"
              >
                <Skeleton width="60%" height={20} />
                <div className="flex items-center gap-2">
                  <Skeleton width={120} height={16} />
                  <Skeleton width={80} height={16} />
                </div>
              </div>
            ))}
          </div>
        )}

        {offline && <NoConnection onRetry={() => void dashboardEventsQuery.refetch()} />}

        {eventsQueryFailed && (
          <p role="alert" className="text-sm text-(--error-text)">
            {t("common:statuses.error")}
          </p>
        )}

        {!offline && !loadingEvents && !eventsQueryFailed && scopedEvents.length === 0 && (
          <p className="text-sm text-(--text-secondary)">{t("dashboard:events.empty")}</p>
        )}

        {!loadingEvents && scopedEvents.length > 0 && (
          <ul
            className="space-y-2.5"
            aria-label={
              eventsScope === "today"
                ? t("dashboard:aria.eventsToday")
                : t("dashboard:aria.eventsWeek")
            }
          >
            <AnimatePresence mode="popLayout" initial={false}>
              {scopedEvents.map((e, idx) => {
                const eventKey = `${eventsScope}-${e.id}`
                const eventDescriptionId = `${dateDescriptionId}-${encodeURIComponent(eventKey)}`
                const eventMetaId = `${eventDescriptionId}-meta`
                return (
                  <m.li
                    key={eventKey}
                    data-event-key={eventKey}
                    initial={reducedMotionInitial(prefersReduced, { opacity: 0, y: 8 })}
                    animate={{ opacity: 1, y: 0 }}
                    exit={reducedMotionExit(prefersReduced, { opacity: 0, y: -4 })}
                    transition={reducedMotionTransition(prefersReduced, {
                      duration: 0.2,
                      delay: idx * 0.04,
                    })}
                    className="dash-list-item px-0 py-0"
                  >
                    <button
                      type="button"
                      className={cn(
                        "group flex w-full items-center gap-4 rounded-lg border border-border-subtle bg-surface px-4 py-3.5 text-left sm:gap-5",
                        "transition-colors duration-fast hover:bg-(--bg-surface-hover)"
                      )}
                      onClick={() => navigate({ to: "/events/$id", params: { id: String(e.id) } })}
                      aria-describedby={`${eventDescriptionId} ${eventMetaId}`}
                      style={{ "--stagger-i": idx } as React.CSSProperties}
                    >
                      <DateBullet
                        date={e.starts_at!}
                        locale={language}
                        size="compact"
                        descriptionId={eventDescriptionId}
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-1 text-left">
                        <span className="text-base font-semibold leading-tight text-text-primary line-clamp-2">
                          {e.title}
                        </span>
                        {/* The title alone names the row; time and place are its description.
                            The chip sets its own size, like ScheduleCard's lesson chips. */}
                        <span
                          id={eventMetaId}
                          aria-hidden="true"
                          className="flex flex-wrap items-center gap-2"
                        >
                          <span className="text-sm font-medium tabular-nums text-brand">
                            {formatCampusDate(
                              e.d,
                              {
                                hour: "2-digit",
                                minute: "2-digit",
                                hour12: false,
                              },
                              // Both interface languages write a 24-hour time the same way.
                              "ru-RU",
                              timeZone
                            )}
                          </span>
                          {/* Flex gaps are not text: a space keeps the time and location apart for the description. */}{" "}
                          {/* The standard small outline chip, as on ScheduleCard. Its label
                              span is the flex item that has to clip: an ellipsis set on the
                              chip never reaches the text, which then ran over the padding.
                              A normal line height keeps that clip clear of descenders. */}
                          {!!e.location && (
                            <Badge
                              size="sm"
                              variant="outline"
                              className="max-w-full leading-normal *:truncate"
                              label={e.location}
                            />
                          )}
                        </span>
                      </span>
                      <span
                        aria-hidden="true"
                        className="ml-auto inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-brand opacity-0 transition-opacity duration-base group-hover:opacity-100"
                      >
                        <Sparkles aria-hidden="true" className="h-3.5 w-3.5" />
                      </span>
                    </button>
                  </m.li>
                )
              })}
            </AnimatePresence>
          </ul>
        )}
      </div>
    </Card>
  )
})
