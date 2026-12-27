import { useCallback, useEffect, useRef } from "react"
import { useRouter, type AnyRouter, type BlockerFn } from "@tanstack/react-router"

import { useAuthStore } from "@/stores/useAuthStore"

export interface UseLeaveGuardOptions {
  /** Guard page leaves while true. */
  active: boolean
  /** Called synchronously when a leave is blocked so the owner can ask the user. */
  onBlock: () => void
}

export interface LeaveGuardHandle {
  /** Replay the most recently blocked navigation without re-triggering the guard. */
  proceed: () => void
  /** Drop the pending blocked navigation so the user stays on the page. */
  cancel: () => void
}

// `?lesson=` and `?group=` open another record on the same page (the search
// dialog links the timetable this way), which closes the form.
const RECORD_PARAMS = ["lesson", "group"]

function leavesForm({ currentLocation, nextLocation }: Parameters<BlockerFn>[0]): boolean {
  if (nextLocation.pathname !== currentLocation.pathname) return true
  const from = new URLSearchParams(currentLocation.search)
  const to = new URLSearchParams(nextLocation.search)
  return RECORD_PARAMS.some((name) => to.has(name) && to.get(name) !== from.get(name))
}

/**
 * Blocks in-app route leaves and browser unload while `active` and signed in,
 * letting the caller replay or drop the blocked navigation after asking the user.
 */
export function useLeaveGuard({ active, onBlock }: UseLeaveGuardOptions): LeaveGuardHandle {
  const router: AnyRouter | undefined = useRouter({ warn: false })
  const onBlockRef = useRef(onBlock)
  const pendingRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    onBlockRef.current = onBlock
  }, [onBlock])

  useEffect(() => {
    if (!active || !router) {
      pendingRef.current = null
      return
    }

    const blockerFn: BlockerFn = (args) => {
      if (useAuthStore.getState().user === null) return false
      if (!leavesForm(args)) return false
      const { currentLocation, nextLocation, action } = args

      if (action === "PUSH") {
        pendingRef.current = () =>
          router.history.push(nextLocation.href, nextLocation.state, { ignoreBlocker: true })
      } else if (action === "REPLACE") {
        pendingRef.current = () =>
          router.history.replace(nextLocation.href, nextLocation.state, { ignoreBlocker: true })
      } else {
        const delta = nextLocation.state.__TSR_index - currentLocation.state.__TSR_index
        pendingRef.current = () => router.history.go(delta, { ignoreBlocker: true })
      }

      onBlockRef.current()
      return true
    }

    const unblock = router.history.block({
      enableBeforeUnload: () => useAuthStore.getState().user !== null,
      blockerFn,
    })

    return () => {
      unblock()
      pendingRef.current = null
    }
  }, [active, router])

  const proceed = useCallback(() => {
    const replay = pendingRef.current
    pendingRef.current = null
    replay?.()
  }, [])

  const cancel = useCallback(() => {
    pendingRef.current = null
  }, [])

  return { proceed, cancel }
}
