/**
 * MapShortcutsOverlay.tsx — Keyboard shortcuts help dialog for the campus map.
 *
 * Follows the exact same pattern as ScheduleShortcutsOverlay:
 * AnimatePresence + motion backdrop/dialog, useFocusTrap, useReducedMotion,
 * semantic <dl> with <kbd> elements.
 *
 * Map keyboard shortcuts overlay.
 */

import { useCallback, useId } from "react"
import { useTranslation } from "react-i18next"
import { X as CloseIcon, Keyboard as KeyboardIcon } from "lucide-react"
import { AnimatePresence, m } from "framer-motion"
import { BodyPortal } from "@/components/ui/BodyPortal"
import useFocusTrap from "@/hooks/useFocusTrap"
import useMediaQuery from "@/hooks/useMediaQuery"
import {
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "@/utils/reducedMotion"

interface MapShortcutsOverlayProps {
  open: boolean
  onClose: () => void
}

// \u2014 added arrow / zoom / rotate / pitch shortcuts (verified
// working via chrome-devtools-mcp keyboard synthesis on /map). MapLibre's
// built-in KeyboardHandler handles these natively when canvas is focused.
const SHORTCUTS = [
  { keys: ["1", "\u2013", "9"], labelKey: "shortcuts.buildings" },
  { keys: ["\u2191", "\u2193", "\u2190", "\u2192"], labelKey: "shortcuts.pan" },
  { keys: ["+", "\u2212"], labelKey: "shortcuts.zoom" },
  { keys: ["\u21e7+\u2190", "\u21e7+\u2192"], labelKey: "shortcuts.rotate" },
  { keys: ["\u21e7+\u2191", "\u21e7+\u2193"], labelKey: "shortcuts.pitch" },
  { keys: ["F"], labelKey: "shortcuts.fullscreen" },
  { keys: ["/"], labelKey: "shortcuts.search" },
  { keys: ["Esc"], labelKey: "shortcuts.close" },
  { keys: ["?"], labelKey: "shortcuts.help" },
] as const

/**
 * Centered modal overlay listing map keyboard shortcuts.
 *
 * @param open    Whether the overlay is visible
 * @param onClose Callback to dismiss the overlay
 */
export function MapShortcutsOverlay({ open, onClose }: MapShortcutsOverlayProps) {
  const { t } = useTranslation("map")
  // Migrated from framer-motion's `useReducedMotion()` (jsdom-
  // incompat Gotcha) to project's `useMediaQuery` DEFAULT export.
  // Behaviour preserved: hook returns boolean (was `boolean | null`; null was
  // already falsy in the downstream conditional render).
  const prefersReduced = useMediaQuery("(prefers-reduced-motion: reduce)")
  const titleId = useId()
  const descId = useId()

  const handleClose = useCallback(() => onClose(), [onClose])

  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open,
    onDeactivate: handleClose,
  })

  return (
    <BodyPortal>
      <AnimatePresence>
        {open && (
          <m.div
            key="map-shortcuts"
            className="fixed inset-0 z-modal flex items-center justify-center p-4"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: prefersReduced ? 0 : 0.2 }}
          >
            {/* Scrim */}
            <div
              className="absolute inset-0 bg-drawer-overlay"
              onClick={onClose}
              aria-hidden="true"
            />

            {/* Dialog */}
            <m.div
              ref={dialogRef}
              role="dialog"
              data-map-shortcuts-dialog=""
              aria-modal="true"
              aria-labelledby={titleId}
              aria-describedby={descId}
              className="relative w-full max-w-[24rem] max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-xl border border-border-subtle bg-surface shadow-xs"
              initial={reducedMotionInitial(prefersReduced, { scale: 0.95, y: 8 })}
              animate={{ scale: 1, y: 0 }}
              exit={reducedMotionExit(prefersReduced, { scale: 0.95, y: 8 })}
              transition={reducedMotionTransition(prefersReduced, {
                type: "spring",
                stiffness: 400,
                damping: 30,
              })}
            >
              {/* Header */}
              <div className="sticky top-0 flex items-center justify-between bg-surface px-6 pt-6 pb-5">
                <div className="flex items-center gap-2">
                  <KeyboardIcon size={18} className="text-brand" aria-hidden="true" />
                  <h2 id={titleId} className="text-lg font-semibold text-text-primary">
                    {t("shortcuts.title")}
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t("sidebar.close")}
                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-[var(--bg-surface-hover)] hover:text-text-primary focus-visible:ring-2 focus-visible:ring-brand focus-visible:outline-none"
                >
                  <CloseIcon size={16} aria-hidden="true" />
                </button>
              </div>
              <p id={descId} className="sr-only">
                {t("a11y.mapKeyboardHint")}
              </p>

              {/* Shortcut list */}
              <dl className="space-y-3 px-6 pb-6">
                {SHORTCUTS.map(({ keys, labelKey }) => (
                  <div key={labelKey} className="flex items-center justify-between gap-4">
                    <dt className="text-sm text-text-secondary">{t(labelKey)}</dt>
                    <dd className="flex items-center gap-1">
                      {keys.map((key) => (
                        <kbd
                          key={key}
                          className="inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-border-subtle bg-surface-hover px-1.5 text-xs font-medium text-text-primary"
                        >
                          {key}
                        </kbd>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </m.div>
          </m.div>
        )}
      </AnimatePresence>
    </BodyPortal>
  )
}
