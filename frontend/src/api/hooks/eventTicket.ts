import { useQuery } from "@tanstack/react-query"
import { isAxiosError } from "axios"
import * as v from "valibot"

import { getMyEventTicketApiV1EventsEventIdTicketGet } from "@/api/generated/sdk.gen"
import { getConfirmedUserId } from "@/stores/authIdentity"
import {
  captureSessionEpoch,
  getBrowserSessionGeneration,
  getSessionEpoch,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"

/** Two groups of five Crockford base32 characters, as the server issues them. */
const EVENT_TICKET_SHORT_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/

const EventTicketSchema = v.object({
  event_id: v.pipe(v.string(), v.minLength(1)),
  qr_token: v.pipe(v.string(), v.minLength(1)),
  short_code: v.pipe(v.string(), v.regex(EVENT_TICKET_SHORT_CODE_PATTERN)),
  refresh_at: v.pipe(v.string(), v.isoTimestamp()),
})

export type EventTicket = v.InferOutput<typeof EventTicketSchema>

/** Refresh a little after the server's token window ends, within sane bounds. */
const REFRESH_GRACE_MS = 1_000
const MIN_REFRESH_MS = 5_000
const MAX_REFRESH_MS = 5 * 60_000

export const eventTicketRefreshDelay = (refreshAt: string | undefined, now: number): number => {
  const target = refreshAt ? Date.parse(refreshAt) : Number.NaN
  if (!Number.isFinite(target)) return MIN_REFRESH_MS
  return Math.min(MAX_REFRESH_MS, Math.max(MIN_REFRESH_MS, target - now + REFRESH_GRACE_MS))
}

/** The caller is not registered: retrying cannot produce a ticket. */
export const isMissingEventTicket = (error: unknown): boolean =>
  isAxiosError(error) && error.response?.status === 404

/**
 * The signed-in attendee's own check-in ticket. It is private, short-lived
 * data: never persisted, dropped as soon as no dialog shows it, refetched when
 * the QR token window rolls over, and hidden from any other session.
 */
export const useEventTicketQuery = (eventId: string, { enabled }: { enabled: boolean }) => {
  const owner = useAuthStore(getConfirmedUserId)
  const epoch = getSessionEpoch()
  const generation = getBrowserSessionGeneration()
  const isCurrentSession = captureSessionEpoch(epoch)
  const ownsSession = () =>
    owner !== null && isCurrentSession() && getConfirmedUserId(useAuthStore.getState()) === owner

  return useQuery({
    queryKey: ["events", "ticket", { eventId, owner, epoch, generation }] as const,
    // The server renders with the store's initial state, so it never has an owner.
    enabled: owner !== null && enabled && eventId !== "",
    queryFn: async ({ signal }): Promise<EventTicket> => {
      if (!ownsSession()) throw new DOMException("Session changed", "AbortError")
      const response = await getMyEventTicketApiV1EventsEventIdTicketGet({
        path: { event_id: eventId },
        headers: { "Cache-Control": "no-store" },
        signal,
        throwOnError: true,
      })
      if (!ownsSession()) throw new DOMException("Session changed", "AbortError")
      const parsed = v.safeParse(EventTicketSchema, response.data)
      if (!parsed.success || parsed.output.event_id !== eventId) {
        throw new Error("Invalid event ticket response")
      }
      return parsed.output
    },
    gcTime: 0,
    staleTime: 0,
    meta: { persist: false },
    // The refresh interval below doubles as the retry for transient failures;
    // without a registration there is nothing to poll for.
    retry: false,
    refetchInterval: (query) =>
      isMissingEventTicket(query.state.error)
        ? false
        : eventTicketRefreshDelay(query.state.data?.refresh_at, Date.now()),
    refetchIntervalInBackground: false,
    select: (ticket) => (ownsSession() ? ticket : undefined),
  })
}
