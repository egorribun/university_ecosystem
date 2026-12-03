# ADR-057: Flat, minimal design system

## Status

Accepted on 2026-12-03 from the owner decisions of 2026-12-02 and 2026-12-03
for the redesign before `v1.0.0`. It supersedes the glass and "matte"
surface language that earlier waves introduced.

## Context

Earlier waves gave each page its own decorative layer: glass surfaces with
backdrop blur and a noise texture, aurora and mesh gradients, animated orbs,
glows, per-page accent palettes and page backdrops. The look was inconsistent
across pages, the decoration had to be special-cased for print and Lighthouse
runs, and translucent fills made contrast hard to guarantee. Several font
families and heavy weights were in use. The profile was a separate page
that duplicated part of Settings.

## Decision

The interface is minimal, premium and consistent:

- **Typography.** One variable family, Onest, at 400 (body), 500 (labels,
  buttons, controls) and 600 (headings) only. Markup uses no heavier weight
  utility.
- **Surfaces.** Flat surfaces built only from semantic tokens: a solid fill
  (`--bg-page`, `--bg-surface`, `--bg-surface-raised`, `--bg-surface-hover`)
  and a 1px border (`--border-subtle`, `--border-strong`). There is no glass,
  backdrop blur, noise, translucent tint or decorative gradient. The Tailwind
  blur namespaces are cleared so blur utilities emit nothing.
- **Palette.** Light theme: warm neutrals (stone) with the blue-600 accent.
  Dark theme: warm graphite with a cobalt accent; primary buttons fill with
  cobalt-500 (`#2f6bed`) under white text. Primary buttons everywhere use the
  shared `--primary-solid` / `--text-on-primary` tokens (`bg-brand-solid`,
  `text-on-brand`), through the `Button` primitive where possible.
- **Removed decorative effects.** Page backdrops, orbs, aurora and mesh
  gradients, glows and pulses, the weather ambience and the spotlight
  effect are removed, together with the glass layer: the `GlassCard`
  component, the `glass` and `gradient` button variants, the glass utilities
  and partial, and the glass and matte tokens.
- **Profile.** The profile lives in Settings → Account; the `/profile` URL
  opens that tab.
- **Authentication.** Sign-in, registration and password recovery use one
  centred auth card on the page background.
- **Text.** Labels and status text use sentence case, not uppercase.
- **Accessibility.** WCAG 2.2 AA contrast is enforced in both themes by
  `frontend/src/tests/accessibility/tokenContrast.test.ts`: text 4.5:1 and
  control boundaries, including form fields and one-time-code digits, 3:1.

## Consequences and follow-up

- New UI composes semantic tokens and shared primitives; decorative layers,
  page-specific accent palettes and new font weights need a new decision.
- Charts, map styles and canvas effects may keep raw palette values where
  CSS variables cannot be resolved or a categorical palette is required; the
  code records why next to each value.
- Feature token sheets that lost all content stay as empty imports where a
  bundle-boundary test pins the route's style import.
- Visual baselines, Lighthouse runs and the live UI checks must be refreshed
  on the final redesign source before the release freeze.

## References

- [Design tokens](../../frontend/src/styles/tokens/README.md)
- [Token contrast checks](../../frontend/src/tests/accessibility/tokenContrast.test.ts)
- [Button primitive](../../frontend/src/components/ui/Button.tsx)
- [Settings account tab](../../frontend/src/pages/settings/SettingsAccount.tsx)
- [Auth layout](../../frontend/src/components/auth/AuthLayout.tsx)
