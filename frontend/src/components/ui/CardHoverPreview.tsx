import { FloatingPortal } from "@floating-ui/react"
import type { ReactNode } from "react"
import type { CardHoverPreviewController } from "@/hooks/useCardHoverPreview"

/** Panel surface of a card hover preview (shared with its Storybook fixtures). */
export const CARD_HOVER_PREVIEW_PANEL_CLASS =
  "w-[min(22rem,calc(100vw-1rem))] rounded-xl border border-border-subtle bg-surface p-4 text-left text-text-primary shadow-xs"

interface CardHoverPreviewProps {
  preview: CardHoverPreviewController
  children: ReactNode
}

/**
 * The floating panel of a card hover preview (see `useCardHoverPreview`). It is
 * portalled to <body>, outside the page's stacking contexts, and sits on the
 * tooltip layer, so neither neighbouring cards nor the sticky navigation and
 * filter bars can cover it. It stays hidden until Floating UI has placed it.
 */
export function CardHoverPreview({ preview, children }: CardHoverPreviewProps) {
  if (!preview.open) return null
  const { panel } = preview
  return (
    <FloatingPortal>
      <div
        ref={panel.ref}
        style={panel.isPositioned ? panel.style : { ...panel.style, visibility: "hidden" }}
        {...panel.props}
        data-testid="card-hover-preview"
        className={`css-scale-in z-tooltip ${CARD_HOVER_PREVIEW_PANEL_CLASS}`}
      >
        {children}
      </div>
    </FloatingPortal>
  )
}
