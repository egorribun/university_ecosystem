import { vi } from "vitest"

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"

/** A static `MediaQueryList` whose listener methods are spies; it never fires a change event. */
export function createMediaQueryList(media: string, matches: boolean): MediaQueryList {
  return {
    matches,
    media,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }
}

/** Spies on `window.matchMedia` so only the reduced-motion query matches. */
export function mockReducedMotionMatchMedia() {
  return vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => createMediaQueryList(query, query === REDUCED_MOTION_QUERY))
}
