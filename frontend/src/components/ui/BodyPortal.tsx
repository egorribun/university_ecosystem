import { useSyncExternalStore, type ReactNode } from "react"
import { createPortal } from "react-dom"

interface BodyPortalProps {
  children: ReactNode
  /**
   * Class of a wrapper element around the portalled content. Page themes scope
   * their tokens to a class on the page root (`.map-theme`, `.messenger-theme`),
   * so an overlay that uses them takes that class along to <body>.
   */
  className?: string
}

// There is no store to watch: the snapshot only tells the server render and
// hydration (false) apart from every other client render (true).
function unsubscribeFromNothing() {}
function subscribeToNothing() {
  return unsubscribeFromNothing
}
function getClientSnapshot() {
  return true
}
function getServerSnapshot() {
  return false
}

/**
 * Renders a fixed overlay at the end of <body>. Pages render inside MainLayout's
 * <main>, whose view-transition-name makes it a stacking context: there even a
 * z-modal overlay paints under the sticky navbar and the bottom navigation, which
 * stay bright and clickable beside an aria-modal dialog.
 *
 * Mount it only while the overlay is open or exiting (inside AnimatePresence it
 * stays mounted for the exit animation). The server renders nothing, and neither
 * does hydration, so the client's first render matches the server markup (the
 * `mounted` pattern of frontend/AGENTS.md §6.2). Any later client render portals
 * in the same commit, so a focus trap activated by the same `open` change finds
 * its container.
 */
export function BodyPortal({ children, className }: BodyPortalProps) {
  const isClient = useSyncExternalStore(subscribeToNothing, getClientSnapshot, getServerSnapshot)
  if (!isClient) return null
  return createPortal(
    className === undefined ? children : <div className={className}>{children}</div>,
    document.body
  )
}
