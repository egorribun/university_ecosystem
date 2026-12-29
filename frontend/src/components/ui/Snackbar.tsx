/**
 * Snackbar Component
 *
 * A toast-like notification that appears at the bottom of the screen.
 */

import { memo, useEffect } from "react"
import { BodyPortal } from "@/components/ui/BodyPortal"

interface SnackbarProps {
  /** Whether the snackbar is visible */
  open: boolean
  /** Message to display */
  message: string
  /** Callback when snackbar should close */
  onClose: () => void
  /** Duration in ms before auto-close (default: 2200) */
  duration?: number
}

const DEFAULT_DURATION = 2200

function Snackbar({ open, message, onClose, duration = DEFAULT_DURATION }: SnackbarProps) {
  useEffect(() => {
    if (!open || !message) return
    const timer = setTimeout(() => {
      onClose()
    }, duration)
    return () => clearTimeout(timer)
  }, [open, message, onClose, duration])

  const shown = open && message !== ""

  return (
    <>
      {/* Screen readers hear the message from this region, which is mounted
          before any message: some skip a live region that is inserted already
          holding its text. It empties when the snackbar closes, so the same
          message shown again is announced again. The toast is not a live
          region, so the message is announced once. No status role: every
          card and the navbar mount a snackbar, and LiveRegionProvider's
          region stays the page's one polite status. */}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {shown && message}
      </div>
      {shown && (
        <BodyPortal>
          <div className="pointer-events-none fixed inset-x-4 bottom-[calc(var(--bottom-nav-h)+var(--safe-area-bottom)+1rem)] md:bottom-6 z-toast flex justify-center animate-fade-in motion-reduce:animate-none">
            <div className="pointer-events-auto flex max-w-md items-center gap-2 rounded-lg border border-border-subtle bg-surface px-5 py-3 text-sm font-medium text-text-primary shadow-md">
              {message}
            </div>
          </div>
        </BodyPortal>
      )}
    </>
  )
}

export default memo(Snackbar)
