# ADR-040: Frontend Mutation Presentation Ignorer

## Status

Accepted (execution lane amended by [ADR-047](ADR-047-risk-based-quality-policy.md) stage Q1 — full frontend Stryker moved to nightly/manual lanes outside the MVP release gate; no longer in `ci.yml`)

## Date

2026-09-24; amended 2026-12-17 (motion settings and style objects)

## Context

The frontend release gate requires a 100% viable Stryker score (AGENTS.md).
Producer shards run with `break: null` and always upload their report; the
aggregate `validate-stryker-inventory.mjs` is the only release decision and
stops at the first unacceptable mutant.

Every aggregate run since the policy was expanded failed on the same first
mutant (`shard-001:2 Timeout`, runs 35635039077 and 35730420629), so the rest
of the inventory was never reported. Reading the clear-text tables of the 32
completed shards of run 35954304649 showed 722 survivors, 5 timeouts, 2
NoCoverage and 5 errors across 60 files in half of the universe; about 1,500
survivors are expected overall.

A large share of them are `StringLiteral` mutants that replace a Tailwind
class list or a literal inline style value with `""`
(for example `Badge.tsx`: 82 survivors). Killing them means asserting CSS
class strings, which pins styling rather than behaviour and makes every visual
refactor a test change. Visual regression, axe and geometry specs already own
presentation.

On 2026-09-24 the maintainer chose a hybrid closure: kill every behavioural
survivor with tests, and exclude presentation-only literals through one
narrow, governed Stryker ignorer.

## Decision

`frontend/scripts/stryker-presentation-ignorer.mjs` defines the only allowed
ignore plugin, `presentation-class-names`. The original rule follows; the
amendment of 2026-12-17 below adds three kinds and lists them all. It ignores a mutant only when the
mutated node is a **string leaf** (a `StringLiteral`, or a `TemplateLiteral`
without interpolations) whose value position leads, through conditional
branches, logical operands, array elements, template parts and object
property values, to one of:

- a JSX attribute named `className` or `*ClassName`;
- an argument of `cn`, `clsx`, `cva`, `twMerge` or `twJoin`;
- the initializer of a binding named `*Classes`, `*ClassName` or
  `*ClassNames`;
- a property value inside the object literal of a JSX `style` attribute.

Everything else stays mutated. In particular: conditions and logical
operators that choose a class, object and array shapes, template literals
with interpolations, any `style` value that is not a literal (for example the
`minHeight` floor from `useStableListHeight`), and all non-class strings such
as labels, ARIA values, URLs and keys.

The policy is fail-closed at every evidence stage:

- `stryker.config.mjs` loads exactly this plugin and `ignorers:
  ["presentation-class-names"]`; `frontend-quality-contract.test.mjs` and
  `tests/test_quality_configuration.py` pin both.
- The instrumenter preflight and every report-config parity check compare
  against `canonicalInstrumenterConfig`; any other ignorer list, and any
  `Ignored` mutant whose reason is not the ADR-040 reason (for example a
  `// Stryker disable` directive), is rejected.
- The aggregate compares the set of `Ignored` mutants in each report with the
  independently regenerated preflight, so a report cannot mark an active
  mutant as ignored.
- Ignored mutants are counted in the inventory summary as `ignoredMutants`
  and excluded from the viable denominator; at least one killed mutant is
  still required.

TypeScript compile failures are accounted for separately from presentation
ignores. A `CompileError` is non-viable only when the serialized Stryker report
matches the canonical TypeScript checker configuration and the inventory is
bound to the declared, locked, installed checker and TypeScript toolchain. The
producer records the checker package version and lock integrity, the TypeScript
alias package and lock version, and the actual compiler runtime version. The
inventory requires a non-empty Stryker status reason but does not infer
compile failure from a diagnostic-code pattern. This keeps the classification
tied to Stryker's checker result and verifiable toolchain provenance rather
than a hand-maintained mutation exclusion. The checker runs with
`prioritizePerformanceOverAccuracy: false` and
`experimentalNativePreview: false`; the first avoids opting into the less
accurate performance mode and the second keeps the native TypeScript preview
out of the release decision.

## Consequences

- "100% viable" now means: every mutant that is not a governed presentation
  leaf or a provenance-bound TypeScript compile error is killed.
- A styling decision (active tab, error state) still needs a killing test,
  because its condition is mutated (the 2026-12-17 amendment moves the
  reduced-motion switch of a motion prop out of this group).
- Class maps that are neither passed to a class helper nor bound to a
  `*Classes`/`*ClassName` name stay mutated; name them accordingly or test
  them.
- Widening the rule requires an ADR amendment and an update of
  `stryker-presentation-ignorer.test.mjs`, which pins exactly which sample
  mutants are ignored and which stay active.

## Amendment 2026-12-17: motion settings and style objects

### Context

Test authors for the v1.1 mutation closure met about 210 survivors that no
behavioural test can reach: the values of framer-motion props, inline style
objects, and the constants that feed them. Killing them needs a mock of
framer-motion or an assertion of computed styles, which pins presentation. On
2026-12-17 the owner decided to extend this ignorer to animation settings and
style objects, to list every excluded kind and to test each of them.

### Decision

The plugin and its name stay `presentation-class-names`. Stryker applies an
ignore reason to a node and to everything below it, so a node is ignored only
when two things are proven in the syntax tree: its **position**, and that its
whole subtree is an **inert value**. Inert means a closed list of node types:
string, number, boolean and null literals, identifiers, template literals,
unary `+`/`-`, binary `+ - * / % **`, non-computed member reads (`a.b.c`),
arrays and objects of these (spread allowed, non-computed keys only) and the
TypeScript wrappers `as`, `satisfies` and `!`. Anything else is not inert:
conditions, logical operators, `!`, comparisons, calls, optional chains,
computed reads, functions, assignments, updates, `new`, `await`, tagged
templates, JSX. A subtree that holds one of them is not ignored as a whole;
only its inert children are, one by one.

The closed list of ignored kinds, each with its own report reason (the
inventory accepts exactly these four reasons):

| Kind | Reason suffix | Position that must be proven |
| --- | --- | --- |
| `class-literal` | class or literal style value | unchanged from the original decision above |
| `motion-prop` | motion setting on a framer-motion element | value of `initial`, `animate`, `exit`, `transition`, `variants`, `whileHover`, `whileTap` or `whileInView` on `m.<tag>` or `motion.<tag>` whose tag object is bound by an import from `framer-motion`, `framer-motion/m`, `motion/react` or `motion/react-m` |
| `motion-constant` | motion constant used only by framer-motion props | initializer of a module-level, non-exported `const` with an inert value whose every reference is a motion-prop position above, directly or inside another such constant |
| `style-object` | value inside a JSX style object | inside, or equal to, an object literal that is the value of a JSX `style` attribute |

Layout transition settings are the `layout` key of `transition` and are
covered by `motion-prop`; the `layout` and `layoutId` props identify
elements and stay mutated.

A choice between two motion settings by a **reduced-motion switch** is part of
`motion-prop`: a conditional whose test is an identifier bound by
`const x = useReducedMotion()` (framer-motion) or
`const x = useMediaQuery("(prefers-reduced-motion: reduce)")` (the repository
hook, exact query). That flag is the user's motion preference, not state the
interface shows. The switch counts only in a motion prop, never in a style
object.

Everything else stays mutated. In particular:

- conditions and logical operators that choose between two values when the
  choice carries state a user can perceive (visible or hidden, enabled or
  disabled, error or normal): a conditional or logical expression is never a
  position of the new kinds, apart from the reduced-motion switch above;
- event handlers (`onClick`, `onAnimationComplete`, a transition callback),
  functions and callbacks of any kind, variants given as functions (with logic
  or not), and calls such as `cubicBezier(...)` or `virtualizer.getTotalSize()`;
- `aria-*` and `data-*` attributes, text and JSX children, keys, URLs;
- the other props of a motion element (`layout`, `layoutId`, `custom`,
  `viewport`, `whileFocus`, `whileDrag`), elements that are not proven
  framer-motion elements (`AnimatePresence`, `MotionConfig`, components, local
  objects named `m`), local `Variants` constants inside components and
  exported constants, whose other readers cannot be seen from one file;
- style objects that are not a JSX `style` literal (a `style={box}` reference,
  `element.style.height = ...`), and listener options such as
  `{ passive: true }`;
- the `useMediaQuery("(prefers-reduced-motion: reduce)")` query string itself.

The original leaf rule (class lists, class helpers, `*Classes` bindings and
literal style leaves, including leaves reached through a conditional branch)
is unchanged; this amendment only adds kinds.

The facts the policy reads (reduced-motion flags, motion constants and their
readers) are resolved once per file while the syntax tree is still unmutated,
because Stryker places mutants into the tree while it walks.

### Consequences

- `isGovernedIgnoredMutant` accepts the four reasons above and nothing else;
  the aggregate still compares the `Ignored` set with the regenerated
  preflight, so a report cannot ignore an active mutant.
- A reduced-motion decision is no longer a styling decision that needs a killing
  test; an active tab, a disabled state or an error state still is.
- Each kind has positive and negative tests in
  `stryker-presentation-ignorer.test.mjs`, including a callback nested in a
  style object, a variants function with logic and a table that pins the inert
  node types one by one.
- Widening the list again needs another amendment here.
