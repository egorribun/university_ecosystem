// -----------------------------------------------------------------------------
// TOKENS.TS
// -----------------------------------------------------------------------------
// This file is a strict TypeScript mirror of the CSS variables defined in
// `src/styles/partials/` and `src/styles/tokens/`. It is used for JS-based
// styling (e.g., Framer Motion).
//
// ⚠️  WARNING: DO NOT EDIT VALUES HERE MANUALLY.
//     Change the CSS token layers first, then run `npm run tokens:sync`.
// -----------------------------------------------------------------------------

export const breakpoints = {
  small: "640px",
  mobile: "768px",
  content: "900px",
  tablet: "1024px",
  dashboard: "1100px",
  storiesInHero: "1220px",
  desktop: "1280px",
  wide: "1350px",
  ultrawide: "1730px",
} as const

export const motion = {
  delayShort: 0.1,
  durationBase: 0.3,
  durationFast: 0.2,
  durationHero: 1.2,
  durationLazy: 0.9,
  durationMedium: 0.45,
  durationRapid: 0.15,
  durationSlow: 0.5,
  durationSlower: 0.7,
  durationTyping: 1.4,
} as const
