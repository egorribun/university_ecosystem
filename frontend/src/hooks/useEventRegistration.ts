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
import type { Event } from "@/types/Event"
import type { User } from "@/types/User"
import { useTranslation } from "react-i18next"
import { requestPushEducation } from "@/app/pwaEvents"
import { useIsomorphicLayoutEffect } from "@/hooks/useIsomorphicLayoutEffect"
import { eventRegistrationKey } from "@/utils/accountLocalData"
import { invalidateDashboardEvents } from "@/hooks/useDashboardEvents"

const regKey = eventRegistrationKey

interface UseEventRegistrationOptions {
  eventId: string
  user: User | null
  /**
   * The server's answer for this account. Leave it undefined until that answer
   * has arrived: only then may the flag cached in localStorage stand in for it.
   */
  initialRegistered?: boolean
  initialParticipantCount?: number
  onNotify?: (message: string) => void
}

interface RegistrationScope {
  eventId: string
  userId: number | string | undefined
  initialRegistered: boolean | undefined
}

interface PendingOperation {
  readonly scope: RegistrationScope
}

/** Whether the hook still shows the event and account an operation started under. */
const isCurrentScope = (
  activeScope: { readonly current: RegistrationScope | null },
  operationScope: RegistrationScope
) => activeScope.current === operationScope

export function useEventRegistration({
  eventId,
  user,
  initialRegistered,
  initialParticipantCount = 0,
  onNotify,
}: UseEventRegistrationOptions) {
  const { t } = useTranslation(["events"])
  const queryClient = useContext(QueryClientContext)
  const userId = user?.id

  // The dashboard widget lists events under its own query key, outside ["events"].
  const refreshEventLists = () => {
    if (!queryClient) return
    void queryClient.invalidateQueries({ queryKey: ["events"] })
    void queryClient.invalidateQueries({ queryKey: ["activity"] })
    void invalidateDashboardEvents(queryClient)
  }
  const [isRegistered, setIsRegistered] = useState(initialRegistered ?? false)
  const [participantCount, setParticipantCount] = useState(initialParticipantCount)
  const [stateScope, setStateScope] = useState<RegistrationScope>(() => ({
    eventId,
    userId,
    initialRegistered,
  }))
  const activeScopeRef = useRef<RegistrationScope | null>(stateScope)
  const restoringScopeRef = useRef<RegistrationScope | null>(null)
  const inFlightScopeRef = useRef<RegistrationScope | null>(null)
  const [pendingOperations, setPendingOperations] = useState<ReadonlySet<PendingOperation>>(
    () => new Set()
  )
  const [, startTransition] = useTransition()

  useIsomorphicLayoutEffect(() => {
    activeScopeRef.current = stateScope
    return () => {
      activeScopeRef.current = null
    }
  }, [stateScope])

  const beginPendingOperation = (operationScope: RegistrationScope) => {
    const operation: PendingOperation = { scope: operationScope }
    setPendingOperations((current) => {
      const next = new Set(current)
      next.add(operation)
      return next
    })

    return () => {
      setPendingOperations((current) => {
        const next = new Set(current)
        next.delete(operation)
        return next
      })
    }
  }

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
    if (isRegistered) restoringScopeRef.current = null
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

  const sync = useCallback(async (): Promise<"registered" | "unregistered" | null> => {
    const operationScope = stateScope
    try {
      const res = await api.get<Event>(`/events/${eventId}`)
      if (!isCurrentScope(activeScopeRef, operationScope)) return null
      const event = res.data
      const nextRegistered = Boolean(event?.is_registered)

      if (typeof event?.participant_count === "number") {
        setParticipantCount(event.participant_count)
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
  }, [eventId, stateScope, userId])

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
          await api.post("/events/attendance", {
            event_id: eventId,
          })
          if (!isCurrentScope(activeScopeRef, operationScope)) return
          setIsRegistered(true)
          setParticipantCount((c) => c + 1)
          onNotify?.(t("events:card.messages.registerSuccess"))
          refreshEventLists()
          if (userId != null) requestPushEducation(String(userId))
        } catch (error) {
          // Optimistic state auto-reverts when transition completes
          if (!isCurrentScope(activeScopeRef, operationScope)) return

          const shouldResync =
            isAxiosError(error) &&
            (error.code === "ECONNABORTED" ||
              error.code === "ERR_NETWORK" ||
              !error.response ||
              (typeof error.response.status === "number" && error.response.status >= 500))

          if (shouldResync) {
            const restored = await sync()
            if (!isCurrentScope(activeScopeRef, operationScope)) return
            if (restored === "registered") {
              onNotify?.(t("events:card.messages.registerSuccess"))
              refreshEventLists()
              if (userId != null) requestPushEducation(String(userId))
              return
            }
          }

          const serverDetail =
            isAxiosError(error) && typeof error.response?.data?.detail === "string"
              ? error.response.data.detail.trim()
              : ""
          const detail = serverDetail || t("events:card.messages.registerFailure")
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
          if (!isCurrentScope(activeScopeRef, operationScope)) return
          setIsRegistered(false)
          setParticipantCount((c) => Math.max(0, c - 1))
          onNotify?.(t("events:card.messages.unregisterSuccess"))
          refreshEventLists()
        } catch (error) {
          // Optimistic state auto-reverts when transition completes
          if (!isCurrentScope(activeScopeRef, operationScope)) return

          const shouldResync =
            isAxiosError(error) &&
            (error.code === "ECONNABORTED" ||
              error.code === "ERR_NETWORK" ||
              !error.response ||
              (typeof error.response.status === "number" && error.response.status >= 500))

          if (shouldResync) {
            const restored = await sync()
            if (!isCurrentScope(activeScopeRef, operationScope)) return
            if (restored === "unregistered") {
              onNotify?.(t("events:card.messages.unregisterSuccess"))
              refreshEventLists()
              return
            }
          }

          const serverDetail =
            isAxiosError(error) && typeof error.response?.data?.detail === "string"
              ? error.response.data.detail.trim()
              : ""
          const detail = serverDetail || t("events:card.messages.unregisterFailure")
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
    isLoading: Array.from(pendingOperations).some((operation) => operation.scope === stateScope),
    register,
    unregister,
    sync,
  }
}
