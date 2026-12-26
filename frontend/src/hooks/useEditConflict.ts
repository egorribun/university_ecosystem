import { useCallback, useRef, useState } from "react"

import { logError } from "@/app/logger"

type Versioned = { version?: string | null }

/**
 * Where an edit form stands after the server refused a save:
 * `refused` → the person may ask for the new version (`loading`, `failed`) →
 * `shown`, to take it or to save over it → `replaced` once the form holds it.
 */
export type EditConflictState<Latest> =
  | { status: "none" }
  | { status: "refused" | "loading" | "failed"; refused: string | null | undefined }
  | { status: "shown"; latest: Latest }
  | { status: "replaced" }

/** While true, the ordinary save waits for the person's choice. */
export function blocksSaving(state: EditConflictState<unknown>): boolean {
  return state.status !== "none" && state.status !== "replaced"
}

export function useEditConflict<Latest extends Versioned>(load: () => Promise<Latest>) {
  const [state, setState] = useState<EditConflictState<Latest>>({ status: "none" })
  // Every report and reset starts over: a late answer of an earlier load is dropped.
  const attempt = useRef(0)
  const loading = useRef(false)

  const moveTo = useCallback((next: EditConflictState<Latest>) => {
    attempt.current += 1
    loading.current = next.status === "loading"
    setState(next)
  }, [])

  const report = useCallback(
    (refused: string | null | undefined) => moveTo({ status: "refused", refused }),
    [moveTo]
  )
  const clear = useCallback(() => moveTo({ status: "none" }), [moveTo])
  const accept = useCallback(() => moveTo({ status: "replaced" }), [moveTo])

  const show = async () => {
    if (loading.current || (state.status !== "refused" && state.status !== "failed")) return
    const { refused } = state
    moveTo({ status: "loading", refused })
    const mine = attempt.current
    try {
      const latest = await load()
      if (attempt.current !== mine) return
      loading.current = false
      // A cache or a lagging replica can still answer with the refused version.
      setState(
        latest.version && latest.version !== refused
          ? { status: "shown", latest }
          : { status: "failed", refused }
      )
    } catch (error) {
      if (attempt.current !== mine) return
      loading.current = false
      logError("[useEditConflict] Could not load the new version:", error)
      setState({ status: "failed", refused })
    }
  }

  return { state, report, clear, accept, show }
}
