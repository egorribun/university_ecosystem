import { defaultGetScrollRestorationKey, type AnyRouter } from "@tanstack/router-core"

type WindowOffset = { left: number; top: number }

/**
 * Keep a page's window scroll offset when the user returns to it from a
 * navigation that never finished.
 *
 * TanStack Router snapshots the resolved page's offset whenever a navigation
 * starts. While a navigation is still loading, the pending screen has already
 * replaced that page and the browser has clamped the offset to the shorter
 * document. Going Back at that moment (a slow or failing detail page is the
 * usual case) makes the router snapshot the clamped offset over the real one
 * and restore it. Record each page's offset when a navigation leaves the
 * rendered page, and re-apply it after the router's own restoration when the
 * later snapshot was taken from the pending screen.
 */
export function preserveScrollAcrossPendingNavigations(router: AnyRouter): void {
  if (router.isServer) return

  const getKey = router.options.getScrollRestorationKey ?? defaultGetScrollRestorationKey
  const leftAt = new Map<string, WindowOffset>()
  const restoreOnReturn = new Map<string, WindowOffset | undefined>()

  router.subscribe("onBeforeLoad", ({ fromLocation }) => {
    if (!fromLocation) return
    const key = getKey(fromLocation)
    if (router.state.matches.some((match) => match.status === "pending")) {
      // The page is not rendered: keep the offset it had when it was left.
      restoreOnReturn.set(key, leftAt.get(key))
      return
    }
    leftAt.set(key, { left: window.scrollX, top: window.scrollY })
    restoreOnReturn.delete(key)
  })

  // Subscribed after the router's own scroll restoration, so this listener
  // runs once the router has applied its snapshot.
  router.subscribe("onRendered", ({ toLocation }) => {
    const key = getKey(toLocation)
    const offset = restoreOnReturn.get(key)
    restoreOnReturn.delete(key)
    if (offset) window.scrollTo({ ...offset, behavior: router.options.scrollRestorationBehavior })
  })
}
