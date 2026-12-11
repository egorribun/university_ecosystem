/**
 * ActionMenu - Reusable dropdown menu for card and account actions
 *
 * Handles click-outside dismissal and keyboard navigation: ArrowDown/ArrowUp
 * open a closed menu on the first/last item, cycle through enabled items,
 * Home/End jump to the ends, and Escape closes and returns focus to the
 * trigger. An optional `header` renders non-interactive context (for example
 * the signed-in identity) above the items and describes the menu.
 *
 * @example
 * ```tsx
 * <ActionMenu
 *   items={[
 *     { label: 'Edit', icon: <EditIcon />, onClick: handleEdit },
 *     { label: 'Delete', icon: <DeleteIcon />, onClick: handleDelete, variant: 'danger' },
 *   ]}
 * />
 * ```
 */

import {
  useState,
  useRef,
  useEffect,
  useCallback,
  useId,
  type ReactNode,
  type MouseEvent,
  type KeyboardEvent,
} from "react"

import { MoreVertical as MoreVertIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import { cn } from "@/utils/cn"

export interface ActionMenuItem {
  /** Menu item label */
  label: string
  /** Optional icon */
  icon?: ReactNode
  /** Click handler */
  onClick: () => void
  /** Variant for styling */
  variant?: "default" | "danger"
  /** Whether item is disabled */
  disabled?: boolean
  /** Optional aria-label override */
  ariaLabel?: string
}

type DataAttributes = {
  [key: `data-${string}`]: string | number | boolean | undefined
}

export interface ActionMenuProps {
  /** Menu items to display */
  items: ActionMenuItem[]
  /** Optional trigger button content */
  trigger?: ReactNode
  /** Custom class for trigger button */
  triggerClassName?: string
  /** Custom class for menu container */
  menuClassName?: string
  /** Placement of menu */
  placement?: "bottom-end" | "bottom-start"
  /** Aria label for trigger button */
  ariaLabel?: string
  /** Stable identifier for the trigger button */
  triggerId?: string
  /** Stable identifier for the menu */
  menuId?: string
  /** Whether the trigger is disabled */
  disabled?: boolean
  /** Focus the first enabled item when the menu opens */
  autoFocusFirstItem?: boolean
  /** Data attributes forwarded to the trigger */
  triggerDataAttributes?: DataAttributes
  /** Data attributes forwarded to the menu */
  menuDataAttributes?: DataAttributes
  /** Non-interactive context rendered above the items; it also describes the menu */
  header?: ReactNode
  /**
   * `raised` paints the menu with the popover tokens: one step lighter than
   * the cards in dark mode, so a menu that opens over a card separates from
   * it. Its danger text would fall below 4.5:1 there, so use it for menus
   * without danger items (the account menu).
   */
  surface?: "flat" | "raised"
}

const ENABLED_MENU_ITEM_SELECTOR = "button:not(:disabled)"

/**
 * Solid popover surface shared by the plain menu and the menu with a header.
 * In dark mode it opens over cards of the same slate, so it takes the strong
 * border and a deeper shadow to read as a layer above them.
 */
const MENU_SURFACE_CLASS =
  "absolute top-full z-overlay mt-1 w-40 overflow-hidden rounded-lg border border-border-subtle bg-surface shadow-md dark:border-border-strong dark:shadow-lg"

/** Fill, hover and divider classes of each menu surface. */
const MENU_SURFACE_TONES = {
  flat: {
    surface: "",
    item: "hover:bg-(--bg-surface-hover) focus-visible:bg-(--bg-surface-hover)",
    divider: "border-border-subtle",
  },
  raised: {
    surface: "border-(--border-popover) bg-(--bg-popover) dark:border-(--border-popover)",
    item: "hover:bg-(--bg-popover-hover) focus-visible:bg-(--bg-popover-hover)",
    divider: "border-(--border-popover)",
  },
} as const

type PendingFocus = "first" | "last" | null

/** Return the currently enabled menu controls, tolerating an unmounted menu. */
export function getEnabledMenuItems(menu: HTMLDivElement | null): HTMLButtonElement[] {
  return menu
    ? Array.from(menu.querySelectorAll<HTMLButtonElement>(ENABLED_MENU_ITEM_SELECTOR))
    : []
}

/** Focus an element only while it is mounted and focusable. */
export function focusElementIfPresent(element: HTMLElement | null): void {
  if (element !== null) element.focus()
}

/** Focus the first enabled control, or a supplied fallback when the menu is unavailable. */
export function focusFirstEnabledMenuItem(
  menu: HTMLDivElement | null,
  fallback?: HTMLElement
): void {
  const firstItem = getEnabledMenuItems(menu)[0]
  const focusTarget = firstItem ?? fallback ?? null
  focusElementIfPresent(focusTarget)
}

/** Focus the last enabled control, leaving focus in place when none is available. */
export function focusLastEnabledMenuItem(menu: HTMLDivElement | null): void {
  const menuItems = getEnabledMenuItems(menu)
  focusElementIfPresent(menuItems.at(-1) ?? null)
}

export const ActionMenu = ({
  items,
  trigger,
  triggerClassName,
  menuClassName,
  placement = "bottom-end",
  ariaLabel,
  triggerId,
  menuId,
  disabled,
  autoFocusFirstItem,
  triggerDataAttributes,
  menuDataAttributes,
  header,
  surface = "flat",
}: ActionMenuProps) => {
  const tone = MENU_SURFACE_TONES[surface]
  const { t } = useTranslation("navigation")
  const resolvedAriaLabel = ariaLabel ?? t("aria.openMenu")
  const generatedId = useId()
  const resolvedMenuId = menuId ?? (triggerId ? `${triggerId}-menu` : `action-menu-${generatedId}`)
  const resolvedTriggerId = triggerId ?? (menuId ? `${menuId}-button` : `${resolvedMenuId}-button`)
  const headerId = `${resolvedMenuId}-header`
  const hasHeader = header !== undefined && header !== null
  const [isOpen, setIsOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const pendingFocusRef = useRef<PendingFocus>(null)

  const handleClose = useCallback((restoreFocus = false) => {
    setIsOpen(false)
    if (restoreFocus) {
      focusElementIfPresent(triggerRef.current)
    }
  }, [])

  const handleToggle = (event: MouseEvent) => {
    event.stopPropagation()
    setIsOpen((prev) => !prev)
  }

  const handleItemClick = (item: ActionMenuItem) => (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    const clickedItem = event.currentTarget
    item.onClick()
    const active = document.activeElement
    const focusMovedElsewhere = active !== document.body && active !== clickedItem
    handleClose(!focusMovedElsewhere)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement | HTMLDivElement>) => {
    if (event.key === "Escape" && isOpen) {
      event.preventDefault()
      event.stopPropagation()
      handleClose(true)
    } else if (event.key === "ArrowDown" && isOpen) {
      event.preventDefault()
      focusFirstEnabledMenuItem(menuRef.current, event.currentTarget)
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !isOpen) {
      // WAI-ARIA menu button: the arrow keys open a closed menu and move focus
      // into it, on the first (ArrowDown) or last (ArrowUp) enabled item.
      event.preventDefault()
      pendingFocusRef.current = event.key === "ArrowUp" ? "last" : "first"
      setIsOpen(true)
    }
  }

  const handleItemKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    const menuItems = getEnabledMenuItems(menuRef.current)

    if (menuItems.length === 0) return

    // `index` from the source items array is not safe here because disabled
    // items are excluded from `menuItems`. Navigate relative to the actual
    // enabled control that received the event instead.
    const currentIndex = Array.from(menuItems).indexOf(event.currentTarget)

    if (event.key === "ArrowDown") {
      event.preventDefault()
      const nextIndex = (currentIndex + 1) % menuItems.length
      // `menuItems.length > 0` and modulo arithmetic guarantee a mounted item.
      menuItems[nextIndex]!.focus()
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      const prevIndex = (currentIndex - 1 + menuItems.length) % menuItems.length
      // `menuItems.length > 0` and modulo arithmetic guarantee a mounted item.
      menuItems[prevIndex]!.focus()
    } else if (event.key === "Home") {
      event.preventDefault()
      menuItems[0]!.focus()
    } else if (event.key === "End") {
      event.preventDefault()
      menuItems[menuItems.length - 1]!.focus()
    } else if (event.key === "Escape") {
      event.preventDefault()
      handleClose(true)
    }
  }

  // Click outside handler
  useEffect(() => {
    if (!isOpen) return

    const handleClickOutside = (event: globalThis.MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        handleClose()
      }
    }

    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [handleClose, isOpen])

  useEffect(() => {
    if (!isOpen) return

    const pendingFocus = pendingFocusRef.current
    pendingFocusRef.current = null
    if (pendingFocus === "last") focusLastEnabledMenuItem(menuRef.current)
    else if (pendingFocus === "first" || autoFocusFirstItem)
      focusFirstEnabledMenuItem(menuRef.current)
  }, [autoFocusFirstItem, isOpen])

  useEffect(() => {
    if (disabled && isOpen) setIsOpen(false)
  }, [disabled, isOpen])

  const placementStyles = {
    "bottom-end": "right-0",
    "bottom-start": "left-0",
  }
  const surfaceClassName = cn(
    MENU_SURFACE_CLASS,
    tone.surface,
    placementStyles[placement],
    menuClassName
  )

  const menu = (
    <div
      ref={menuRef}
      id={resolvedMenuId}
      role="menu"
      aria-labelledby={resolvedTriggerId}
      aria-describedby={hasHeader ? headerId : undefined}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      {...menuDataAttributes}
      className={hasHeader ? "py-1" : surfaceClassName}
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          onClick={handleItemClick(item)}
          onKeyDown={handleItemKeyDown}
          aria-label={item.ariaLabel}
          className={cn(
            "flex min-h-11 w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-medium transition-fast",
            tone.item,
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus",
            item.variant === "danger" ? "text-error-text hover:bg-error-bg" : "text-text-primary",
            item.disabled && "cursor-not-allowed opacity-medium"
          )}
        >
          {item.icon && <span className="shrink-0 text-(--text-secondary)">{item.icon}</span>}
          {item.label}
        </button>
      ))}
    </div>
  )

  return (
    <div
      ref={containerRef}
      className="relative"
      onBlur={(event) => {
        // Focus may leave by Tab or programmatic navigation without mousedown.
        // Do not use handleClose: the destination must retain its new focus.
        if (!event.currentTarget.contains(event.relatedTarget)) setIsOpen(false)
      }}
    >
      <button
        ref={triggerRef}
        id={resolvedTriggerId}
        type="button"
        disabled={disabled}
        onClick={handleToggle}
        onKeyDown={handleKeyDown}
        aria-label={resolvedAriaLabel}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? resolvedMenuId : undefined}
        {...triggerDataAttributes}
        className={cn(
          "flex h-11 w-11 items-center justify-center rounded-full text-(--text-secondary) transition-fast hover:bg-(--bg-surface-hover) hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus",
          triggerClassName
        )}
      >
        {trigger ?? <MoreVertIcon className="size-4" aria-hidden="true" />}
      </button>

      {/* One wrapper in both shapes keeps the menu at the same tree position,
          so a header that arrives while the menu is open (the account identity
          once /users/me replaces the SSR role stub) does not remount the items
          and drop the focused one. Without a header the wrapper has no box. */}
      {isOpen && (
        <div
          className={hasHeader ? surfaceClassName : "contents"}
          data-action-menu-surface={hasHeader ? "" : undefined}
        >
          {hasHeader ? (
            <div id={headerId} className={cn("border-b px-4 py-3", tone.divider)}>
              {header}
            </div>
          ) : null}
          {menu}
        </div>
      )}
    </div>
  )
}

ActionMenu.displayName = "ActionMenu"
