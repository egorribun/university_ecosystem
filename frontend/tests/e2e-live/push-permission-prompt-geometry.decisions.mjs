// Decisions the live push-prompt geometry acceptance applies to real layouts and events.
// The spec and its contract import the same functions, so neither can drift apart.

/** Tailwind's `md` breakpoint: MobileBottomNav is `md:hidden` from this width on. */
export const BOTTOM_NAVIGATION_HIDDEN_FROM_WIDTH = 768

/** The tablet width every project also checks after its own viewport. */
export const TABLET_VIEWPORT = Object.freeze({ width: 768, height: 1024 })

/** An event must stay open this long so registration cannot race its end. */
export const MINIMUM_REGISTRATION_WINDOW_MS = 60 * 60 * 1000

export function bottomNavigationExpected(viewportWidth) {
  return viewportWidth < BOTTOM_NAVIGATION_HIDDEN_FROM_WIDTH
}

function finiteRect(rect) {
  return (
    rect !== null &&
    typeof rect === "object" &&
    [rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite) &&
    rect.right > rect.left &&
    rect.bottom > rect.top
  )
}

function finiteViewport(viewport) {
  return (
    viewport !== null &&
    typeof viewport === "object" &&
    Number.isFinite(viewport.width) &&
    Number.isFinite(viewport.height) &&
    viewport.width > 0 &&
    viewport.height > 0
  )
}

/**
 * The prompt must sit wholly inside the viewport. Below the `md` breakpoint its bottom edge
 * must also clear the top of the visible bottom navigation; from `md` on that navigation is
 * hidden, so a measured navigation there is itself a failure.
 */
export function promptGeometryVerdict(panel, viewport, navigationTop) {
  if (!finiteRect(panel) || !finiteViewport(viewport)) {
    return { insideViewport: false, clearsNavigation: false }
  }
  const insideViewport =
    panel.left >= 0 &&
    panel.top >= 0 &&
    panel.right <= viewport.width &&
    panel.bottom <= viewport.height
  const clearsNavigation = bottomNavigationExpected(viewport.width)
    ? Number.isFinite(navigationTop) && panel.bottom <= navigationTop
    : navigationTop === null
  return { insideViewport, clearsNavigation }
}

/**
 * The first active event that the account has not joined and that stays open for at least
 * the minimum registration window. Items without a parsable end are never chosen.
 */
export function selectRegistrableEvent(
  items,
  nowMs,
  minimumWindowMs = MINIMUM_REGISTRATION_WINDOW_MS
) {
  if (!Array.isArray(items)) return null
  for (const item of items) {
    if (item === null || typeof item !== "object") continue
    if (typeof item.id !== "string" || item.id.length === 0) continue
    if (item.is_active !== true || item.is_registered === true) continue
    const endsAtMs = typeof item.ends_at === "string" ? Date.parse(item.ends_at) : Number.NaN
    if (!Number.isFinite(endsAtMs) || endsAtMs - nowMs < minimumWindowMs) continue
    return item.id
  }
  return null
}
