import { Button } from "@/components/ui/Button"
import {
  MoreVertical as MoreVertIcon,
  Pencil as EditIcon,
  Trash2 as DeleteIcon,
} from "lucide-react"
import { useCallback, useEffect, useRef, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"

interface EventAdminActionsProps {
  menuAnchor: HTMLElement | null
  setMenuAnchor: (anchor: HTMLElement | null) => void
  onEdit: () => void
  onDelete: () => void
  menuId: string
  disabled?: boolean
}

export function focusElement(element: HTMLElement | null): void {
  if (element === null) return
  element.focus()
}

export function focusFirstMenuItem(menu: HTMLElement | null): void {
  if (menu === null) return
  const item = menu.querySelector<HTMLButtonElement>("[role='menuitem']:not(:disabled)")
  focusElement(item)
}

export function focusMenuItemAt(items: readonly HTMLButtonElement[], index: number): void {
  const item = items[index]
  focusElement(item ?? null)
}

export function containsNode(element: Node | null, target: Node): boolean {
  return element !== null && element.contains(target)
}

export function EventAdminActions({
  menuAnchor,
  setMenuAnchor,
  onEdit,
  onDelete,
  menuId,
  disabled = false,
}: EventAdminActionsProps) {
  const { t } = useTranslation(["events", "common"])
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerId = `${menuId}-button`
  const menuOpen = Boolean(menuAnchor) && !disabled

  const closeMenu = useCallback(() => {
    setMenuAnchor(null)
    focusElement(triggerRef.current)
  }, [setMenuAnchor])

  useEffect(() => {
    if (!menuAnchor) return
    if (disabled) {
      setMenuAnchor(null)
      return
    }
    focusFirstMenuItem(menuRef.current)
  }, [disabled, menuAnchor, setMenuAnchor])

  useEffect(() => {
    if (!menuOpen) return
    const handleOutsidePointer = (event: globalThis.MouseEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (containsNode(triggerRef.current, target) || containsNode(menuRef.current, target)) return
      closeMenu()
    }
    document.addEventListener("mousedown", handleOutsidePointer)
    return () => document.removeEventListener("mousedown", handleOutsidePointer)
  }, [closeMenu, menuOpen])

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation()
    if (event.key === "Escape") {
      event.preventDefault()
      closeMenu()
      return
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    event.preventDefault()
    const menu = event.currentTarget
    const items = Array.from(
      menu.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not(:disabled)")
    )
    // Without an enabled item every index below resolves to no item: nothing moves.
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement)
    const nextIndex =
      event.key === "ArrowDown"
        ? (currentIndex + 1) % items.length
        : currentIndex <= 0
          ? items.length - 1
          : currentIndex - 1
    focusMenuItemAt(items, nextIndex)
  }

  return (
    <>
      <Button
        ref={triggerRef}
        id={triggerId}
        variant="outline"
        size="sm"
        disabled={disabled}
        aria-label={t("events:card.aria.actions")}
        aria-controls={menuOpen ? menuId : undefined}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        className="min-h-11 min-w-11 p-2! rounded-full bg-surface hover:bg-surface-hover"
        onClick={(e) => {
          e.stopPropagation()
          if (menuAnchor) closeMenu()
          else setMenuAnchor(e.currentTarget as HTMLElement)
        }}
      >
        <MoreVertIcon size={20} />
      </Button>
      {menuOpen && (
        <div
          ref={menuRef}
          id={menuId}
          aria-labelledby={triggerId}
          className="absolute right-0 top-12 z-navbar min-w-(--min-w-dropdown) rounded-xl border border-border-subtle bg-surface shadow-xs"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleMenuKeyDown}
          role="menu"
          tabIndex={-1}
        >
          <div className="py-1">
            <button
              type="button"
              role="menuitem"
              className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-sm text-text-primary transition-colors hover:bg-surface-hover"
              onClick={() => {
                closeMenu()
                onEdit()
              }}
            >
              <EditIcon size={16} />
              {t("common:buttons.edit")}
            </button>
            <button
              type="button"
              role="menuitem"
              className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-sm text-text-primary transition-colors hover:bg-surface-hover"
              onClick={() => {
                closeMenu()
                onDelete()
              }}
            >
              <DeleteIcon size={16} />
              {t("common:buttons.delete")}
            </button>
          </div>
        </div>
      )}
    </>
  )
}
