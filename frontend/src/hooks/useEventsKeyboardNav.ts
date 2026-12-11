import { useCallback, useEffect, useRef, useState } from "react"
import { useNavigate } from "@tanstack/react-router"
import useMediaQuery from "./useMediaQuery"

interface EventItem {
  id: string
}

/**
 * Vim-style J/K keyboard navigation for events card grid.
 * J = next, K = previous, Enter = open event detail, R = register,
 * Esc = deselect.
 * Disabled when search input or dialog is focused.
 * Pattern source: hooks/useNewsKeyboardNav.ts
 */
export function useEventsKeyboardNav(items: EventItem[]) {
  const [activeIndex, setActiveIndex] = useState(-1)
  const navigate = useNavigate()
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)")
  const cardRefs = useRef<Map<number, HTMLElement>>(new Map())

  const registerRef = useCallback((index: number, el: HTMLElement | null) => {
    if (el) {
      cardRefs.current.set(index, el)
    } else {
      cardRefs.current.delete(index)
    }
  }, [])

  const scrollToCard = useCallback(
    (index: number) => {
      const el = cardRefs.current.get(index)
      el?.scrollIntoView({ behavior: prefersReducedMotion ? "instant" : "smooth", block: "center" })
    },
    [prefersReducedMotion]
  )

  useEffect(() => {
    if (items.length === 0) return

    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return

      // Skip if focused in input, textarea, dialog, or contenteditable
      const target = e.target instanceof Element ? e.target : null
      if (!target) return
      const tag = target.tagName
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return
      if (target.closest("[role='dialog']")) return
      if (target instanceof HTMLElement && target.isContentEditable) return
      if (e.key === "Enter" && target.closest("button, a, [role='button'], [role='link']")) {
        return
      }

      switch (e.key) {
        case "j":
        case "J": {
          e.preventDefault()
          setActiveIndex((prev) => {
            const next = Math.min(prev + 1, items.length - 1)
            scrollToCard(next)
            return next
          })
          break
        }
        case "k":
        case "K": {
          e.preventDefault()
          setActiveIndex((prev) => {
            const next = Math.max(prev - 1, 0)
            scrollToCard(next)
            return next
          })
          break
        }
        case "Enter": {
          if (activeIndex >= 0 && activeIndex < items.length) {
            const item = items[activeIndex]
            if (item) {
              e.preventDefault()
              void navigate({ to: "/events/$id", params: { id: item.id } })
            }
          }
          break
        }
        case "Escape": {
          setActiveIndex(-1)
          break
        }
        // R = register — handled by card component itself via click simulation
        // We just provide the active index, card handles the action
      }
    }

    document.addEventListener("keydown", handleKeyDown)
    return () => document.removeEventListener("keydown", handleKeyDown)
  }, [items, activeIndex, navigate, scrollToCard])

  // Reset when items change (filter/search/tab switch)
  useEffect(() => {
    setActiveIndex(-1)
  }, [items])

  return { activeIndex, registerRef } as const
}
