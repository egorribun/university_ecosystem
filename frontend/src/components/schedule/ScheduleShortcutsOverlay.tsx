import { useCallback } from "react"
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

interface ScheduleShortcutsOverlayProps {
  open: boolean
  onClose: () => void
}

const SHORTCUTS = [
  { keys: ["←", "→", "↑", "↓"], labelKey: "schedule:shortcuts.arrowNav" },
  { keys: ["Enter"], labelKey: "schedule:shortcuts.enter" },
  { keys: ["E"], labelKey: "schedule:shortcuts.edit" },
  { keys: ["Del"], labelKey: "schedule:shortcuts.delete" },
  { keys: ["T"], labelKey: "schedule:shortcuts.today" },
  { keys: ["?"], labelKey: "schedule:shortcuts.help" },
  { keys: ["Esc"], labelKey: "schedule:shortcuts.escape" },
] as const

// A11Y-65-01: Added useFocusTrap — replaces manual focus + keydown listener
export function ScheduleShortcutsOverlay({ open, onClose }: ScheduleShortcutsOverlayProps) {
  const { t } = useTranslation(["schedule"])
  const prefersReduced = useMediaQuery("(prefers-reduced-motion: reduce)")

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
            key="schedule-shortcuts"
            className="fixed inset-0 z-modal flex items-center justify-center p-4 print:hidden"
            initial={reducedMotionInitial(prefersReduced, { opacity: 0 })}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reducedMotionTransition(prefersReduced, { duration: 0.2 })}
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
              aria-modal="true"
              aria-labelledby="sched-shortcuts-title"
              aria-describedby="sched-shortcuts-description"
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
              <p id="sched-shortcuts-description" className="sr-only">
                {t("schedule:shortcuts.title")}
              </p>
              {/* Header */}
              <div className="sticky top-0 flex items-center justify-between bg-surface px-6 pt-6 pb-5">
                <div className="flex items-center gap-2">
                  <KeyboardIcon size={18} className="text-brand" aria-hidden="true" />
                  <h2
                    id="sched-shortcuts-title"
                    className="text-lg font-semibold text-text-primary"
                  >
                    {t("schedule:shortcuts.title")}
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t("common:buttons.close")}
                  className="flex h-8 w-8 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <CloseIcon size={16} aria-hidden="true" />
                </button>
              </div>

              {/* Shortcut list — semantic <dl> */}
              <dl className="space-y-3 px-6 pb-6">
                {/* DL: corrected dt/dd order — dt=term (description), dd=definition (keys) */}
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
