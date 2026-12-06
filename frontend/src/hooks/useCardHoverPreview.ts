import { useCallback, useState, type CSSProperties } from "react"
import {
  autoUpdate,
  flip,
  offset,
  safePolygon,
  shift,
  useDismiss,
  useFloating,
  useFocus,
  useHover,
  useInteractions,
  useRole,
} from "@floating-ui/react"
import useMediaQuery from "@/hooks/useMediaQuery"

/** Only devices with a precise hovering pointer get card previews; touch never does. */
export const CARD_PREVIEW_HOVER_QUERY = "(hover: hover) and (pointer: fine)"
/** Hover intent: the pointer has to stay on the card this long before the preview opens. */
export const CARD_PREVIEW_DELAY = { open: 350, close: 120 } as const
const CARD_PREVIEW_MIDDLEWARE = [offset(8), flip({ padding: 8 }), shift({ padding: 8 })]

/** Card text an element marks with `data-card-clip` and the card cannot show in full. */
export type CardClipField = "excerpt" | "speaker" | "location" | "description"

const CLIP_TOLERANCE_PX = 1

function isCardTextClipped(element: HTMLElement): boolean {
  // A container query can hide the text entirely on a narrow card.
  if (element.getClientRects().length === 0) return true
  return (
    element.scrollHeight > element.clientHeight + CLIP_TOLERANCE_PX ||
    element.scrollWidth > element.clientWidth + CLIP_TOLERANCE_PX
  )
}

/** The card texts that are clamped, truncated or hidden at the moment the preview opens. */
export function readClippedCardFields(card: HTMLElement | null): CardClipField[] {
  if (!card) return []
  return Array.from(card.querySelectorAll<HTMLElement>("[data-card-clip]"))
    .filter(isCardTextClipped)
    .map((element) => element.dataset.cardClip as CardClipField)
}

type PreviewState = { open: boolean; clipped: CardClipField[] }

/** Props the card's title link spreads: Floating UI's interaction props and its callback ref. */
export type CardPreviewTrigger = Record<string, unknown> & {
  ref: (node: HTMLElement | null) => void
}

type CardPreviewPanelProps = Record<string, unknown> & {
  ref: (node: HTMLElement | null) => void
  style: CSSProperties
}

const CLOSED: PreviewState = { open: false, clipped: [] }

/**
 * Hover preview of a news or event card. The card's title link is the trigger:
 * it covers the whole card, so hovering the card opens the preview after a short
 * intent delay, and focusing the link from the keyboard opens it at once. Leaving
 * the card, Escape, a press on the card or a press elsewhere closes it; hovering
 * the card's own buttons does too. The preview is positioned against the whole
 * card and rendered by `CardHoverPreview` in a body portal above the sticky and
 * floating page chrome. Touch devices and disabled cards (an open editor or
 * dialog) never show it.
 *
 * Spread `cardProps` on the card, `triggerProps` on the title link and
 * `panelProps` on the panel. Each bag carries its element's callback ref, so a
 * render never passes a member of the controller as a `ref`, which the React
 * Compiler would treat as a ref object and refuse to read during render.
 */
export function useCardHoverPreview({ disabled }: { disabled: boolean }) {
  const canHover = useMediaQuery(CARD_PREVIEW_HOVER_QUERY)
  const enabled = canHover && !disabled
  const [card, setCardElement] = useState<HTMLElement | null>(null)
  const [state, setState] = useState<PreviewState>(CLOSED)

  // A card that becomes disabled drops its preview instead of reopening it later.
  if (!enabled && state.open) setState(CLOSED)

  const open = enabled && state.open
  const handleOpenChange = (nextOpen: boolean) => {
    setState(nextOpen ? { open: true, clipped: readClippedCardFields(card) } : CLOSED)
  }

  const { refs, floatingStyles, context, isPositioned } = useFloating({
    open,
    onOpenChange: handleOpenChange,
    placement: "top",
    strategy: "fixed",
    // Position with top/left so the entrance transform of the panel stays its own.
    transform: false,
    middleware: CARD_PREVIEW_MIDDLEWARE,
    whileElementsMounted: autoUpdate,
  })

  const hover = useHover(context, {
    enabled,
    mouseOnly: true,
    delay: CARD_PREVIEW_DELAY,
    handleClose: safePolygon(),
  })
  const focus = useFocus(context, { enabled, visibleOnly: true })
  const dismiss = useDismiss(context, { enabled, referencePress: true })
  const role = useRole(context, { role: "tooltip" })
  const { getReferenceProps, getFloatingProps } = useInteractions([hover, focus, dismiss, role])

  const { setPositionReference } = refs
  const setCard = useCallback(
    (node: HTMLElement | null) => {
      setCardElement(node)
      setPositionReference(node)
    },
    [setPositionReference]
  )

  const triggerProps: CardPreviewTrigger = { ...getReferenceProps(), ref: refs.setReference }
  const panelProps: CardPreviewPanelProps = {
    ...getFloatingProps(),
    ref: refs.setFloating,
    // Hidden until Floating UI has placed it, so it never flashes at the origin.
    style: isPositioned ? floatingStyles : { ...floatingStyles, visibility: "hidden" },
  }

  return { open, clipped: state.clipped, cardProps: { ref: setCard }, triggerProps, panelProps }
}

export type CardHoverPreviewController = ReturnType<typeof useCardHoverPreview>
