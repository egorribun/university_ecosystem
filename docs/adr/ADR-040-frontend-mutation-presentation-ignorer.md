# ADR-040: Frontend Mutation Presentation Ignorer

## Status

Accepted (execution lane amended by [ADR-047](ADR-047-risk-based-quality-policy.md) stage Q1 — full frontend Stryker moved to nightly/manual lanes outside the MVP release gate; no longer in `ci.yml`)

## Date

2026-09-24; amended 2026-12-17 (motion settings and style objects) and 2026-12-19
(reduced motion stays mutated; state-dependent strings stay mutated)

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
amendment of 2026-12-17 below adds three kinds and lists them all, and the
amendment of 2026-12-19 narrows the original rule to constant leaves. It
ignores a mutant only when the mutated node is a **string leaf** (a
`StringLiteral`, or a `TemplateLiteral` without interpolations) whose value
position leads, through array elements, template parts and object property
values (originally also through conditional branches and logical operands, no
longer since 2026-12-19), to one of:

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
  because its condition and the values it chooses between are mutated (the
  2026-12-17 amendment moved the reduced-motion switch of a motion prop out of
  this group; the 2026-12-19 amendment puts it back, see below).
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

*Superseded on 2026-12-19, see the amendment below:* a choice between two
motion settings by a **reduced-motion switch** was part of `motion-prop`: a
conditional whose test is an identifier bound by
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
was unchanged by this amendment, which only added kinds; the 2026-12-19
amendment narrows it.

The facts the policy reads (reduced-motion flags, motion constants and their
readers) are resolved once per file while the syntax tree is still not mutated,
because Stryker places mutants into the tree while it walks.

### Consequences

- `isGovernedIgnoredMutant` accepts the four reasons above and nothing else;
  the aggregate still compares the `Ignored` set with the regenerated
  preflight, so a report cannot ignore an active mutant.
- *Superseded on 2026-12-19:* a reduced-motion decision is a decision that needs
  a killing test, like an active tab, a disabled state or an error state.
- Each kind has positive and negative tests in
  `stryker-presentation-ignorer.test.mjs`, including a callback nested in a
  style object, a variants function with logic and a table that pins the inert
  node types one by one.
- Widening the list again needs another amendment here.

## Amendment 2026-12-19: reduced motion stays mutated; state-dependent strings stay mutated

### Context

Measured on the 62,398 mutants of the 623 mutated source files, the 2026-12-17
amendment raised the ignored mutants from 957 to 1,476. Of the 519 added, 324
were the values of reduced-motion switches (316 in motion props, 8 in module
constants read through them), and the original string-leaf rule still ignored
435 class and style strings that sit behind a conditional branch or a logical
operand, such as `display: open ? "block" : "none"` or `active && "ring"`.
Both groups carry behaviour: reduced motion is accessibility behaviour
(Web Content Accessibility Guidelines 2.3.3), and a string that a condition selects is state the user can
perceive. On 2026-12-19 the owner decided that reduced motion stays mutated and
tested, and that the string-leaf rule keeps strings that depend on a condition
or state mutated and ignores only purely decorative constant strings.

### Decision

**1. Reduced motion.** The ignorer no longer recognizes a reduced-motion flag
(`useReducedMotion()`, or `useMediaQuery("(prefers-reduced-motion: reduce)")`)
and no longer ignores the branches of a conditional on one. Such a conditional
is an ordinary conditional: every value in it is mutated, in a motion prop, a
style object or a module constant.

The decision lives in one place, `frontend/src/utils/reducedMotion.ts`, and
components hand it the flag together with their full-motion setting instead of
writing the conditional inline:

| Helper | Reduced value, fixed in the helper | Full-motion argument |
| --- | --- | --- |
| `reducedMotionInitial(reduced, full)` | `false` | 1 |
| `reducedMotionExit(reduced, full)` | `{ opacity: 0 }` | 1 |
| `reducedMotionTransition(reduced, full)` | `{ duration: 0 }` | 1 |
| `omitWhenReducedMotion(reduced, full)` | `undefined` | 1 |
| `reducedMotionChoice(reduced, whenReduced, full)` | argument 1, chosen by the caller | 2 |

`src/utils/__tests__/reducedMotion.test.ts` pins every reduced value exactly and
the pass-through of the full-motion setting by reference, so the mutants of the
helpers are killed once. The full-motion setting is presentation like the value
of any other motion prop, so a **helper call is a setting position for its
full-motion argument**: that argument is ignored when the call is the value (or
a nested value) of a motion prop of a framer-motion element, or is read by a
motion constant, and the argument is an inert value. The flag argument, the
reduced value of `reducedMotionChoice`, a call outside a motion prop (a style
object, `custom`, a data attribute) and any call that is not proven stay
mutated. A call is proven when its callee is an identifier bound by a value
import of one of the five names from `@/utils/reducedMotion` (a renamed import
counts; a namespace, default, type-only, relative or shadowed binding does not).

**2. State-dependent strings.** The leaf rule ignores a string leaf only when
it is a constant decorative value. A leaf is no longer ignored when:

- it sits behind a conditional (the test or either branch) or a logical operand
  (`&&`, `||`, `??`): what it yields depends on state, so
  `cn("base", open ? "a" : "b", on && "ring")` ignores `"base"` only;
- it is the value of a `display`, `visibility`, `pointerEvents` or
  `contentVisibility` property (also in kebab case) of a style object, and an
  object holding such a property is no longer an inert value of any kind: the
  property decides what the user perceives or can operate, constant or not;
- it is a selector rather than a class list in a `cva` call: only the base
  list, the class lists under `variants` and the `class` or `className` of a
  `compoundVariants` entry carry classes; `defaultVariants` values and the
  selectors of a compound variant choose which list applies.

### The closed list of ignored kinds

Each row has its own positive and negative tests in
`stryker-presentation-ignorer.test.mjs`; "constant" means the leaf reaches its
owner through array elements, template parts, object property values and a JSX
expression container only.

| Kind (report reason) | What is ignored | Test |
| --- | --- | --- |
| `class-literal`: `className` / `*ClassName` attribute | a constant string leaf | `ignores a constant class list at every class owner…`, `ignores constant class lists in className attributes…` |
| `class-literal`: `cn`, `clsx`, `twMerge`, `twJoin` argument | a constant string leaf | same table, one row per helper |
| `class-literal`: `cva` | the base list, `variants` leaves, `class`/`className` of a compound variant | `ignores the class lists of a cva call but keeps its selectors mutated` |
| `class-literal`: `*Classes` / `*ClassName(s)` / `classes` binding | a constant string leaf of its initializer | same table, three rows |
| `class-literal`: JSX `style` literal | a constant string leaf whose property is not display, visibility or pointer-events | `ignores literal inline style values…`, `keeps the values of display, visibility and pointer-events mutated…` |
| `motion-prop` | an inert value of `initial`, `animate`, `exit`, `transition`, `variants`, `whileHover`, `whileTap`, `whileInView` on `m.<tag>`/`motion.<tag>`, including the full-motion argument of a proven reduced-motion helper | one test per prop; `ignores the full-motion argument of each shared reduced-motion helper…`, `ignores only the full-motion argument of reducedMotionChoice` |
| `motion-constant` | the initializer of a module-level, non-exported inert `const` read only from motion-prop positions (also through a helper's full-motion argument) | `ignores module constants read only by motion props…`, `follows the helper through its import binding…` |
| `style-object` | an inert value inside, or equal to, the object literal of a JSX `style` prop | `ignores inert values inside the object literal of a JSX style prop`, `ignores a whole pure style object…` |

What stays mutated, by test: a reduced-motion switch and every value in it
(`keeps a reduced-motion switch and its branches mutated…`,
`does not ignore a reduced-motion switch whatever binds its flag`,
`keeps a module constant read through a reduced-motion switch mutated`); a
helper that is not the proven one (`trusts the helper only when it is the
exported value of the shared module`); everything else around a helper call
(`keeps everything else around a helper call mutated`); a conditional string
at every class owner (the owner table); the state properties
(`keeps the values of display, visibility and pointer-events mutated…` and the
inert-node table).

### Consequences

- Measured with the instrumenter on the 623 mutated source files: on the source
  of 2026-12-17 the narrowed ignorer ignores 666 of 62,398 mutants instead of
  1,476, and no mutant becomes ignored. The 810 that become active are 324 of
  reduced motion (316 `motion-prop`, 8 `motion-constant`), 435 class and style
  strings behind a conditional or a logical operand, 39 `cva` selectors and 12
  values of display, visibility or pointer-events properties.
- After the 173 inline switches of 36 components move into the helpers, the
  universe is 62,270 mutants with 851 ignored (445 `class-literal`, 268
  `motion-prop`, 126 `style-object`, 12 `motion-constant`): the full-motion
  settings stay ignored, the reduced values and their choice are now mutants of
  `reducedMotion.ts`.
- The 486 class and style mutants (435 + 39 + 12) are new work for the frontend
  tests: a test has to pin the class or value each state selects. A mutant that
  no test kills stays active and shows as a survivor in the nightly report; none
  is ignored to make the score.
- A new motion helper, a new kind or a new state property needs another
  amendment here; `isGovernedIgnoredMutant` still accepts exactly the four
  reasons of 2026-12-17.

## Amendment 2026-12-20: equivalent mutants through a per-mutant registry

The inventory gate accepts one more case besides `Killed`, `CompileError` with
provenance and the four governed `Ignored` reasons: a `Survived` or `NoCoverage`
mutant that an unexpired, exactly matching record of
`quality/mutation-exclusions.json` names
([ADR-061](ADR-061-per-mutant-equivalent-registry.md)). Such a mutant leaves the
viable denominator and is counted as `equivalentMutants`; the score still has to be
exactly 100. `Timeout` and `RuntimeError` can never be registered, a record that no
mutant uses is stale and fails the gate, and the presentation ignorer itself is
unchanged.
