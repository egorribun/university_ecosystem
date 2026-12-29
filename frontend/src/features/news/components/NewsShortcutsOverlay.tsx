import { useEffect, useId, useState } from "react"
import { X } from "lucide-react"
import { useTranslation } from "react-i18next"
import { BodyPortal } from "@/components/ui/BodyPortal"
import useFocusTrap from "@/hooks/useFocusTrap"

const shortcuts = [
  { key: "J", action: "keyboard.next" },
  { key: "K", action: "keyboard.prev" },
  { key: "Enter", action: "keyboard.open" },
  { key: "Esc", action: "keyboard.deselect" },
  { key: "?", action: "keyboard.toggleHelp" },
] as const

export function NewsShortcutsOverlay() {
  const [open, setOpen] = useState(false)
  const { t } = useTranslation(["news", "common"])
  const titleId = useId()
  const descriptionId = useId()
  const dialogRef = useFocusTrap<HTMLDivElement>({
    active: open,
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
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- backdrop with dialog semantics; Escape key handled for WCAG 2.1 1.4.13
    <div
      ref={dialogRef}
      className="fixed inset-0 z-overlay flex items-center justify-center bg-drawer-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false)
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented) setOpen(false)
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      tabIndex={-1}
    >
      <div
        className="mx-4 w-full max-w-[24rem] rounded-xl border border-border-subtle bg-surface p-6 shadow-xs sm:p-8"
        role="document"
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 id={titleId} className="text-lg font-semibold text-text-primary">
            {t("news:keyboard.overlayTitle")}
          </h2>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label={t("common:buttons.close")}
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-text-secondary hover:bg-(--bg-surface-hover) focus-ring-premium"
          >
            <X className="size-5" aria-hidden="true" />
          </button>
        </div>
        <dl className="space-y-2.5">
          {shortcuts.map(({ key, action }) => (
            <div key={key} className="flex items-center justify-between">
              <dt className="text-sm text-(--text-secondary)">
                {t(`news:${action}`, { defaultValue: action.split(".").pop() })}
              </dt>
              <dd>
                <kbd className="inline-flex h-7 min-w-7 items-center justify-center rounded-lg border border-border-subtle bg-surface-hover px-2 text-xs font-medium text-text-primary">
                  {key}
                </kbd>
              </dd>
            </div>
          ))}
        </dl>
        <p id={descriptionId} className="mt-4 text-[11px] text-text-secondary">
          {t("news:keyboard.pressToClose")}
        </p>
      </div>
    </div>
  )

  return <BodyPortal>{overlay}</BodyPortal>
}
