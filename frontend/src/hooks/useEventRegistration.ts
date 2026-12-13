import {
  useState,
  useEffect,
  useCallback,
  useContext,
  useMemo,
  useOptimistic,
  useRef,
  useTransition,
} from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { isAxiosError } from "axios"
import api from "@/api/client"
import type { EventAttendanceOut } from "@/api/generated/types.gen"
import type { Event } from "@/types/Event"
import type { User } from "@/types/User"
import { useTranslation } from "react-i18next"
import { requestPushEducation } from "@/app/pwaEvents"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { invalidateDashboardEvents } from "@/hooks/useDashboardEvents"

/** Keys for local storage */
const regKey = (eventId: string, userId: number | string) => `event:reg:${eventId}:${userId}`

const qrKey = (eventId: string, userId: number | string | undefined) =>
  `event:qr:${eventId}:${userId ?? "anon"}`

export type EventQrStorageMode = "persistent" | "memory"

interface UseEventRegistrationOptions {
  eventId: string
  user: User | null
  /**
   * The server's answer for this account. Leave it undefined until that answer
   * has arrived: only then may the flag cached in localStorage stand in for it.
   */
  initialRegistered?: boolean
  initialParticipantCount?: number
  initialQrToken?: string
  qrStorage?: EventQrStorageMode
  onNotify?: (message: string) => void
}

interface RegistrationScope {
  eventId: string
  userId: number | string | undefined
  initialRegistered: boolean | undefined
}

export function useEventRegistration({
  eventId,
  user,
  initialRegistered,
  initialParticipantCount = 0,
  initialQrToken,
  qrStorage = "persistent",
  onNotify,
}: UseEventRegistrationOptions) {
  const { t } = useTranslation(["events"])
  const queryClient = useContext(QueryClientContext)
  const userId = user?.id

  // The dashboard widget lists events under its own query key, outside ["events"].
  const refreshEventLists = () => {
    void queryClient?.invalidateQueries({ queryKey: ["events"] })
    if (queryClient) void invalidateDashboardEvents(queryClient)
  }
  const [isRegistered, setIsRegistered] = useState(initialRegistered ?? false)
  const [participantCount, setParticipantCount] = useState(initialParticipantCount)
  const [qrToken, setQrToken] = useState<string | undefined>(initialQrToken)
  const [stateScope, setStateScope] = useState<RegistrationScope>(() => ({
    eventId,
    userId,
    initialRegistered,
  }))
  const activeScopeRef = useRef<RegistrationScope | null>(stateScope)
  const restoringScopeRef = useRef<RegistrationScope | null>(null)
  const inFlightScopeRef = useRef<RegistrationScope | null>(null)
  const persistedQrKeyRef = useRef<string | null>(null)
  const [pendingOperations, setPendingOperations] = useState<
    ReadonlyMap<RegistrationScope, ReadonlySet<symbol>>
  >(() => new Map())
  const [, startTransition] = useTransition()

  useIsomorphicLayoutEffect(() => {
    activeScopeRef.current = stateScope
    if (userId == null && persistedQrKeyRef.current !== null) {
      try {
        localStorage.removeItem(persistedQrKeyRef.current)
      } catch {
        // ignore
      }
      persistedQrKeyRef.current = null
    }
    return () => {
      activeScopeRef.current = null
    }
  }, [stateScope, userId])

  const isCurrentScope = useCallback(
    (operationScope: RegistrationScope) => activeScopeRef.current === operationScope,
    []
  )

  const beginPendingOperation = useCallback((operationScope: RegistrationScope) => {
    const token = Symbol()
    setPendingOperations((current) => {
      const next = new Map(current)
      const tokens = new Set(next.get(operationScope))
      tokens.add(token)
      next.set(operationScope, tokens)
      return next
    })

    return () => {
      if (activeScopeRef.current === null) return
      setPendingOperations((current) => {
        const next = new Map(current)
        const tokens = new Set(next.get(operationScope))
        tokens.delete(token)
        if (tokens.size === 0) {
          next.delete(operationScope)
        } else {
          next.set(operationScope, tokens)
        }
        return next
      })
    }
  }, [])

  // Tag optimistic values with the object-identity scope generation. Pending
  // optimistic state from A is ignored as soon as render switches to B.
  const registeredBase = useMemo(
    () => ({ scope: stateScope, value: isRegistered }),
    [isRegistered, stateScope]
  )
  const countBase = useMemo(
    () => ({ scope: stateScope, value: participantCount }),
    [participantCount, stateScope]
  )
  const [optimisticRegistered, setOptimisticRegistered] = useOptimistic(registeredBase)
  const [optimisticCount, setOptimisticCount] = useOptimistic(countBase)

  // A hook instance may be reused for another event or user. Reset during render
  // so React retries with the new scope before persistence/recovery effects commit.
  if (stateScope.eventId !== eventId || stateScope.userId !== userId) {
    setStateScope({ eventId, userId, initialRegistered })
    setIsRegistered(initialRegistered ?? false)
    setParticipantCount(initialParticipantCount)
    setQrToken(initialQrToken)
  }

  // The server's answer replaces whatever was restored locally while waiting for it.
  useEffect(() => {
    if (initialRegistered === undefined) return
    restoringScopeRef.current = null
    setIsRegistered(initialRegistered)
  }, [initialRegistered])

  useEffect(() => {
    setParticipantCount(initialParticipantCount)
  }, [initialParticipantCount])

  // Recover only when a scope first mounts without the server's answer. An
  // answer already present, or arriving later, is authoritative.
  useEffect(() => {
    if (!userId) return
    try {
      const cached = localStorage.getItem(regKey(eventId, userId))
      if (cached === "1" && stateScope.initialRegistered === undefined) {
        restoringScopeRef.current = stateScope
        setIsRegistered(true)
      }
    } catch {
      // ignore
    }
  }, [eventId, userId, stateScope])

  // Persist registration state to localStorage
  useEffect(() => {
    if (!userId) return
    if (!isRegistered && restoringScopeRef.current === stateScope) return
    try {
      if (isRegistered) {
        localStorage.setItem(regKey(eventId, userId), "1")
      } else {
        localStorage.removeItem(regKey(eventId, userId))
      }
    } catch {
      // ignore
    }
  }, [isRegistered, eventId, userId, stateScope])

  // A My-page token is authoritative but stays in memory. Remove only the
  // visited event's legacy value for the current user; other scopes are untouched.
  useEffect(() => {
    if (qrStorage !== "memory") return
    if (userId == null) {
      setQrToken(undefined)
      return
    }
    setQrToken(initialRegistered ? initialQrToken : undefined)
    try {
      localStorage.removeItem(qrKey(eventId, userId))
    } catch {
      // Storage can be unavailable; never fall back to it in memory mode.
    }
  }, [qrStorage, initialRegistered, initialQrToken, eventId, userId])

  // Sync QR token with registered state and localStorage outside My.
  useEffect(() => {
    if (qrStorage === "memory") return
    if (!isRegistered) {
      // Recovery schedules a registered render. Keep its caches intact until
      // that render commits, without carrying the recovery into another scope.
      if (restoringScopeRef.current === stateScope) return
      setQrToken(undefined)
      try {
        localStorage.removeItem(qrKey(eventId, userId))
      } catch {
        // ignore
      }
      return
    }

    restoringScopeRef.current = null
    if (initialQrToken) {
      setQrToken(initialQrToken)
      try {
        localStorage.setItem(qrKey(eventId, userId), initialQrToken)
      } catch {
        // ignore
      }
    } else {
      // Try to recover from localStorage
      try {
        const stored = localStorage.getItem(qrKey(eventId, userId))
        if (stored) setQrToken(stored)
      } catch {
        // ignore
      }
    }
  }, [isRegistered, initialQrToken, eventId, userId, stateScope, qrStorage])

  const sync = useCallback(async (): Promise<"registered" | "unregistered" | null> => {
    const operationScope = stateScope
    try {
      const res = await api.get<Event>(`/events/${eventId}`)
      if (!isCurrentScope(operationScope)) return null
      const event = res.data
      const nextRegistered = Boolean(event?.is_registered)

      if (typeof event?.participant_count === "number") {
        setParticipantCount(event.participant_count)
      }

      if (nextRegistered) {
        const code = event.my_qr_token
        if (code) {
          setQrToken(code)
          if (qrStorage !== "memory") {
            try {
              localStorage.setItem(qrKey(eventId, userId), code)
            } catch {
              // ignore
            }
          }
        } else if (qrStorage === "memory") {
          setQrToken(undefined)
        }
      } else {
        setQrToken(undefined)
        try {
          localStorage.removeItem(qrKey(eventId, userId))
        } catch {
          // ignore
        }
      }

      // A different mounted card can change the shared cache while this hook's
      // boolean stays unchanged, so persist every authoritative reconciliation.
      if (userId) {
        try {
          if (nextRegistered) localStorage.setItem(regKey(eventId, userId), "1")
          else localStorage.removeItem(regKey(eventId, userId))
        } catch {
          // ignore
        }
      }
      setIsRegistered(nextRegistered)
      return nextRegistered ? "registered" : "unregistered"
    } catch {
      return null
    }
  }, [eventId, isCurrentScope, stateScope, userId, qrStorage])

  const register = async (e?: React.MouseEvent) => {
    if (e) e.stopPropagation()
    const operationScope = stateScope
    if (inFlightScopeRef.current === operationScope) return
    inFlightScopeRef.current = operationScope
    const releasePending = beginPendingOperation(operationScope)
    startTransition(async () => {
      try {
        // Instant optimistic feedback
        setOptimisticRegistered({ scope: operationScope, value: true })
        setOptimisticCount({ scope: operationScope, value: participantCount + 1 })

        try {
          const res = await api.post<EventAttendanceOut>("/events/attendance", {
            event_id: eventId,
          })
          if (!isCurrentScope(operationScope)) return
          const code = res.data.qr_token ?? undefined
          setIsRegistered(true)
          setQrToken(code)
          setParticipantCount((c) => c + 1)
          onNotify?.(t("events:card.messages.registerSuccess"))
          refreshEventLists()
          if (userId != null) requestPushEducation(String(userId))
          if (code && qrStorage !== "memory") {
            const storageKey = qrKey(eventId, userId)
            try {
              localStorage.setItem(storageKey, code)
              persistedQrKeyRef.current = storageKey
            } catch {
              // ignore
            }
          }
        } catch (error) {
          // Optimistic state auto-reverts when transition completes
          if (!isCurrentScope(operationScope)) return

          const shouldResync =
            isAxiosError(error) &&
            (error.code === "ECONNABORTED" ||
              error.code === "ERR_NETWORK" ||
              !error.response ||
              (typeof error.response?.status === "number" && error.response.status >= 500))

          if (shouldResync) {
            const restored = await sync()
            if (!isCurrentScope(operationScope)) return
            if (restored === "registered") {
              onNotify?.(t("events:card.messages.registerSuccess"))
              refreshEventLists()
              if (userId != null) requestPushEducation(String(userId))
              return
            }
          }

          const detail =
            (isAxiosError(error) && typeof error.response?.data?.detail === "string"
              ? error.response?.data?.detail
              : null) || t("events:card.messages.registerFailure")
          onNotify?.(detail)
        }
      } finally {
        if (inFlightScopeRef.current === operationScope) inFlightScopeRef.current = null
        releasePending()
      }
    })
  }

  const unregister = async (e?: React.MouseEvent) => {
    if (e) e.stopPropagation()
    const operationScope = stateScope
    if (inFlightScopeRef.current === operationScope) return
    inFlightScopeRef.current = operationScope
    const releasePending = beginPendingOperation(operationScope)
    startTransition(async () => {
      try {
        // Instant optimistic feedback
        setOptimisticRegistered({ scope: operationScope, value: false })
        setOptimisticCount({ scope: operationScope, value: Math.max(0, participantCount - 1) })

        try {
          await api.delete("/events/attendance", { data: { event_id: eventId } })
          if (!isCurrentScope(operationScope)) return
          setIsRegistered(false)
          setQrToken(undefined)
          setParticipantCount((c) => Math.max(0, c - 1))
          onNotify?.(t("events:card.messages.unregisterSuccess"))
          refreshEventLists()
          try {
            const storageKey = qrKey(eventId, userId)
            localStorage.removeItem(storageKey)
            if (persistedQrKeyRef.current === storageKey) persistedQrKeyRef.current = null
          } catch {
            // ignore
          }
        } catch (error) {
          // Optimistic state auto-reverts when transition completes
          if (!isCurrentScope(operationScope)) return

          const shouldResync =
            isAxiosError(error) &&
            (error.code === "ECONNABORTED" ||
              error.code === "ERR_NETWORK" ||
              !error.response ||
              (typeof error.response?.status === "number" && error.response.status >= 500))

          if (shouldResync) {
            const restored = await sync()
            if (!isCurrentScope(operationScope)) return
            if (restored === "unregistered") {
              onNotify?.(t("events:card.messages.unregisterSuccess"))
              refreshEventLists()
              return
            }
          }

          const detail =
            (isAxiosError(error) && typeof error.response?.data?.detail === "string"
              ? error.response?.data?.detail
              : null) || t("events:card.messages.unregisterFailure")
          onNotify?.(detail)
        }
      } finally {
        if (inFlightScopeRef.current === operationScope) inFlightScopeRef.current = null
        releasePending()
      }
    })
  }

  return {
    isRegistered:
      optimisticRegistered.scope === stateScope ? optimisticRegistered.value : isRegistered,
    participantCount:
      optimisticCount.scope === stateScope ? optimisticCount.value : participantCount,
    qrToken: qrStorage === "memory" && userId == null ? undefined : qrToken,
    isLoading: (pendingOperations.get(stateScope)?.size ?? 0) > 0,
    register,
    unregister,
    sync,
  }
}
