import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/Button"
import { BodyPortal } from "@/components/ui/BodyPortal"
import useFocusTrap from "@/hooks/useFocusTrap"

const shortcuts = [
  { key: "J", action: "keyboard.next" },
  { key: "K", action: "keyboard.prev" },
  { key: "Enter", action: "keyboard.open" },
  { key: "Esc", action: "keyboard.deselect" },
  { key: "?", action: "keyboard.toggleHelp" },
] as const

export function EventsShortcutsOverlay() {
  const [open, setOpen] = useState(false)
  const { t } = useTranslation(["events", "common"])
  const titleId = useId()
  const descriptionId = useId()
  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open,
    // Keep Escape subject to the same editing and unrelated-dialog guards
    // as the help shortcut. The trap owns focus movement and restoration.
    escapeDeactivates: false,
  })

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      const target = e.target
      if (!(target instanceof Element)) return
      if (
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        (target instanceof HTMLElement && target.isContentEditable)
      )
        return
      const targetDialog = target.closest("dialog, [role='dialog'], [role='alertdialog']")
      if (targetDialog && targetDialog !== dialogRef.current) return

      if (e.key === "?" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        setOpen((v) => !v)
      }
      if (e.key === "Escape" && open) {
        e.preventDefault()
        setOpen(false)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [dialogRef, open])

  if (!open) return null

  const overlay = (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events -- backdrop overlay, keyboard handled via window listener
    <div
      ref={dialogRef}
      className="fixed inset-0 z-overlay flex items-center justify-center bg-drawer-overlay"
      onClick={() => setOpen(false)}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      tabIndex={-1}
    >
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events -- stopPropagation on content panel */}
      <div
        className="rounded-xl border border-border-subtle bg-surface p-6 sm:p-8 max-w-[24rem] w-full mx-4 shadow-xs"
        role="document"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 id={titleId} className="text-lg font-semibold text-text-primary">
            {t("events:keyboard.overlayTitle")}
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0"
            onClick={() => setOpen(false)}
          >
            {t("common:buttons.close")}
          </Button>
        </div>
        <dl className="space-y-2.5">
          {shortcuts.map(({ key, action }) => (
            <div key={key} className="flex items-center justify-between">
              <dt className="text-sm text-(--text-secondary)">{t(`events:${action}`)}</dt>
              <dd>
                <kbd className="inline-flex h-7 min-w-7 items-center justify-center rounded-lg border border-border-subtle bg-surface-hover px-2 text-xs font-medium text-text-primary">
                  {key}
                </kbd>
              </dd>
            </div>
          ))}
        </dl>
        <p id={descriptionId} className="mt-4 text-[11px] text-text-tertiary">
          {t("events:keyboard.pressToClose")}
        </p>
      </div>
    </div>
  )

  return <BodyPortal>{overlay}</BodyPortal>
}
