# Design Tokens

Core sheets (`primitives.css`, `semantics.css`, `components.css`) define CSS
custom properties in `@layer base`, imported via `theme.css` (from `tailwind.css`);
feature sheets are imported directly by their route pages.

## Layered Structure

The token system has three shared layers plus feature-scoped sheets, each with a clear responsibility:

```
primitives.css     — raw values: color scales, spacing, opacities, motion timings
       │             (raw values; no theme semantics)
       ▼
semantics.css      — semantic mappings: --bg-page, --text-primary, --primary-main,
       │             --raw-shadow-focus, category badge palette (cat-*)
       │             (theme-aware: :root for light, .dark for dark overrides)
       ▼
components.css     — global :root/.dark component tokens loaded via theme.css
       ▼
scoped tokens      — feature-page tokens scoped to .{news,schedule,activity,map,dashboard,messenger}-theme
                     (news.css, schedule.css, activity.css, map.css,
                      dashboard.css, messenger.css)
```

`events.css` holds styles with no custom properties. `admin.css` and `auth.css`
are intentionally empty: those pages use the shared tokens and only keep their
route style boundary.

The complementary `../partials/` directory holds primitives that aren't
semantic mappings but cross-cut layers — `_modern-css.css` for the
`@property --opacity-medium` registration and modern-CSS utilities,
`_micro-interactions.css` for focus, skeleton-morph, and refetch-shimmer
transitions/animations and reduced-motion rules. Surfaces are flat: a solid semantic fill and a 1px
subtle border, with no glass, blur, noise, orbs or decorative gradients
([ADR-057](../../../../docs/adr/ADR-057-flat-minimal-design-system.md)).

## Palette

Both themes are built from warm neutrals and one blue accent:

| Role                    | Light (`:root`)     | Dark (`.dark`, "warm graphite") |
| ----------------------- | ------------------- | ------------------------------- |
| `--bg-page`             | stone-50 `#fafaf9`  | graphite-950 `#100f0e`          |
| `--bg-surface`          | white               | graphite-900 `#1a1917`          |
| `--bg-surface-hover`    | stone-100 `#f5f5f4` | graphite-850 `#22201e`          |
| `--bg-surface-raised`   | white               | graphite-850 `#22201e`          |
| `--border-subtle`       | stone-200 `#e7e5e4` | graphite-800 `#2e2b28`          |
| `--border-strong`       | stone-300 `#d6d3d1` | graphite-700 `#403c38`          |
| `--border-control`      | stone-450 `#8a837e` | graphite-500 `#7a746d`          |
| `--text-primary`        | stone-900 `#1c1917` | graphite-100 `#eeebe7`          |
| `--text-secondary`      | stone-600 `#57534e` | graphite-300 `#aea8a1`          |
| `--text-tertiary`       | stone-550 `#736c67` | graphite-400 `#8f8981`          |
| `--primary-main`        | blue-600 `#2563eb`  | cobalt-300 `#7aa7ff`            |
| `--primary-solid`       | blue-600 `#2563eb`  | cobalt-500 `#2f6bed`            |
| `--primary-subtle`      | blue-50 `#eff6ff`   | cobalt-950 `#1c2438`            |
| `--primary-subtle-text` | blue-700 `#1d4ed8`  | cobalt-200 `#a9c4ff`            |
| `--bg-popover`          | white               | graphite-750 `#322f2c`          |

- `--primary-main` (Tailwind `brand`) is the accent of links, icons and focus
  rings. Solid primary buttons and selection marks use `--primary-solid`
  (`bg-brand-solid`, `hover:bg-brand-solid-hover`) under `--text-on-primary`
  (`text-on-brand`); in light both `--primary-main` and `--primary-solid`
  resolve to blue-600 (while `--text-on-primary` is white), and in dark the fill is
  the deeper cobalt-500 so white copy keeps 4.5:1. `text-inverse-text` is the
  copy on accent (`bg-brand`) and status fills.
- Soft accent chips pair `--primary-subtle` / `--primary-subtle-bg` with
  `--primary-subtle-text` (`text-brand-subtle-text`).
- Form fields use `--input-border` (the `--border-control` boundary, 3:1 on
  every fill) and the disabled pair `--bg-disabled` / `--text-disabled`
  instead of fading the control.
- No `--color-slate-*` primitives are defined; the `slate` category name maps to
  warm neutrals (`--color-stone-600` in light, `--color-graphite-300` in dark).
  Stone 450/550 are in-between steps that keep 3:1 and 4.5:1 on the stone-100
  hover fill.

`src/tests/accessibility/tokenContrast.test.ts` resolves these sheets and
checks every key pair in both themes (text 4.5:1, control boundaries 3:1,
status colours, badges, chips, disabled state, placeholders, brand-mark
plate), so a palette edit that drops below WCAG AA fails the suite.

Typography is a single variable family, Onest (`--font-ui`, with
`--font-display` and Tailwind's `--font-sans` aliased to it), at three
weights: 400 body (`font-normal`), 500 labels/buttons (`font-medium`), 600
headings (`font-semibold`). Markup uses no heavier weight utility.

## Override Pattern (intentional, NOT drift)

Some tokens are **deliberately redefined** in scoped contexts to give a
themed page or responsive container a scoped value. The canonical example:

```css
/* schedule.css → desktop week-grid baseline */
.schedule-theme {
  --sched-grid-col-min: 169px;
}

/* schedule.css → fluid column width inside a narrower container */
@container sched-grid (max-width: 900px) {
  .sched-scroll-wrapper {
    --sched-grid-col-min: clamp(130px, 18cqi, 180px); /* INTENTIONAL */
  }
}
```

If you find a duplicated token across scoped files (same name, same value
in two `.{news,schedule,…}-theme` blocks) without a semantic difference,
that **IS** drift — consolidate to `semantics.css`, as was done for the
`--cat-{color}-text` palette.

## Focus Rings

The canonical box-shadow focus-ring primitive is:

```css
/* primitives.css */
--focus-ring-default: 0 0 0 2px var(--color-brand);
--focus-ring-isolated: var(--raw-shadow-focus); /* WCAG-AA double-ring */
```

Use `--focus-ring-default` for most cases. Use `--focus-ring-isolated` for
elements rendered on **colored backgrounds** where the solid brand color alone
would have insufficient contrast — the double-ring (2px bg-page + 4px
primary-main) provides a WCAG-AA compliant focus indicator regardless of the
underlying background.

These tokens are **CSS-only primitives**. Use them via `box-shadow`,
including the `inset` variant:

```css
.my-button:focus-visible {
  box-shadow: var(--focus-ring-default);
}

.my-cell:focus-visible {
  outline: none;
  box-shadow:
    inset var(--focus-ring-default),
    inset 0 0 8px var(--color-brand);
}
```

**Don't use these tokens for:**

- decorative borders (use `border:` or composed `box-shadow: 0 0 0 1px ...`)
- animation pulse keyframes (variable-radius growing rings)
- avatar rings, drag indicators, hover/active state rings (separate semantics)

The Map page intentionally uses `outline: 2px solid var(--color-brand)`
for `:focus-visible` instead of box-shadow — `outline` doesn't trigger
layout effects on absolutely-positioned MapLibre markers, while box-shadow
can interact with `transform` and stacking contexts. Both are WCAG-compliant.

## Naming Conventions

Tokens follow `--{category}-{prop}-{variant}`:

| Token                      | Category | Prop     | Variant |
| -------------------------- | -------- | -------- | ------- |
| `--color-blue-500`         | color    | blue     | 500     |
| `--bg-page`                | bg       | page     | (none)  |
| `--text-primary`           | text     | primary  | (none)  |
| `--cat-emerald-text`       | cat      | emerald  | text    |
| `--focus-ring-default`     | focus    | ring     | default |
| `--motion-duration-medium` | motion   | duration | medium  |

Some legacy categories exist (e.g. `--fs-*` for font-size, `--space-*`
for spacing, `--radius-*` for radii, `--ease-*` for easing curves).
Don't introduce a new prefix without checking the existing inventory
first — search via `grep -rE '^\s*--<prefix>-' src/styles/`.

## Sync Workflow

`tokens.ts` is generated by `scripts/sync-tokens.mjs`.
Don't edit `src/theme/tokens.ts` directly — your changes will be wiped
on the next `npm run build`.

The sync script:

1. Reads ALL CSS variables in `partials/` + `tokens/` (regex-based)
2. Emits the `breakpoints` and `motion` TS export groups (`motion` by
   name pattern, `breakpoints` from the manual map in the script)
3. Writes typed `as const` exports to `src/theme/tokens.ts`

To add a new token:

1. Add `--my-new-token: value;` to the appropriate CSS file
2. Run `npm run tokens:sync`
3. If the new token should be JS-accessible, verify it appears in `tokens.ts`
   under the right group. If it doesn't, update the GROUPS array in
   `scripts/sync-tokens.mjs` (add a pattern that matches your token).
4. Commit both the CSS change AND the regenerated `tokens.ts`.

CI gates the sync via `npm run tokens:sync && git diff --exit-code src/theme/tokens.ts`.

## Usage Rules

1. Never hardcode colors, spacing, radii, shadows or durations — use a token.
2. Prefer semantic tokens (`--bg-surface`, `--text-primary`) over raw scale
   values; raw primitives belong in `primitives.css` only.
3. In `framer-motion` code, take durations from `motion` in `@/theme/tokens` (it exports durations only; CSS easing `--ease-premium` is not mirrored into JS).
4. Use Tailwind `ring` utilities for status glows instead of bespoke
   `box-shadow` values.
5. When a token is retired, delete it from its CSS layer and re-run `npm run tokens:sync`.
